# @keepspace/viewer

3D Gaussian Splatting viewer for KeepSpace. One codebase, two outputs:

| Command | Output | Use |
| :--- | :--- | :--- |
| `npm run dev` | Vite dev server on `:5173` | Console at `/`, canvas at `/?embed=1&demo=1`. The Worker is expected at `http://127.0.0.1:8787` (override with `VITE_API_BASE_URL` or `?api=`). |
| `npm run build` | `dist/` | Desktop Web Console (`/`) plus embedded canvas (`/?embed=1`). Relative base, so the Worker serves it at `/`. Ships `demo/` for the offline demo preview. |
| `npm run build:embed` | `dist-embed/embed.html` | A single self-contained HTML file for Android WebView: no fonts, CDN scripts, WASM or worker fetches. |
| `npm run sync:mobile` | `apps/mobile/assets/viewer/` | Copies `embed.html` and records its digest and size in `embeddedViewerMeta.ts`. |
| `npm run verify` | `.verify/*.png` | Headless Chrome end-to-end check of both builds. Use `npm run verify -- --with-worker` to include a temporary Mock gallery. Set `KS_VERIFY_TMP=1` to write screenshots into a fresh folder in the repository's `tmp/`. External Worker addresses are rejected. |
| `npm run verify -- --phone-only` | `.verify/offline-phone.png` | After `build:embed` and `sync:mobile`, compare the mobile asset byte for byte and load it over `file://` in network-disabled Chromium. Emulates a 360 × 780 phone viewport to check model streaming, rendering and touch picking. No HTTP server is started. Device performance still requires Android testing. |

## Renderer

The renderer uses WebGL2 directly.

- Loaders decode `.ply` (standard 3DGS, with any property order), `.spz` (v2/v3, gzip via pure-JS `fflate`) and `.splat` into one `SplatData` buffer.
- GLSL 3.00 ES projects each 3D covariance to a screen-space ellipse and draws instanced quads with premultiplied alpha and SH0 through SH3 color.
- When reducing point count, the mobile decoder chooses one repeatable sample per stratum, consistently across SPZ attribute planes, PLY and SPLAT rows. This avoids dropping an entire interleaved layer. Oversized files can be downloaded as compact derivatives.
- A two-pass 16-bit radix sort orders splats back to front. It runs on the main thread up to 60k splats and in an inline Blob worker above that. A failed or stalled worker falls back to a synchronous sort using the latest camera. The first draw waits for a real ordering. No `SharedArrayBuffer` or cross-origin isolation is required.
- Picking composites intersections front to back using a depth heap, and reports the surface where accumulated opacity reaches 0.5. A miss emits `ERR_NO_SURFACE_HIT`.
- The desktop console labels models created by the phone with `reconstruction.engine = "device"`. The available Worker engines remain `brush`, `gsplat` and `mock`. A phone share without an original video can be viewed and annotated. To retrain, the Worker needs the original and an available training engine.

## Upload and recovery

The console saves a resume key for each file, node and set of options. Closing the page preserves that session. Explicit cancellation asks the original Worker to release unfinished chunks, and it retains the key if cancellation cannot be confirmed. A completed session is checked against a read-only receipt, with support for the older completion endpoint. The console distinguishes a saved original awaiting recovery from a running job and a published model.

Adding coordinates from the video's embedded metadata is opt-in. This controls the space location while leaving the original file unchanged. Demo generation requires explicit confirmation.

## Bridge

`src/bridge/` implements `keepspace-bridge/v1` from `docs/CONTRACTS.md` §3. Inbound messages are accepted on both `window` and `document`, as strings or objects, and are validated before use. Outbound messages go through `ReactNativeWebView.postMessage`, or `parent.postMessage` when the viewer runs in an iframe. `window.KeepSpaceViewer.receive(raw)` is a convenience hook for `injectJavaScript`.

For a tagged `LOAD_SPACE`, keep the native loading overlay until both `MODEL_LOADED` and `FIRST_FRAME` arrive for that space and request ID. During the native file fallback, pass the same ID to `__ksStreamStart(byteCount, requestId)`, `__ksStreamChunk(slice, requestId)` and the payload of `__ksStreamFinish(message)`. A tagged transfer must match the announced byte count. Stale chunks and aborts are ignored. Pin updates for the same request are applied without resetting the transfer.
