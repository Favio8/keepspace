import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { demoScenePlugin, minifyGlslPlugin } from "./vite.shared";

// Desktop Web Console (`/`) + `?embed=1` canvas mode. Relative base so the Worker can
// host `dist/` at `/`, `/console/` or any sub-path.
export default defineConfig({
  base: "./",
  plugins: [demoScenePlugin(), minifyGlslPlugin()],
  server: { port: 5173, host: true },
  preview: { port: 4173, host: true },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      input: { index: resolve(dirname(fileURLToPath(import.meta.url)), "index.html") },
    },
  },
  worker: { format: "iife" },
});
