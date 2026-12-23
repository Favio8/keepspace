# @keepspace/viewer

3D Gaussian Splatting viewer for KeepSpace. One codebase, two outputs:

| Command | Output | Use |
| :--- | :--- | :--- |
| `npm run dev` | Vite dev server on `:5173` | Console at `/`, canvas at `/?embed=1&demo=1`. The Worker is expected at `http://127.0.0.1:8787` (override with `VITE_API_BASE_URL` or `?api=`). |
| `npm run build` | `dist/` | Desktop Web Console (`/`) plus embedded canvas (`/?embed=1`). Relative base, so the Worker serves it at `/`. Ships `demo/` for the offline demo preview. |
| `npm run build:embed` | `dist-embed/embed.html` | A single self-contained HTML file for Android WebView: no fonts, CDN scripts, WASM or worker fetches. |
| `npm run sync:mobile` | `apps/mobile/assets/viewer/` | Copies `embed.html` and writes `embeddedViewerHtml.ts` (`EMBEDDED_VIEWER_HTML`, `_VERSION`, `_IS_FALLBACK`). Phase 2 only. |
| `npm run verify` | `.verify/*.png` | Headless Chrome end-to-end check of both builds. Set `KS_WORKER_URL=http://127.0.0.1:8787` to also exercise a live Worker. |

## Renderer

The renderer is a custom WebGL2 Gaussian splatting renderer built on Three.js, not a third-party splat library:

- Loaders decode `.ply` (standard 3DGS, with any property order), `.spz` (v2/v3, gzip via pure-JS `fflate`) and `.splat` into one `SplatData` buffer.
- `ShaderMaterial` (GLSL 3.00 ES) projects each 3D covariance to a screen-space ellipse (EWA), draws instanced quads with `exp(-½r²)` falloff and premultiplied alpha, and uses SH DC color.
- An O(n) 16-bit counting sort orders splats back to front. It runs on the main thread up to 60k splats and in an inline Blob worker above that, falling back to the main thread if the worker fails. No `SharedArrayBuffer` and no cross-origin isolation are required.
- Picking runs on the CPU against the same buffer. It tests rays against splat ellipsoids with opacity > 0.35, composites hits front to back, and reports the surface where accumulated alpha reaches 0.5. A miss emits `ERR_NO_SURFACE_HIT`.

## Bridge

`src/bridge/` implements `keepspace-bridge/v1` from `docs/CONTRACTS.md` §3. Inbound messages are accepted on both `window` and `document`, as strings or objects, and are validated before use. Outbound messages go through `ReactNativeWebView.postMessage`, or `parent.postMessage` when the viewer runs in an iframe. `window.KeepSpaceViewer.receive(raw)` is a convenience hook for `injectJavaScript`.
