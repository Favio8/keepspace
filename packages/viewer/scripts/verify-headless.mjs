#!/usr/bin/env node
/**
 * Headless end-to-end check of the built viewer (no extra npm deps: raw CDP over Node's WebSocket).
 *
 *   npm run build && npm run build:embed && node scripts/verify-headless.mjs
 *
 * 1. dist-embed/embed.html (single file): READY → LOAD_SPACE(splatBase64 of the demo .ply)
 *    → pixels rendered → PIN_PLACED on a surface tap → ERR_NO_SURFACE_HIT on an empty-sky tap
 *    → CAMERA_SAVE_DEFAULT round trip → ERR_INVALID_MESSAGE on a bad message.
 *    + unaligned-header PLY (64 KB scratch reader) renders.
 *    + SH degree 1 view-dependent color: synthetic SPZ v3 (shDegree 1 and 3) and PLY f_rest
 *      scenes render red from +Z and blue from −Z; an SH0 control looks identical from both.
 * 2. dist/ Desktop Console with no Worker: offline panel → "预览演示空间" → demo renders,
 *    stage stacking isolation, toasts inside the workspace, idle render loop sleeps,
 *    shortcuts (5 / M / Esc), drawer grid without gaps, narrow 900 px / 760 px layouts.
 * Screenshots land in .verify/. Set CHROME_PATH to override the browser.
 * 无第三方依赖的无头浏览器端到端校验。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, ".verify");
mkdirSync(outDir, { recursive: true });

const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((p) => p && existsSync(p));
if (!CHROME) throw new Error("No Chrome/Edge found; set CHROME_PATH");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".ply": "application/octet-stream" };
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  let rel = decodeURIComponent(url.pathname);
  const base = rel.startsWith("/embed/") ? join(root, "dist-embed") : join(root, "dist");
  rel = rel.replace(/^\/embed\//, "/");
  if (rel.endsWith("/")) rel += "index.html";
  const file = normalize(join(base, rel));
  if (!file.startsWith(base) || !existsSync(file)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = join(tmpdir(), `ks-verify-${Date.now()}`);
const chrome = spawn(CHROME, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
  "--window-size=1440,900", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise((resolveUrl, reject) => {
  let buf = "";
  chrome.stderr.on("data", (d) => {
    buf += d;
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
    if (m) resolveUrl(m[1]);
  });
  setTimeout(() => reject(new Error("Chrome did not start")), 20000);
});

// ---- minimal CDP client ----
const browserWs = new WebSocket(wsUrl);
await new Promise((r) => browserWs.addEventListener("open", r));
let seq = 0;
const pending = new Map();
const listeners = [];
browserWs.addEventListener("message", (e) => {
  const msg = JSON.parse(e.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve: ok, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : ok(msg.result);
  } else for (const l of listeners) l(msg);
});
const send = (method, params = {}, sessionId) =>
  new Promise((ok, reject) => {
    const id = ++seq;
    pending.set(id, { resolve: ok, reject });
    browserWs.send(JSON.stringify({ id, method, params, sessionId }));
  });

async function openPage(url, preload, { block = [] } = {}) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const logs = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.consoleAPICalled") logs.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (msg.method === "Runtime.exceptionThrown") logs.push(`EXCEPTION: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    // Simulate "Worker unreachable" even when a real Worker is running on this machine.
    if (msg.method === "Fetch.requestPaused") void s("Fetch.failRequest", { requestId: msg.params.requestId, errorReason: "ConnectionRefused" });
  });
  if (block.length) await s("Fetch.enable", { patterns: block.map((urlPattern) => ({ urlPattern })) });
  await s("Runtime.enable");
  await s("Page.enable");
  const requests = [];
  listeners.push((msg) => {
    if (msg.sessionId === sessionId && msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
  });
  await s("Network.enable");
  await s("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  if (preload) await s("Page.addScriptToEvaluateOnNewDocument", { source: preload });
  await s("Page.navigate", { url });
  const evaluate = async (expression) => {
    const r = await s("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expression, timeout = 20000) => {
    const t0 = Date.now();
    for (;;) {
      const v = await evaluate(expression).catch(() => null);
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${expression}\n${logs.join("\n")}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const click = async (x, y) => {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await s("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
    }
  };
  const screenshot = async (name) => {
    const { data } = await s("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(outDir, name), Buffer.from(data, "base64"));
    // ratio of pixels that differ from the #0B0B0C viewport background inside a region
    return data;
  };
  const litRatio = (png, rect) => evaluate(`(async () => {
    const img = new Image(); img.src = "data:image/png;base64,${png}"; await img.decode();
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
    const g = c.getContext("2d"); g.drawImage(img, 0, 0);
    const [x, y, w, h] = ${JSON.stringify(rect)};
    const d = g.getImageData(x, y, w, h).data; let lit = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i]-11) + Math.abs(d[i+1]-11) + Math.abs(d[i+2]-12) > 30) lit++;
    return lit / (w * h);
  })()`);
  const meanRgb = (png, rect) => evaluate(`(async () => {
    const img = new Image(); img.src = "data:image/png;base64,${png}"; await img.decode();
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
    const g = c.getContext("2d"); g.drawImage(img, 0, 0);
    const [x, y, w, h] = ${JSON.stringify(rect)};
    const d = g.getImageData(x, y, w, h).data; const s = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; }
    return s.map((v) => Math.round(v / (w * h)));
  })()`);
  const setFiles = async (selector, files) => {
    const { root: doc } = await s("DOM.getDocument", { depth: 1 });
    const { nodeId } = await s("DOM.querySelector", { nodeId: doc.nodeId, selector });
    await s("DOM.setFileInputFiles", { nodeId, files });
  };
  const setViewport = (width, height) => s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const key = async (k, code = k) => {
    for (const type of ["keyDown", "keyUp"]) await s("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: k.length === 1 ? k.toUpperCase().charCodeAt(0) : k === "Escape" ? 27 : 0 });
  };
  return { evaluate, waitFor, click, screenshot, litRatio, meanRgb, setFiles, setViewport, key, logs, requests, close: () => send("Target.closeTarget", { targetId }) };
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const manifest = JSON.parse(readFileSync(join(root, "dist/demo/manifest.json"), "utf8"));
const plyBytes = readFileSync(join(root, "dist/demo/scene.ply"));
const plyB64 = plyBytes.toString("base64");

/** Minimal Niantic SPZ v3 encoder (gzip, 24-bit fixed positions, smallest-three quats). */
function encodeSpzV3(ply, { flags = 0, fractionalBits = 12 } = {}) {
  const head = ply.subarray(0, 4096).toString("latin1");
  const end = head.indexOf("end_header") + "end_header".length + 1;
  const props = [...head.slice(0, end).matchAll(/property float (\w+)/g)].map((m) => m[1]);
  const n = Number(/element vertex (\d+)/.exec(head)[1]);
  const stride = props.length;
  const f = new Float32Array(ply.buffer.slice(ply.byteOffset + end, ply.byteOffset + end + n * stride * 4));
  const at = (i, name) => f[i * stride + props.indexOf(name)];
  const out = Buffer.alloc(16 + n * (9 + 1 + 3 + 3 + 4));
  out.writeUInt32LE(0x5053474e, 0);
  out.writeUInt32LE(3, 4);
  out.writeUInt32LE(n, 8);
  out.writeUInt8(0, 12); // shDegree
  out.writeUInt8(fractionalBits, 13);
  out.writeUInt8(flags, 14);
  const pos = 16, alpha = pos + n * 9, color = alpha + n, scale = color + n * 3, rot = scale + n * 3;
  const u8 = (v) => Math.max(0, Math.min(255, Math.round(v)));
  for (let i = 0; i < n; i++) {
    ["x", "y", "z"].forEach((k, a) => {
      let v = Math.round(at(i, k) * (1 << fractionalBits));
      v &= 0xffffff;
      out[pos + (i * 3 + a) * 3] = v & 0xff;
      out[pos + (i * 3 + a) * 3 + 1] = (v >> 8) & 0xff;
      out[pos + (i * 3 + a) * 3 + 2] = (v >> 16) & 0xff;
      out[color + i * 3 + a] = u8((at(i, `f_dc_${a}`) * 0.15 + 0.5) * 255);
      out[scale + i * 3 + a] = u8((at(i, `scale_${a}`) + 10) * 16);
    });
    out[alpha + i] = u8(255 / (1 + Math.exp(-at(i, "opacity"))));
    // PLY rot_0..3 = (w, x, y, z); SPZ quaternion order is (x, y, z, w)
    let q = [at(i, "rot_1"), at(i, "rot_2"), at(i, "rot_3"), at(i, "rot_0")];
    const len = Math.hypot(...q) || 1;
    q = q.map((v) => v / len);
    let largest = 0;
    for (let k = 1; k < 4; k++) if (Math.abs(q[k]) > Math.abs(q[largest])) largest = k;
    if (q[largest] < 0) q = q.map((v) => -v);
    let comp = largest;
    for (let k = 0; k < 4; k++) {
      if (k === largest) continue;
      const mag = Math.min(511, Math.round(511 * (Math.abs(q[k]) / Math.SQRT1_2)));
      comp = ((comp << 10) | ((q[k] < 0 ? 1 : 0) << 9) | mag) >>> 0;
    }
    out.writeUInt32LE(comp >>> 0, rot + i * 4);
  }
  return gzipSync(out);
}

/**
 * Synthetic SH test scene: GRID² gray isotropic splats in the z = 0 plane (identity rotation).
 * Every 4th splat is dead (α = 0) and carries the inverted SH, so a misaligned `sh1` compaction
 * would visibly pollute the live splats. `bands(dead)` returns degree-1 coefficients
 * [[y_r, y_g, y_b], [z_r, z_g, z_b], [x_r, x_g, x_b]].
 */
const SH_GRID = 48;
const SH_SIGMA = 0.035;
function shScenePoints() {
  const pts = [];
  for (let gy = 0; gy < SH_GRID; gy++) {
    for (let gx = 0; gx < SH_GRID; gx++) {
      const i = gy * SH_GRID + gx;
      pts.push({ p: [(gx / (SH_GRID - 1) - 0.5) * 2, (gy / (SH_GRID - 1) - 0.5) * 2, 0], dead: i % 4 === 3 });
    }
  }
  return pts;
}
/** Live: red when seen from +Z (view dir −Z), blue when seen from −Z. Bands y / x hold decoys. */
const shBands = (dead) => {
  const z = [-1, 0.5, 1];
  return [[0.9, -0.9, 0.9], dead ? z.map((v) => -v) : z, [-0.9, 0.9, -0.9]];
};

/** SPZ v3 of `shScenePoints()` with `shDegree` (0..3); degree ≥ 2 bands are filled with junk. */
function encodeShSpz(shDegree) {
  const pts = shScenePoints();
  const n = pts.length;
  const dim = [0, 3, 8, 15][shDegree];
  const fractionalBits = 12;
  const out = Buffer.alloc(16 + n * (9 + 1 + 3 + 3 + 4 + dim * 3));
  out.writeUInt32LE(0x5053474e, 0);
  out.writeUInt32LE(3, 4);
  out.writeUInt32LE(n, 8);
  out.writeUInt8(shDegree, 12);
  out.writeUInt8(fractionalBits, 13);
  out.writeUInt8(0, 14);
  const pos = 16, alpha = pos + n * 9, color = alpha + n, scale = color + n * 3, rot = scale + n * 3, sh = rot + n * 4;
  const q = (v) => Math.max(0, Math.min(255, Math.round(v * 128 + 128)));
  const scaleByte = Math.round((Math.log(SH_SIGMA) + 10) * 16);
  pts.forEach(({ p, dead }, i) => {
    for (let a = 0; a < 3; a++) {
      const v = Math.round(p[a] * (1 << fractionalBits)) & 0xffffff;
      out[pos + (i * 3 + a) * 3] = v & 0xff;
      out[pos + (i * 3 + a) * 3 + 1] = (v >> 8) & 0xff;
      out[pos + (i * 3 + a) * 3 + 2] = (v >> 16) & 0xff;
      out[color + i * 3 + a] = 128; // DC ≈ 0 → gray 0.5
      out[scale + i * 3 + a] = scaleByte;
    }
    out[alpha + i] = dead ? 0 : 250;
    out.writeUInt32LE((3 << 30) >>> 0, rot + i * 4); // identity: largest = w, others 0
    const b = shBands(dead);
    for (let k = 0; k < dim; k++) {
      for (let c = 0; c < 3; c++) out[sh + (i * dim + k) * 3 + c] = k < 3 ? q(b[k][c]) : (k + c) % 2 ? 255 : 0;
    }
  });
  return gzipSync(out);
}

/** Standard 3DGS PLY of `shScenePoints()` with 45 channel-major f_rest (degree 3, K = 15). */
function encodeShPly() {
  const pts = shScenePoints();
  const K = 15;
  const props = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", ...Array.from({ length: 3 * K }, (_, i) => `f_rest_${i}`),
    "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${pts.length}\n${props.map((p) => `property float ${p}`).join("\n")}\nend_header\n`;
  const body = new Float32Array(pts.length * props.length);
  pts.forEach(({ p, dead }, i) => {
    const row = new Array(props.length).fill(0);
    row[0] = p[0]; row[1] = p[1]; row[2] = p[2];
    const b = shBands(dead);
    for (let c = 0; c < 3; c++) {
      for (let j = 0; j < K; j++) row[6 + c * K + j] = j < 3 ? b[j][c] : (j + c) % 2 ? 0.9 : -0.9;
    }
    const o = 6 + 3 * K;
    row[o] = dead ? -30 : 4; // logit opacity
    row[o + 1] = row[o + 2] = row[o + 3] = Math.log(SH_SIGMA);
    row[o + 4] = 1; // rot_0 = w
    body.set(row, i * props.length);
  });
  return Buffer.concat([Buffer.from(header, "latin1"), Buffer.from(body.buffer)]);
}

/** Re-emits `ply` with a header comment so the vertex block starts at offset ≡ 1 (mod 4). */
function unalignPly(ply) {
  const head = ply.subarray(0, 4096).toString("latin1");
  const end = head.indexOf("end_header") + "end_header".length + 1;
  const fmt = head.indexOf("\n") + 1;
  let pad = "xxxx";
  while ((end + "comment \n".length + pad.length) % 4 !== 1) pad += "x";
  const header = Buffer.from(`${head.slice(0, fmt)}comment ${pad}\n${head.slice(fmt, end)}`, "latin1");
  return Buffer.concat([header, ply.subarray(end)]);
}

/** Repeats the demo PLY `times` times (tiny jitter) to cross the 60k worker-sort threshold. */
function tilePly(ply, times) {
  const head = ply.subarray(0, 4096).toString("latin1");
  const end = head.indexOf("end_header") + "end_header".length + 1;
  const n = Number(/element vertex (\d+)/.exec(head)[1]);
  const body = ply.subarray(end);
  const stride = body.length / n;
  const count = n * times;
  const out = Buffer.alloc(body.length * times);
  for (let t = 0; t < times; t++) {
    body.copy(out, t * body.length);
    for (let i = 0; i < n; i++) {
      const o = t * body.length + i * stride;
      out.writeFloatLE(out.readFloatLE(o) + (t % 4) * 0.002, o);
    }
  }
  const header = Buffer.from(head.slice(0, end).replace(/element vertex \d+/, `element vertex ${count}`), "latin1");
  return { ply: Buffer.concat([header, out]), count };
}

// ---------------- 1. single-file embed.html + bridge ----------------
{
  const html = readFileSync(join(root, "dist-embed/embed.html"), "utf8");
  check("embed.html is self-contained", !/<script[^>]+src=|<link[^>]+href=["'](?!data:)/i.test(html), `${(html.length / 1024).toFixed(0)} KiB`);
  const p = await openPage(`${origin}/embed/embed.html`, "window.__out=[];window.ReactNativeWebView={postMessage:(m)=>window.__out.push(JSON.parse(m))};window.__workers=0;const __W=window.Worker;window.Worker=class extends __W{constructor(...a){super(...a);window.__workers++;}};");
  const ready = await p.waitFor("window.__out.find(m=>m.type==='READY')");
  check("READY emitted", ready.protocol === "keepspace-bridge/v1" && ready.payload.embed === true, JSON.stringify(ready.payload));
  const sendHost = (type, payload) => p.evaluate(`document.dispatchEvent(new MessageEvent("message",{data:${JSON.stringify(JSON.stringify({ protocol: "keepspace-bridge/v1", type, payload, timestamp: Date.now() }))}}))`);
  await p.evaluate(`window.__load = ${JSON.stringify({ spaceId: manifest.id, splatUrl: "offline://demo/scene.ply", splatFormat: "ply", initialCamera: manifest.initial_camera, pins: manifest.pins })}; window.__load.splatBase64 = ${JSON.stringify(plyB64)}; 0`);
  await p.evaluate(`window.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({protocol:"keepspace-bridge/v1",type:"LOAD_SPACE",payload:window.__load,timestamp:Date.now()})}))`);
  await new Promise((r) => setTimeout(r, 2500));
  const loadErr = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
  check("LOAD_SPACE via splatBase64 without errors", !loadErr, loadErr ? JSON.stringify(loadErr.payload) : "");
  const shot = await p.screenshot("embed-orbit.png");
  const lit = await p.litRatio(shot, [0, 0, 1440, 900]);
  check("splats render visibly", lit > 0.15, `${(lit * 100).toFixed(1)}% of pixels lit`);
  const pinsVisible = await p.evaluate("[...document.querySelectorAll('.ks-pin')].filter(e=>+e.style.opacity>0).length");
  check("memory pins projected", pinsVisible === manifest.pins.length, `${pinsVisible}/${manifest.pins.length} visible`);

  await sendHost("SET_MODE", { mode: "pin" });
  await p.click(720, 520);
  const placed = await p.waitFor("window.__out.find(m=>m.type==='PIN_PLACED')", 5000).catch(() => null);
  check("PIN_PLACED on surface tap", !!placed, placed ? `position ${JSON.stringify(placed.payload.position)} screen ${JSON.stringify(placed.payload.screenPoint)}` : "no event");
  await p.screenshot("embed-pin.png");

  // Look away from the room into empty space, then tap → ERR_NO_SURFACE_HIT.
  // (Target stays within 3.5 × radius of the scene center, so the pose counts as usable.)
  await new Promise((r) => setTimeout(r, 400));
  await sendHost("LOAD_SPACE", { spaceId: manifest.id, splatUrl: "offline://demo/scene.ply", initialCamera: { position: [0, 1, 6], target: [0, 1, 7], up: [0, 1, 0], fov: 50 }, pins: manifest.pins });
  await sendHost("SET_MODE", { mode: "pin", resetCamera: true });
  await new Promise((r) => setTimeout(r, 1400));
  await p.click(720, 450);
  const miss = await p.waitFor("window.__out.find(m=>m.type==='ERROR'&&m.payload.code==='ERR_NO_SURFACE_HIT')", 5000).catch(() => null);
  check("ERR_NO_SURFACE_HIT on empty tap", !!miss, miss ? miss.payload.message : "no event");

  await sendHost("CAMERA_SAVE_DEFAULT", { requestId: "req-1" });
  const cam = await p.waitFor("window.__out.find(m=>m.type==='CAMERA_SAVE_DEFAULT')", 3000).catch(() => null);
  check("CAMERA_SAVE_DEFAULT round trip", cam?.payload.requestId === "req-1" && cam.payload.camera.position.length === 3, cam ? JSON.stringify(cam.payload.camera.position) : "");

  await p.evaluate(`window.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({protocol:"keepspace-bridge/v1",type:"SET_MODE",payload:{mode:"fly"}})}))`);
  const invalid = await p.waitFor("window.__out.find(m=>m.payload&&m.payload.code==='ERR_INVALID_MESSAGE')", 3000).catch(() => null);
  check("ERR_INVALID_MESSAGE on bad payload", !!invalid);

  // ---- chunked binary receiver + SPZ v3 (antialiased flag) + unusable-camera fallback ----
  const spz = encodeSpzV3(plyBytes, { flags: 1 });
  const spzB64Chunks = [];
  const SLICE = 64 * 1024 + 1; // deliberately not a multiple of 3 → exercises base64 carry
  for (let o = 0; o < spz.length; o += SLICE) spzB64Chunks.push(spz.subarray(o, o + SLICE).toString("base64"));
  // Also split one slice mid-base64-quad to test leftover-char handling.
  const first = spzB64Chunks.shift();
  spzB64Chunks.unshift(first.slice(0, 1001), first.slice(1001));
  await p.evaluate("window.__out.length = 0; 0");
  const started = await p.evaluate(`window.__ksStreamStart(${spz.length})`);
  let received = 0;
  for (const c of spzB64Chunks) received = await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(c)})`);
  check("__ksStreamChunk assembles exact byte count", started === true && received === spz.length, `${received}/${spz.length} bytes in ${spzB64Chunks.length} slices`);
  const streamMsg = {
    protocol: "keepspace-bridge/v1",
    type: "LOAD_SPACE",
    // Absurd target 500 m away → viewer must fall back to an auto-framed pose.
    payload: { spaceId: "stream_spz_v3", splatUrl: "", splatFormat: "spz", initialCamera: { position: [0, 1, 400], target: [0, 1, 500], up: [0, 1, 0], fov: 50 }, pins: [] },
    timestamp: Date.now(),
  };
  const finished = await p.evaluate(`window.__ksStreamFinish(${JSON.stringify(JSON.stringify(streamMsg))})`);
  await new Promise((r) => setTimeout(r, 2500));
  const streamErr = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
  check("__ksStreamFinish loads SPZ v3 without errors", finished === true && !streamErr, streamErr ? JSON.stringify(streamErr.payload) : `${(spz.length / 1024).toFixed(0)} KiB gzip`);
  const spzShot = await p.screenshot("embed-stream-spz.png");
  const spzLit = await p.litRatio(spzShot, [0, 0, 1440, 900]);
  check("SPZ v3 renders + unusable initialCamera falls back to auto-framing", spzLit > 0.15, `${(spzLit * 100).toFixed(1)}% of pixels lit`);
  await sendHost("CAMERA_SAVE_DEFAULT", { requestId: "req-2" });
  const cam2 = await p.waitFor("window.__out.find(m=>m.type==='CAMERA_SAVE_DEFAULT'&&m.payload.requestId==='req-2')", 3000).catch(() => null);
  const camTarget = cam2?.payload.camera.target ?? [0, 0, 500];
  check("fallback pose targets the scene, not the bad initialCamera", Math.hypot(...camTarget) < 10, JSON.stringify(camTarget));
  const badFinish = await p.evaluate(`(window.__ksStreamStart(8), window.__ksStreamChunk("AAAA"), window.__ksStreamFinish("{not json"))`);
  const badErr = await p.waitFor("window.__out.find(m=>m.type==='ERROR'&&m.payload.code==='ERR_INVALID_MESSAGE'&&m.payload.message.includes('__ksStreamFinish'))", 3000).catch(() => null);
  check("__ksStreamFinish rejects malformed message with ERR_INVALID_MESSAGE", badFinish === false && !!badErr, badErr?.payload.message ?? "");

  // ---- >60k splats: worker sorter with ping-pong Transferable buffers ----
  const big = tilePly(plyBytes, 12);
  const bigB64 = big.ply.toString("base64");
  await p.evaluate("window.__out.length = 0; 0");
  await p.evaluate(`window.__ksStreamStart(${big.ply.length})`);
  for (let o = 0; o < bigB64.length; o += 1 << 20) await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(bigB64.slice(o, o + (1 << 20)))})`);
  const bigCam = { position: [2.25, 1.85, 2.75], target: [-0.15, 0.72, -0.35], up: [0, 1, 0], fov: 50 };
  await p.evaluate(`window.__ksStreamFinish(${JSON.stringify({ spaceId: "big_worker", splatUrl: "", initialCamera: bigCam, pins: [] })})`);
  await new Promise((r) => setTimeout(r, 3500));
  const bigShot1 = await p.screenshot("embed-worker-a.png");
  // Orbit to the opposite side (forces a re-sort through the worker) and check again.
  await sendHost("LOAD_SPACE", { spaceId: "big_worker", splatUrl: "stream://big_worker", initialCamera: { ...bigCam, position: [-2.4, 1.85, -3.2] }, pins: [] });
  await sendHost("SET_MODE", { mode: "orbit", resetCamera: true });
  await new Promise((r) => setTimeout(r, 2500));
  const bigShot2 = await p.screenshot("embed-worker-b.png");
  const [litA, litB] = [await p.litRatio(bigShot1, [0, 0, 1440, 900]), await p.litRatio(bigShot2, [0, 0, 1440, 900])];
  const workers = await p.evaluate("window.__workers");
  const bigErr = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
  check(`${big.count.toLocaleString("en")} splats sort in worker (ping-pong) and re-sort after orbit`, workers >= 1 && litA > 0.15 && litB > 0.15 && !bigErr,
    `workers ${workers}, lit ${(litA * 100).toFixed(1)}% → ${(litB * 100).toFixed(1)}%${bigErr ? ` ERROR ${JSON.stringify(bigErr.payload)}` : ""}`);

  // ---- unaligned vertex block → 64 KB aligned scratch reader ----
  const odd = unalignPly(plyBytes);
  const oddHeader = odd.indexOf("end_header") + "end_header".length + 1;
  await p.evaluate("window.__out.length = 0; 0");
  await p.evaluate(`window.__ksStreamStart(${odd.length})`);
  await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(odd.toString("base64"))})`);
  await p.evaluate(`window.__ksStreamFinish(${JSON.stringify({ spaceId: "unaligned_ply", splatUrl: "", splatFormat: "ply", initialCamera: manifest.initial_camera, pins: [] })})`);
  await new Promise((r) => setTimeout(r, 2500));
  const oddErr = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
  const oddLit = await p.litRatio(await p.screenshot("embed-unaligned-ply.png"), [0, 0, 1440, 900]);
  check("unaligned PLY (header % 4 = 1) decodes via aligned scratch chunks", oddHeader % 4 === 1 && !oddErr && oddLit > 0.15,
    `header ${oddHeader} B, lit ${(oddLit * 100).toFixed(1)}%${oddErr ? ` ERROR ${JSON.stringify(oddErr.payload)}` : ""}`);

  // ---- SH degree 1: view-dependent color (+Z red vs −Z blue), SH0 control, PLY f_rest ----
  const SH_RECT = [620, 350, 200, 200]; // screen center ≈ view axis, so dir ≈ ∓Z there
  const viewSh = async (bytes, spaceId, format, z) => {
    await p.evaluate("window.__out.length = 0; 0");
    await p.evaluate(`window.__ksStreamStart(${bytes.length})`);
    const b64 = bytes.toString("base64");
    for (let o = 0; o < b64.length; o += 1 << 20) await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(b64.slice(o, o + (1 << 20)))})`);
    const cam = { position: [0, 0, z], target: [0, 0, 0], up: [0, 1, 0], fov: 50 };
    await p.evaluate(`window.__ksStreamFinish(${JSON.stringify({ spaceId, splatUrl: "", splatFormat: format, initialCamera: cam, pins: [] })})`);
    await new Promise((r) => setTimeout(r, 2000));
    const err = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
    const rgb = await p.meanRgb(await p.screenshot(`embed-${spaceId}.png`), SH_RECT);
    return { rgb, err: err ? JSON.stringify(err.payload) : null };
  };
  const fmtRgb = (v) => `rgb(${v.rgb.join(",")})${v.err ? ` ERROR ${v.err}` : ""}`;
  const redFront = (v) => !v.err && v.rgb[0] > 170 && v.rgb[0] - v.rgb[2] > 120 && v.rgb[0] - v.rgb[1] > 60;
  const blueBack = (v) => !v.err && v.rgb[2] > 170 && v.rgb[2] - v.rgb[0] > 120 && v.rgb[2] > v.rgb[1];

  const sh1Spz = encodeShSpz(1);
  const spzFront = await viewSh(sh1Spz, "sh1_spz_front", "spz", 3);
  const spzBack = await viewSh(sh1Spz, "sh1_spz_back", "spz", -3);
  check("SH degree 1 (SPZ v3): +Z view red, −Z view blue (view-dependent color)",
    redFront(spzFront) && blueBack(spzBack) && spzFront.rgb[0] - spzBack.rgb[0] > 120 && spzBack.rgb[2] - spzFront.rgb[2] > 120,
    `+Z ${fmtRgb(spzFront)} → −Z ${fmtRgb(spzBack)}`);

  const sh3Spz = encodeShSpz(3);
  const spz3Front = await viewSh(sh3Spz, "sh3_spz_front", "spz", 3);
  const spz3Back = await viewSh(sh3Spz, "sh3_spz_back", "spz", -3);
  check("SPZ shDegree 3: degree-1 bands extracted from the 45-byte stride",
    redFront(spz3Front) && blueBack(spz3Back), `+Z ${fmtRgb(spz3Front)} → −Z ${fmtRgb(spz3Back)}`);

  const sh1Ply = encodeShPly();
  const plyFront = await viewSh(sh1Ply, "sh_ply_front", "ply", 3);
  const plyBack = await viewSh(sh1Ply, "sh_ply_back", "ply", -3);
  check("PLY f_rest (K = 15, channel-major) → SH1 view-dependent color",
    redFront(plyFront) && blueBack(plyBack), `+Z ${fmtRgb(plyFront)} → −Z ${fmtRgb(plyBack)}`);

  const sh0Spz = encodeShSpz(0);
  const sh0Front = await viewSh(sh0Spz, "sh0_spz_front", "spz", 3);
  const sh0Back = await viewSh(sh0Spz, "sh0_spz_back", "spz", -3);
  const sh0Delta = Math.max(...sh0Front.rgb.map((v, i) => Math.abs(v - sh0Back.rgb[i])));
  const gray = (v) => Math.max(...v.rgb) - Math.min(...v.rgb) < 12 && v.rgb[0] > 90;
  check("SH degree 0 control: identical gray from both sides (no SH path)",
    !sh0Front.err && !sh0Back.err && sh0Delta <= 6 && gray(sh0Front) && gray(sh0Back), `+Z ${fmtRgb(sh0Front)} vs −Z ${fmtRgb(sh0Back)}`);

  // favicon.ico is requested by desktop Chrome itself (not by the bundle; WebViews never do).
  const external = p.requests.filter((u) => !u.startsWith(`${origin}/embed/embed.html`) && u !== `${origin}/favicon.ico` && !/^(data|blob):/.test(u));
  check("embed makes zero external fetches", external.length === 0, external.join(", ") || `${p.requests.length} request(s), all self`);
  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION") || l.startsWith("error"));
  check("no page exceptions (embed)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

// ---------------- 2. Desktop Console offline → demo ----------------
{
  const rafProbe = "window.__raf=0;const __r=window.requestAnimationFrame.bind(window);window.requestAnimationFrame=(cb)=>{window.__raf++;return __r(cb);};";
  const p = await openPage(`${origin}/?api=http://127.0.0.1:9`, rafProbe, { block: ["http://127.0.0.1:8787/*", "http://localhost:8787/*"] });
  await p.waitFor("document.querySelector('.ks-offline')", 15000);
  check("offline panel shown when Worker unreachable", true);
  await p.screenshot("console-offline.png");
  await p.evaluate("[...document.querySelectorAll('.ks-offline button')].find(b=>b.textContent.includes('演示')).click()");
  await p.waitFor("document.querySelector('.ks-hud-info')", 10000);
  await new Promise((r) => setTimeout(r, 2500));
  const shot = await p.screenshot("console-demo.png");
  const lit = await p.litRatio(shot, [320, 120, 1080, 600]);
  check("console demo scene renders", lit > 0.15, `${(lit * 100).toFixed(1)}% of viewport pixels lit`);
  await p.evaluate("document.querySelectorAll('.ks-tool')[1].click()");
  await new Promise((r) => setTimeout(r, 200));
  await p.click(860, 520);
  const sheet = await p.waitFor("document.querySelector('.ks-sheet .ks-coords')?.textContent", 5000).catch(() => null);
  check("console Pin Creator opens with coordinates", !!sheet, sheet ?? "");
  await p.screenshot("console-pin-creator.png");

  // ---- layering: pins can never paint over HUD / sheets ----
  const stacking = await p.evaluate(`(() => { const st = getComputedStyle(document.querySelector(".ks-stage")); const pinZ = Math.max(0, ...[...document.querySelectorAll(".ks-pin")].map(e => +e.style.zIndex || 0)); return { iso: st.isolation, z: st.zIndex, pinZ }; })()`);
  check("stage is an isolated stacking context (pin z-index contained)", stacking.iso === "isolate" && stacking.z === "1", JSON.stringify(stacking));
  const toastHost = await p.evaluate("!!document.querySelector('.ks-workspace .ks-toasts') && !document.querySelector('.ks-console > .ks-toasts')");
  check("toasts render inside the fullscreen-able workspace root", toastHost);

  // ---- Esc closes the (clean) creator sheet, then the loop must go idle ----
  await p.key("Escape");
  await p.waitFor("!document.querySelector('.ks-sheet')", 3000).catch(() => null);
  const sheetClosed = await p.evaluate("!document.querySelector('.ks-sheet')");
  await p.evaluate("document.activeElement && document.activeElement.blur(); 0");
  await p.key("1");
  await new Promise((r) => setTimeout(r, 1500));
  const raf0 = await p.evaluate("window.__raf");
  await new Promise((r) => setTimeout(r, 1000));
  const rafIdle = (await p.evaluate("window.__raf")) - raf0;
  check("Esc closes an untouched Pin Creator", sheetClosed);
  check("render loop sleeps when the camera is settled", rafIdle <= 3, `${rafIdle} rAF callbacks scheduled in 1 s idle`);
  await p.click(900, 450); // pointerdown wakes it again
  await new Promise((r) => setTimeout(r, 300));
  const rafWake = (await p.evaluate("window.__raf")) - raf0 - rafIdle;
  check("render loop wakes on input", rafWake >= 1, `${rafWake} frame(s) after a click`);

  // ---- shortcuts + reconstruct drawer grid ----
  await p.key("5");
  const drawer = await p.waitFor(`(() => { const d = document.querySelector(".ks-drawer"); if (!d) return null; const f = [...d.querySelectorAll(".ks-drawer__grid > *")].map(e => e.getBoundingClientRect()); const sub = d.querySelector(".ks-drawer__submit"); return { n: f.length, rows: new Set(f.map(r => Math.round(r.top))).size, col: getComputedStyle(sub).gridColumnStart + "/" + getComputedStyle(sub).gridColumnEnd, h: Math.round(d.getBoundingClientRect().height) }; })()`, 3000).catch(() => null);
  check("shortcut 5 opens the drawer; 6 fields fill a 3 × 2 grid", !!drawer && drawer.n === 6 && drawer.rows === 2 && drawer.col === "3/4", JSON.stringify(drawer));
  await p.screenshot("console-drawer.png");
  await p.key("Escape");
  const drawerClosed = await p.waitFor("!document.querySelector('.ks-drawer')", 2000).catch(() => false);
  check("Esc closes the drawer", !!drawerClosed);
  const audioBefore = await p.evaluate("!!document.querySelector('.ks-hud-btn.is-active')");
  await p.key("m");
  const mResult = await p.waitFor(`document.querySelector(".ks-workspace .ks-toast")?.textContent.includes("环境音") || (!!document.querySelector(".ks-hud-btn.is-active") !== ${audioBefore})`, 3000).catch(() => false);
  check("shortcut M toggles ambient audio (or explains there is none)", !!mResult);
  const readOnly = await p.evaluate("[...document.querySelectorAll('.ks-hud-mini')].map(b => b.disabled)");
  check("space edit / delete disabled in demo mode", readOnly.length === 2 && readOnly.every(Boolean), JSON.stringify(readOnly));

  // ---- narrow desktop / split screen ----
  await p.setViewport(900, 700);
  await new Promise((r) => setTimeout(r, 900));
  const narrow = await p.evaluate(`(() => { const ws = document.querySelector(".ks-workspace").getBoundingClientRect(); const tb = document.querySelector(".ks-toolbar").getBoundingClientRect(); const st = document.querySelector(".ks-stats"); return { collapsed: !!document.querySelector(".ks-sidebar.is-collapsed"), hscroll: document.documentElement.scrollWidth > innerWidth, toolbarInside: tb.left >= ws.left && tb.right <= ws.right, toolbarScrolls: document.querySelector(".ks-toolbar").scrollWidth > document.querySelector(".ks-toolbar").clientWidth + 1, statsHidden: !st || getComputedStyle(st).display === "none" }; })()`);
  await p.screenshot("console-900.png");
  check("900 px: sidebar auto-collapses, no horizontal clip, capsule fits, stats hidden",
    narrow.collapsed && !narrow.hscroll && narrow.toolbarInside && !narrow.toolbarScrolls && narrow.statsHidden, JSON.stringify(narrow));
  const lit900 = await p.litRatio(await p.screenshot("console-900.png"), [80, 80, 780, 520]);
  check("900 px: viewer still renders after debounced resize", lit900 > 0.15, `${(lit900 * 100).toFixed(1)}% lit`);
  await p.setViewport(760, 700);
  await new Promise((r) => setTimeout(r, 500));
  const tiny = await p.evaluate("({ sw: document.documentElement.scrollWidth, iw: innerWidth })");
  check("< 768 px: console keeps a 768 px layout and scrolls horizontally", tiny.sw >= 768 && tiny.iw === 760, JSON.stringify(tiny));
  await p.setViewport(1440, 900);

  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
  check("no page exceptions (console)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

// ---------------- 3. Optional: live Worker integration (KS_WORKER_URL=http://127.0.0.1:8787) ----------------
const workerUrl = process.env.KS_WORKER_URL;
if (workerUrl) {
  const api = async (path, init = {}) => {
    const info = await (await fetch(`${workerUrl}/api/pairing/info`)).json();
    const res = await fetch(`${workerUrl}${path}`, { ...init, headers: { "X-KeepSpace-Token": info.token, ...(init.headers ?? {}) } });
    return res.json();
  };
  const p = await openPage(`${workerUrl}/`);
  await p.waitFor("document.querySelector('.ks-telemetry__gpu')", 15000);
  const mock = await p.evaluate("!!document.querySelector('.ks-pill--mock')");
  check("console online via same-origin discovery + localhost token bootstrap", true, mock ? "[MOCK MODE] pill shown" : "no mock pill");
  await p.waitFor("document.querySelector('.ks-hud-info') && document.querySelector('.ks-stats')", 20000);
  const before = (await api("/api/spaces")).spaces;
  const first = before[0];
  check("space list + first space loaded from Worker", before.length > 0, `${before.length} space(s), selected ${first.id}`);
  await new Promise((r) => setTimeout(r, 1200));
  await p.screenshot("worker-console.png");

  // Pin creation through the UI → PATCH /api/spaces/{id}/pins
  await p.evaluate("document.querySelectorAll('.ks-tool')[1].click()");
  await new Promise((r) => setTimeout(r, 200));
  await p.click(860, 520);
  await p.waitFor("document.querySelector('.ks-sheet input')", 5000);
  await p.evaluate(`(() => { const i = document.querySelector('.ks-sheet input'); i.value = 'E2E 测试锚点'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await p.evaluate("[...document.querySelectorAll('.ks-sheet__foot button')].find(b=>b.textContent.includes('保存')).click()");
  await p.waitFor("document.querySelector('.ks-pincard__title')", 8000);
  const detail = await api(`/api/spaces/${encodeURIComponent(first.id)}`);
  const saved = detail.pins.find((x) => x.title === "E2E 测试锚点");
  check("pin persisted to manifest.json via PATCH pins", !!saved, saved ? JSON.stringify(saved.position) : "");
  await p.screenshot("worker-pin-card.png");
  if (saved) {
    await p.evaluate("[...document.querySelectorAll('.ks-sheet__foot button')].find(b=>b.textContent.includes('删除')).click()");
    await p.evaluate("[...document.querySelectorAll('.ks-sheet__foot button')].find(b=>b.textContent.includes('确认删除')).click()");
    await p.waitFor("!document.querySelector('.ks-pincard__title')", 8000);
    const after = await api(`/api/spaces/${encodeURIComponent(first.id)}`);
    check("pin deleted through UI", !after.pins.some((x) => x.id === saved.id));
  }

  // 12 MiB fake capture → 3 × 5 MiB chunks → complete → mock job runs to COMPLETED
  const stamp = `ks-e2e-${Date.now()}`;
  const fake = join(tmpdir(), `${stamp}.mp4`);
  const buf = Buffer.alloc(12 * 1024 * 1024);
  for (let i = 0; i < buf.length; i += 4) buf.writeUInt32LE((i * 2654435761) >>> 0, i);
  writeFileSync(fake, buf);
  await p.setFiles(".ks-dropzone input[type=file]", [fake]);
  await p.waitFor("document.querySelector('.ks-modal .ks-filechip')", 5000);
  await new Promise((r) => setTimeout(r, 4500)); // duration probe times out for random bytes
  await p.evaluate("[...document.querySelectorAll('.ks-modal__foot button')].find(b=>b.textContent.includes('开始上传')).click()");
  const t0 = Date.now();
  const done = await p.waitFor(`[...document.querySelectorAll('.ks-job--completed .ks-job__title')].map(e=>e.textContent).find(t=>t.includes('${stamp}'))`, 90000).catch(() => null);
  const jobs = (await api("/api/jobs?limit=5")).jobs;
  const job = jobs.find((j) => j.title.includes(stamp));
  check("chunked upload → job COMPLETED (UI + API)", !!done && job?.status === "COMPLETED", `${job?.status ?? "no job"} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await p.screenshot("worker-after-upload.png");

  if (job) {
    await p.evaluate(`document.querySelectorAll('.ks-card')[[...document.querySelectorAll('.ks-card__title')].findIndex(e=>e.textContent.includes('${stamp}'))].click()`);
    await p.waitFor(`document.querySelector('.ks-hud-info__title')?.textContent.includes('${stamp}')`, 10000);
    await p.evaluate("document.querySelectorAll('.ks-tool')[4].click()");
    await p.waitFor("document.querySelector('.ks-drawer')", 3000);
    await p.screenshot("worker-reconstruct-drawer.png");
    await p.evaluate("[...document.querySelectorAll('.ks-drawer button')].find(b=>b.textContent.includes('重新训练')).click()");
    await new Promise((r) => setTimeout(r, 1500));
    const recJobs = (await api("/api/jobs?limit=5")).jobs.filter((j) => j.space_id === job.space_id);
    check("reconstruct from drawer enqueues a new job", recJobs.length >= 2, `${recJobs.length} jobs for ${job.space_id}`);
  }
  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
  check("no page exceptions (worker console)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

chrome.kill();
server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots: ${outDir}`);
process.exit(failed.length ? 1 : 0);
