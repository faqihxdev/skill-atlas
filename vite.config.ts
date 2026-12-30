import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { DEV_API_PORT, DEV_WEB_PORT, portFrom } from "./src/shared/ports.ts";

const STARTUP_FONTS = [
  /^assets\/instrument-sans-latin-wght-normal-[^/]+\.woff2$/,
  /^assets\/source-sans-3-latin-wght-normal-[^/]+\.woff2$/,
  /^assets\/ibm-plex-mono-latin-400-normal-[^/]+\.woff2$/,
];

/** Preloads the three Latin fonts used on first paint in production builds, without dev symlink mismatches. */
function preloadStartupFonts(): Plugin {
  return {
    name: "preload-startup-fonts",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        if (!ctx.bundle) {
          throw new Error("preload-startup-fonts: build bundle is unavailable");
        }
        const files = Object.keys(ctx.bundle);
        return STARTUP_FONTS.map((pattern) => {
          const matches = files.filter((file) => pattern.test(file));
          const match = matches[0];
          if (matches.length !== 1 || !match) {
            throw new Error(
              `preload-startup-fonts: expected 1 built asset matching ${pattern.source}, found ${matches.length}`,
            );
          }
          return {
            tag: "link",
            attrs: {
              rel: "preload",
              as: "font",
              type: "font/woff2",
              crossorigin: "",
              href: `/${match}`,
            },
            injectTo: "head" as const,
          };
        });
      },
    },
  };
}

const env = process.env;
const apiPort = portFrom("SKILL_ATLAS_PORT", env["SKILL_ATLAS_PORT"], DEV_API_PORT);
const webPort = portFrom("SKILL_ATLAS_WEB_PORT", env["SKILL_ATLAS_WEB_PORT"], DEV_WEB_PORT);

export default defineConfig({
  plugins: [
    react(),
    babel({
      include: /[\\/]src[\\/]web[\\/].*\.[tj]sx?$/,
      presets: [reactCompilerPreset()],
    }),
    tailwindcss(),
    preloadStartupFonts(),
  ],
  server: {
    host: "127.0.0.1",
    port: webPort,
    strictPort: true,
    proxy: {
      "/api": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
    },
  },
  build: {
    // The CLI bundle sits beside it in dist/, outside what the static server serves.
    outDir: "dist/web",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "flow-vendor",
              test: /node_modules[\\/](@xyflow|d3-(?:color|dispatch|drag|ease|interpolate|selection|timer|transition|zoom))[\\/]/,
            },
            {
              name: "ui-vendor",
              test: /node_modules[\\/](@base-ui|@floating-ui)[\\/]/,
              // Dialogs and tabs load with the panels that use them.
              tags: ["$initial"],
            },
          ],
        },
      },
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
