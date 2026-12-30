import { statSync } from "node:fs";
import os from "node:os";
import {
  foldCase,
  signatureOf,
  type CachedFolder,
  type CachedReadFile,
  type FileReadCache,
  type FileStatSignature,
  type ReadFile,
} from "../../shared/files.ts";
import type { Mention } from "./references.ts";
import type { Registry } from "./registry.ts";

/**
 * Windows NTFS file timestamps advance on OS clock ticks (~15.6 ms), so a rapid equal-length
 * edit right after a scan can share the same mtimeNs/ctimeNs/size/ino, and so can a second file
 * added to a folder. Anything changed within this window of the scan that read it is read again
 * until the window has elapsed.
 */
const RACE_WINDOW_MS = 100;

/** An unpacking tool can put an old mtime back on what it just wrote, but not an old ctime. */
function isSafeToTrust(sig: FileStatSignature, readStartedAt: number): boolean {
  const changedNs = sig.mtimeNs > sig.ctimeNs ? sig.mtimeNs : sig.ctimeNs;
  return readStartedAt - Number(changedNs) / 1e6 >= RACE_WINDOW_MS;
}

export interface ParsedSkillMeta {
  frontmatter: Record<string, string>;
  description: string;
  userInvoked: boolean;
  lastDated: string | null;
  /** `metadata.group` from the frontmatter, written "Group" or "Group / Sub-group". */
  metadataGroup: string | null;
}

interface FileEntry extends CachedReadFile {
  lastScanId: number;
}

interface FolderListing extends CachedFolder {
  lastScanId: number;
}

interface MentionEntry {
  text: string;
  isMarkdown: boolean;
  value: Mention[];
  lastScanId: number;
}

interface ConfigEntry {
  kind: string;
  sig: FileStatSignature;
  value: unknown;
  safeToTrust: boolean;
  lastScanId: number;
}

/**
 * Per-service incremental scan cache. Never instantiated at module scope so direct `scan()`
 * calls remain cold and isolated.
 */
export class ScanCache implements FileReadCache {
  private scanId = 0;
  private readonly profileVolume = statSync(os.homedir(), { bigint: true, throwIfNoEntry: false })
    ?.dev;
  private readonly files = new Map<string, FileEntry>();
  private readonly folders = new Map<string, FolderListing>();
  private readonly skillMeta = new WeakMap<ReadFile, ParsedSkillMeta>();
  private readonly codexPolicies = new WeakMap<ReadFile, boolean | null>();
  private readonly docDates = new WeakMap<ReadFile, string | null>();
  private registryCache: { text: string; parsed: Registry } | null = null;
  private mentionsKnownKey = "";
  private readonly mentions = new Map<string, MentionEntry>();
  private readonly configs = new Map<string, ConfigEntry>();

  beginScan(): void {
    this.scanId += 1;
  }

  endScan(): void {
    for (const [key, entry] of this.files) {
      if (entry.lastScanId !== this.scanId) this.files.delete(key);
    }
    for (const [key, entry] of this.folders) {
      if (entry.lastScanId !== this.scanId) this.folders.delete(key);
    }
    for (const [key, entry] of this.mentions) {
      if (entry.lastScanId !== this.scanId) this.mentions.delete(key);
    }
    for (const [key, entry] of this.configs) {
      if (entry.lastScanId !== this.scanId) this.configs.delete(key);
    }
  }

  getFile(abs: string, relPath: string): CachedReadFile | undefined {
    const entry = this.files.get(foldCase(abs));
    if (!entry || entry.value.file.path !== relPath || entry.value.file.abs !== abs) {
      return undefined;
    }
    entry.lastScanId = this.scanId;
    return entry;
  }

  setFile(value: ReadFile, readStartedAt: number): void {
    this.files.set(foldCase(value.file.abs), {
      value,
      safeToTrust: isSafeToTrust(value.sig, readStartedAt),
      lastScanId: this.scanId,
    });
  }

  deleteFile(abs: string): void {
    this.files.delete(foldCase(abs));
  }

  getFolder(dir: string): CachedFolder | undefined {
    const listing = this.folders.get(dir);
    if (listing) listing.lastScanId = this.scanId;
    return listing;
  }

  /**
   * Not every file system moves a folder's times when its entries change. NTFS does, and Windows
   * keeps user profiles on it, so a listing is trusted only on the volume that holds the profile.
   */
  setFolder(
    dir: string,
    sig: FileStatSignature,
    entries: CachedFolder["entries"],
    readStartedAt: number,
  ): void {
    this.folders.set(dir, {
      sig: signatureOf(sig),
      entries,
      safeToTrust: sig.dev === this.profileVolume && isSafeToTrust(sig, readStartedAt),
      lastScanId: this.scanId,
    });
  }

  getSkillMeta(file: ReadFile): ParsedSkillMeta | undefined {
    return this.skillMeta.get(file);
  }

  setSkillMeta(file: ReadFile, meta: ParsedSkillMeta): void {
    this.skillMeta.set(file, meta);
  }

  getCodexPolicy(file: ReadFile): boolean | null | undefined {
    return this.codexPolicies.get(file);
  }

  setCodexPolicy(file: ReadFile, policy: boolean | null): void {
    this.codexPolicies.set(file, policy);
  }

  getDocDate(file: ReadFile): string | null | undefined {
    return this.docDates.get(file);
  }

  setDocDate(file: ReadFile, date: string | null): void {
    this.docDates.set(file, date);
  }

  getRegistry(text: string): Registry | undefined {
    return this.registryCache?.text === text ? this.registryCache.parsed : undefined;
  }

  setRegistry(text: string, parsed: Registry): void {
    this.registryCache = { text, parsed };
  }

  prepareMentions(knownKey: string): void {
    if (this.mentionsKnownKey !== knownKey) {
      this.mentionsKnownKey = knownKey;
      this.mentions.clear();
    }
  }

  getMentions(abs: string, text: string, isMarkdown: boolean): Mention[] | undefined {
    const entry = this.mentions.get(foldCase(abs));
    if (!entry || entry.text !== text || entry.isMarkdown !== isMarkdown) return undefined;
    entry.lastScanId = this.scanId;
    return entry.value;
  }

  setMentions(abs: string, text: string, isMarkdown: boolean, value: Mention[]): void {
    this.mentions.set(foldCase(abs), {
      text,
      isMarkdown,
      value,
      lastScanId: this.scanId,
    });
  }

  /** Stores only already-redacted config projections (never raw config contents or tokens). */
  getConfig<T>(
    abs: string,
    kind: string,
  ): { sig: FileStatSignature; value: T; safeToTrust: boolean } | undefined {
    const entry = this.configs.get(foldCase(abs));
    if (!entry || entry.kind !== kind) return undefined;
    entry.lastScanId = this.scanId;
    return { sig: entry.sig, value: entry.value as T, safeToTrust: entry.safeToTrust };
  }

  setConfig<T>(
    abs: string,
    kind: string,
    sig: FileStatSignature,
    value: T,
    readStartedAt: number,
  ): void {
    this.configs.set(foldCase(abs), {
      kind,
      sig: signatureOf(sig),
      value,
      safeToTrust: isSafeToTrust(sig, readStartedAt),
      lastScanId: this.scanId,
    });
  }

  deleteConfig(abs: string): void {
    this.configs.delete(foldCase(abs));
  }
}
