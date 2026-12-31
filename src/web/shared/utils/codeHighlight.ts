import type { HLJSApi, LanguageFn } from "highlight.js";

export type HighlightNode = string | { className: string; children: HighlightNode[] };
export type HighlightLine = HighlightNode[];

/** Skip highlighting very large files so huge minified assets never stall the reader. */
export const MAX_HIGHLIGHT_CHARS = 120_000;

type LanguageLoader = () => Promise<{ default: LanguageFn }>;

const LOADERS: Record<string, LanguageLoader> = {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  clojure: () => import("highlight.js/lib/languages/clojure"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  dart: () => import("highlight.js/lib/languages/dart"),
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  dos: () => import("highlight.js/lib/languages/dos"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  groovy: () => import("highlight.js/lib/languages/groovy"),
  haskell: () => import("highlight.js/lib/languages/haskell"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  nginx: () => import("highlight.js/lib/languages/nginx"),
  nix: () => import("highlight.js/lib/languages/nix"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  properties: () => import("highlight.js/lib/languages/properties"),
  python: () => import("highlight.js/lib/languages/python"),
  r: () => import("highlight.js/lib/languages/r"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scala: () => import("highlight.js/lib/languages/scala"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
};

/**
 * Some grammars register sub-languages for embedded blocks (for instance `markdown` embeds `xml`,
 * and `shell` embeds `bash`). Load those before registering the outer grammar.
 */
const DEPENDENCIES: Partial<Record<string, readonly string[]>> = {
  dockerfile: ["bash"],
  javascript: ["xml"],
  markdown: ["xml"],
  shell: ["bash"],
  typescript: ["xml"],
  xml: ["css", "javascript"],
};

const ALIASES: Record<string, string> = {
  // TypeScript & JavaScript
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsonc: "javascript",
  // Python
  py: "python",
  pyw: "python",
  pyi: "python",
  python: "python",
  // Systems & compiled languages
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  "c++": "cpp",
  cs: "csharp",
  csharp: "csharp",
  "c#": "csharp",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  swift: "swift",
  m: "objectivec",
  mm: "objectivec",
  objc: "objectivec",
  objectivec: "objectivec",
  scala: "scala",
  dart: "dart",
  hs: "haskell",
  haskell: "haskell",
  // Scripting & functional
  rb: "ruby",
  ruby: "ruby",
  php: "php",
  lua: "lua",
  r: "r",
  pl: "perl",
  pm: "perl",
  perl: "perl",
  ex: "elixir",
  exs: "elixir",
  elixir: "elixir",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  clojure: "clojure",
  groovy: "groovy",
  gradle: "groovy",
  nix: "nix",
  // Shell & DevOps
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  shell: "shell",
  console: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  pwsh: "powershell",
  powershell: "powershell",
  bat: "dos",
  cmd: "dos",
  dos: "dos",
  docker: "dockerfile",
  dockerfile: "dockerfile",
  make: "makefile",
  makefile: "makefile",
  mk: "makefile",
  nginx: "nginx",
  // Web, data, query & docs
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  xhtml: "xml",
  plist: "xml",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  json: "json",
  jsonl: "json",
  ndjson: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  editorconfig: "ini",
  env: "properties",
  dotenv: "properties",
  properties: "properties",
  sql: "sql",
  sqlite: "sql",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
  graphql: "graphql",
  gql: "graphql",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
  worddiff: "diff",
};

const SPECIAL_FILES: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  justfile: "makefile",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".bash_profile": "bash",
  ".env": "properties",
  ".npmrc": "ini",
  ".editorconfig": "ini",
  ".gitconfig": "ini",
  ".gitignore": "bash",
};

/** Maps a fenced code language tag or alias to a loadable highlight.js language name, or null. */
export function normalizeLanguage(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "" || cleaned === "text" || cleaned === "txt" || cleaned === "plain") {
    return null;
  }
  const direct = ALIASES[cleaned];
  if (direct) return direct;
  return cleaned in LOADERS ? cleaned : null;
}

/** Resolves a highlight.js language name from a file path's basename or extension, or null. */
export function languageForPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const base = filePath.slice(slash + 1).toLowerCase();
  if (base === "") return null;
  const special = SPECIAL_FILES[base];
  if (special) return special;
  if (base.startsWith(".env.")) return "properties";
  if (base.startsWith("dockerfile.")) return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null;
  return normalizeLanguage(base.slice(dot + 1));
}

let corePromise: Promise<HLJSApi> | null = null;
let loadedCore: HLJSApi | null = null;
const registered = new Set<string>();
const loadingSingle = new Map<string, Promise<void>>();

async function loadCore(): Promise<HLJSApi> {
  if (loadedCore) return loadedCore;
  corePromise ??= import("highlight.js/lib/core").then((mod) => {
    loadedCore = mod.default;
    return loadedCore;
  });
  return corePromise;
}

function withEmbedded(language: string, all = new Set<string>()): Set<string> {
  if (all.has(language) || !(language in LOADERS)) return all;
  all.add(language);
  for (const dep of DEPENDENCIES[language] ?? []) withEmbedded(dep, all);
  return all;
}

/** Synchronously returns the core instance when `language` and its embedded grammars are ready. */
export function readyHighlighter(language: string | null): HLJSApi | null {
  if (!language || !loadedCore || !(language in LOADERS)) return null;
  for (const name of withEmbedded(language)) {
    if (!registered.has(name)) return null;
  }
  return loadedCore;
}

async function registerSingle(core: HLJSApi, language: string): Promise<void> {
  if (registered.has(language)) return;
  const loader = LOADERS[language];
  if (!loader) return;
  let inflight = loadingSingle.get(language);
  if (!inflight) {
    inflight = loader()
      .then((mod) => {
        if (!registered.has(language)) {
          core.registerLanguage(language, mod.default);
          registered.add(language);
        }
      })
      .finally(() => {
        loadingSingle.delete(language);
      });
    loadingSingle.set(language, inflight);
  }
  await inflight;
}

/**
 * Lazily loads `highlight.js/lib/core` and the grammar for `language` plus all transitively
 * embedded grammars. Each grammar loads independently so concurrent cyclic pairs (such as `xml`
 * and `javascript`) can never deadlock.
 */
export async function loadLanguage(language: string): Promise<HLJSApi | null> {
  if (!(language in LOADERS)) return null;
  const ready = readyHighlighter(language);
  if (ready) return ready;
  const core = await loadCore();
  await Promise.all([...withEmbedded(language)].map((name) => registerSingle(core, name)));
  return core;
}

const ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
  "&#x2F;": "/",
};

function decodeEntities(raw: string): string {
  return raw.replace(/&(?:lt|gt|amp|quot|#x27|#39|#x2F);/g, (entity) => ENTITIES[entity] ?? entity);
}

/**
 * Parses highlight.js's safe HTML output (`<span class="hljs-...">`, `</span>` and escaped text)
 * into per-line React-ready token trees, automatically closing and re-opening active spans across
 * line breaks so multi-line comments and strings highlight accurately per row in `CodeView`.
 */
export function parseHljsLines(html: string): HighlightLine[] {
  const lines: HighlightLine[] = [];
  const openClasses: string[] = [];

  const startLine = (): { root: HighlightNode[]; stack: HighlightNode[][] } => {
    const root: HighlightNode[] = [];
    const stack: HighlightNode[][] = [root];
    for (const className of openClasses) {
      const node: HighlightNode = { className, children: [] };
      stack.at(-1)?.push(node);
      stack.push(node.children);
    }
    return { root, stack };
  };

  let current = startLine();
  const pushText = (raw: string) => {
    if (raw === "") return;
    const parts = raw.split("\n");
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        lines.push(current.root);
        current = startLine();
      }
      const part = parts[i];
      if (part) current.stack.at(-1)?.push(decodeEntities(part));
    }
  };

  const tagRe = /<span class="([^"]*)">|<\/span>/g;
  let cursor = 0;
  for (const match of html.matchAll(tagRe)) {
    if (match.index > cursor) pushText(html.slice(cursor, match.index));
    const className = match[1];
    if (className !== undefined) {
      openClasses.push(className);
      const node: HighlightNode = { className, children: [] };
      current.stack.at(-1)?.push(node);
      current.stack.push(node.children);
    } else if (openClasses.length > 0) {
      openClasses.pop();
      if (current.stack.length > 1) current.stack.pop();
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < html.length) pushText(html.slice(cursor));
  lines.push(current.root);
  return lines;
}

/** Highlights `code` with a loaded `hljs` instance into per-line token trees, or null on skip. */
export function highlightLines(
  hljs: HLJSApi,
  code: string,
  language: string,
): HighlightLine[] | null {
  if (code === "" || code.length > MAX_HIGHLIGHT_CHARS) return null;
  try {
    const result = hljs.highlight(code, { language, ignoreIllegals: true });
    return parseHljsLines(result.value);
  } catch {
    return null;
  }
}
