import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { minifyGlslPlugin } from "./vite.shared";

// Self-contained offline bundle for Android WebView: one HTML file, every script, style
// and the workers inlined. No fonts, CDN scripts or worker/WASM fetches.
export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [minifyGlslPlugin(), viteSingleFile({ removeViteModuleLoader: true })],
  build: {
    outDir: "dist-embed",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: { embed: resolve(dirname(fileURLToPath(import.meta.url)), "embed.html") },
    },
  },
  worker: { format: "iife" },
});
