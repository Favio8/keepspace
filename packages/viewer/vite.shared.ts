import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/**
 * Serves `samples/demo_scene/*` under `./demo/` during dev and emits it into `dist/demo/`
 * on build, so the console can offer an offline "Demo Scene" preview without the Worker.
 * The samples folder is read only; nothing outside packages/viewer is written.
 */
export function demoScenePlugin(): Plugin {
  const demoDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../samples/demo_scene");
  const files = ["scene.ply", "manifest.json"];
  const mime: Record<string, string> = {
    "scene.ply": "application/octet-stream",
    "manifest.json": "application/json; charset=utf-8",
  };
  return {
    name: "keepspace-demo-scene",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0] ?? "";
        const match = /\/demo\/([\w.]+)$/.exec(url);
        const name = match?.[1];
        if (!name || !files.includes(name)) return next();
        const full = resolve(demoDir, name);
        if (!existsSync(full)) return next();
        res.setHeader("Content-Type", mime[name] ?? "application/octet-stream");
        res.end(readFileSync(full));
      });
    },
    generateBundle() {
      for (const name of files) {
        const full = resolve(demoDir, name);
        if (!existsSync(full)) {
          this.warn(`demo scene asset missing: ${full}`);
          continue;
        }
        this.emitFile({ type: "asset", fileName: `demo/${name}`, source: readFileSync(full) });
      }
    },
  };
}
