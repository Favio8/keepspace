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
 *    + Round 2: unclamped HDR DC (SPZ + PLY), SH degree 2 / 3 vs the exact Sloan reference from
 *      two directions (SPZ v3 + PLY 24 / 45 f_rest), WebGL context loss → reupload, .splat sRGB
 *      domain, screen-space bounding-box edge cull, close-range capture camera honoured.
 *    + SH degree 1 view-dependent color: synthetic SPZ v3 (shDegree 1 and 3) and PLY f_rest
 *      scenes render red from +Z and blue from −Z; an SH0 control looks identical from both.
 * 2. dist/ Desktop Console with no Worker: offline panel → "预览演示空间" → demo renders,
 *    stage stacking isolation, toasts inside the workspace, idle render loop sleeps,
 *    shortcuts (5 / M / Esc), drawer grid without gaps, narrow 900 px / 760 px layouts.
 * Round 3: RGBA16F accumulation (1.44 wall behind a black veil keeps its 1.44× ratio; a page without
 *    EXT_color_buffer_(half_)float falls back to 8-bit with exact colors), opening micro-dolly
 *    (lands exactly, pointer cancels, reduced motion skips), `__ksSetSway` sway (bounded figure-8,
 *    drag / pin mode stop it), console O / P / 画面调节 + 1440–820 px layouts, JobQueue STEP / PSNR
 *    telemetry and the ERR_SFM_LOW_REGISTRATION recovery hint.
 * Screenshots land in .verify/ (or a fresh repository tmp/ folder with
 * KS_VERIFY_TMP=1). Set CHROME_PATH to override the browser.
 * 无第三方依赖的无头浏览器端到端校验。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const phoneOnly = process.argv.includes("--phone-only");
if (phoneOnly && (process.argv.includes("--with-worker") || process.argv.includes("--worker-only"))) {
  throw new Error("--phone-only must run without a Worker");
}
if (process.env.KS_WORKER_URL) throw new Error("Live gallery testing is disabled. Use --with-worker for a disposable Mock node.");
const scratch = resolve(root, "../../tmp");
mkdirSync(scratch, { recursive:true });
const outDir = process.env.KS_VERIFY_TMP === "1"
  ? mkdtempSync(join(scratch, "viewer-screenshots-"))
  : join(root, ".verify");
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

/**
 * Minimal fake Worker under /fakeworker: a node whose /api/health advertises the "gsplat" cloud
 * engine (engines_available) and one space with a real PSNR, for the console labeling checks.
 */
const FAKE_SPACE_ID = "sp_gsplat_01";
const fakeReconstruction = { engine: "gsplat", preset: "high", frames_used: 130, splat_count: 9750, psnr: 29.43, duration_sec: 412, created_at: "2026-12-22T23:00:00+08:00" };
/** Round 3: one TRAINING job with STEP / psnr log lines, one FAILED (low registration), one COMPLETED with EVAL_PSNR. */
const fakeJob = (over) => ({ space_id: "sp_job", title: "客厅环拍", engine: "gsplat", preset: "high", stage_label: "", progress: 0, stage_progress: 0, eta_sec: null,
  error_code: null, error_message: null, log_tail: [], created_at: "2026-12-23T01:00:00+08:00", updated_at: "2026-12-23T01:05:00+08:00", ...over });
const FAKE_JOBS = [
  fakeJob({ job_id: "job_train", space_id: "sp_train", title: "客厅环拍 · 训练中", status: "TRAINING", stage_label: "3D 高斯训练", progress: 63.1, stage_progress: 42, eta_sec: 240,
    log_tail: ["[sfm] registered 128/130 images", "STEP 4100/10000 splats=1201337 loss=0.014200 psnr=31.620", "STEP 4200/10000 splats=1210001 loss=0.013900 psnr=31.842"] }),
  fakeJob({ job_id: "job_fail", space_id: "sp_fail", title: "走廊 · 失败", status: "FAILED", stage_label: "相机位姿解算", progress: 22,
    error_code: "ERR_SFM_LOW_REGISTRATION", error_message: "COLMAP registered 21/80 images (26%)", log_tail: ["[sfm] mapper finished", "ERROR [ERR_SFM_LOW_REGISTRATION]: 21/80 registered"] }),
  fakeJob({ job_id: "job_done", space_id: "sp_done", title: "书桌 · 完成", status: "COMPLETED", progress: 100,
    log_tail: ["STEP 7000/7000 splats=880000 loss=0.010000 psnr=33.100", "EVAL_PSNR=27.512000"] }),
];

const fakeRemoteState = {
  tailscale_ip: "100.88.12.34",
  tailscale_url: "http://100.88.12.34:8787",
  tunnel_state: "stopped",
  tunnel_mode: "quick",
  tunnel_url: null,
  custom_url: null,
  cloudflared_available: true,
  keep_awake: true,
  vault_auth_enforced: true,
  last_error: null,
};

function fakeWorker(rel, req, res, { jobs = [], phone = false } = {}) {
  const json = (body) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  if (phone) {
    const id = "phone_take", splat = `/vault/${id}/scene.splat`;
    const summary = { id, title: "离线手机空间", captured_at: "2026-12-22T23:00:00+08:00", location: null,
      cover_url: null, splat_url: splat, ambient_audio_url: null, pin_count: 0, has_raw_video: false,
      reconstruction: { ...fakeReconstruction, engine: "device" } };
    if (rel === "/api/spaces") return json({ total: 1, spaces: [summary] });
    if (rel === `/api/spaces/${id}`) return json({
      ...summary, schema_version: "1.0", initial_camera: VEIL_CAM, pins: [],
      assets: { splat: "scene.splat", ambient_audio: null, cover: null, raw_video: null },
      urls: { splat, ambient_audio: null, cover: null, raw_video: null },
    });
    if (rel === splat) return res.writeHead(200, { "Content-Type": "application/octet-stream" })
      .end(encodeWallSplat([0, 0, 1], [199, 89, 30, 255]));
  }
  const demoManifest = JSON.parse(readFileSync(join(root, "dist/demo/manifest.json"), "utf8"));
  const splat = `/vault/${FAKE_SPACE_ID}/scene.ply`;
  if (rel === "/api/health") return json({ status: "ok", version: "1.0.0", engine: "brush", mock_mode: false, engines_available: ["brush", "gsplat", "mock"] });
  if (rel === "/api/pairing/info") {
    const endpoints = [
      { kind: "lan", url: "http://192.168.1.42:8787", label: "家庭局域网" },
      ...(fakeRemoteState.tailscale_url ? [{ kind: "tailscale", url: fakeRemoteState.tailscale_url, label: "Tailscale 远程" }] : []),
      ...(fakeRemoteState.tunnel_state === "running" && fakeRemoteState.tunnel_url ? [{ kind: "tunnel", url: fakeRemoteState.tunnel_url, label: "Cloudflare 远程隧道" }] : []),
    ];
    const qrPayload = JSON.stringify({
      type: "keepspace_pair",
      version: 2,
      url: "http://192.168.1.42:8787",
      endpoints: endpoints.map(({ kind, url }) => ({ kind, url })),
      token: "verify-token",
      node_name: "verify-node",
    });
    return json({
      node_name: "verify-node", lan_ip: "192.168.1.42", port: 8787, base_url: "http://192.168.1.42:8787", token: "verify-token",
      qr_payload: qrPayload, endpoints, remote: { ...fakeRemoteState }, engine: "brush", mock_mode: false,
      available_engines: ["mock", "brush"], gpu_info: "Fake GPU", cpu_percent: 3, memory_percent: 40,
      disk_free_bytes: 1e11, disk_total_bytes: 5e11, vault_path: "/vault", version: "1.0.0",
    });
  }
  if (rel === "/api/remote/status") return json({ ...fakeRemoteState });
  if (rel === "/api/remote/tunnel/start" && req.method === "POST") {
    fakeRemoteState.tunnel_state = "running";
    fakeRemoteState.tunnel_url = "https://warm-cedar-42.trycloudflare.com";
    fakeRemoteState.last_error = null;
    return json({ ...fakeRemoteState });
  }
  if (rel === "/api/remote/tunnel/stop" && req.method === "POST") {
    fakeRemoteState.tunnel_state = "stopped";
    fakeRemoteState.tunnel_url = null;
    return json({ ...fakeRemoteState });
  }
  if (rel === "/api/remote/settings" && req.method === "PATCH") {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      try {
        const body = JSON.parse(raw || "{}");
        if (typeof body.keep_awake === "boolean") fakeRemoteState.keep_awake = body.keep_awake;
      } catch { /* ignore */ }
      json({ ...fakeRemoteState });
    });
    return;
  }
  if (rel === "/api/spaces") {
    return json({ total: 1, spaces: [{ id: FAKE_SPACE_ID, title: "gsplat 云端重建", captured_at: "2026-12-22T23:00:00+08:00", location: null, cover_url: null, splat_url: splat, ambient_audio_url: null, pin_count: 0, has_raw_video: true, reconstruction: fakeReconstruction }] });
  }
  if (rel === `/api/spaces/${FAKE_SPACE_ID}`) {
    return json({ schema_version: "1.0", id: FAKE_SPACE_ID, title: "gsplat 云端重建", captured_at: "2026-12-22T23:00:00+08:00", location: null,
      assets: { splat: "scene.ply", ambient_audio: null, cover: null, raw_video: "raw.mp4" }, reconstruction: fakeReconstruction,
      initial_camera: demoManifest.initial_camera, pins: [], has_raw_video: true, urls: { splat, ambient_audio: null, cover: null, raw_video: null } });
  }
  if (rel === "/api/jobs") return json({ jobs });
  if (rel === splat) return res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(readFileSync(join(root, "dist/demo/scene.ply")));
  res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: "ERR_NOT_FOUND", message: rel } }));
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  let rel = decodeURIComponent(url.pathname);
  if (rel.startsWith("/fakeworker/")) return fakeWorker(rel.slice("/fakeworker".length), req, res);
  if (rel.startsWith("/fakephone/")) return fakeWorker(rel.slice("/fakephone".length), req, res, { phone: true });
  if (rel.startsWith("/fakejobs/")) return fakeWorker(rel.slice("/fakejobs".length), req, res, { jobs: FAKE_JOBS });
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
if (!phoneOnly) await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = phoneOnly ? "" : `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(scratch,"viewer-browser-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
  "--disable-background-networking", "--disable-component-update", "--no-default-browser-check",
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
  "--window-size=1440,900", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
process.on("exit",()=>{ if (chrome.exitCode === null) chrome.kill(); });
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
browserWs.addEventListener("close",event=>{
  for (const item of pending.values()) item.reject(new Error("Test browser closed ("+event.code+")"));
  pending.clear();
});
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
    const timeout = setTimeout(()=>{
      pending.delete(id);
      reject(new Error("Browser command timed out: "+method));
    },30000);
    pending.set(id, { resolve: value=>{clearTimeout(timeout);ok(value);},
      reject: err=>{clearTimeout(timeout);reject(err);} });
    browserWs.send(JSON.stringify({ id, method, params, sessionId }));
  });

async function openPage(url, preload, { block = [], offlinePhone = false } = {}) {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const logs = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.consoleAPICalled") logs.push(`${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (msg.method === "Runtime.exceptionThrown") logs.push(`EXCEPTION: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    // Simulate "Worker unreachable" even when a real Worker is running on this machine.
    // Ignore "Invalid InterceptionId" when the page aborts a losing probe before Fetch.failRequest lands.
    if (msg.method === "Fetch.requestPaused") void s("Fetch.failRequest", { requestId: msg.params.requestId, errorReason: "ConnectionRefused" }).catch(() => {});
  });
  if (block.length) await s("Fetch.enable", { patterns: block.map((urlPattern) => ({ urlPattern })) });
  await s("Runtime.enable");
  await s("Page.enable");
  const requests = [];
  listeners.push((msg) => {
    if (msg.sessionId === sessionId && msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
  });
  await s("Network.enable");
  if (offlinePhone) {
    await s("Network.setUserAgentOverride", {
      userAgent: "Mozilla/5.0 (Linux; Android 15; wv) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",
    });
    await s("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await s("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    await s("Emulation.setTouchEmulationEnabled", { enabled: true });
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  } else {
    await s("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
  if (preload) await s("Page.addScriptToEvaluateOnNewDocument", { source: preload });
  await s("Page.navigate", { url });
  const evaluate = async (expression) => {
    const r = await s("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  // Exercise the actual browser confirmation. A different prompt or an
  // unexpected navigation must never receive our synthetic "accept".
  const confirm = async (expression, expected, accept) => {
    let matched = false, answer;
    const handle = (event) => {
      if (event.sessionId !== sessionId || event.method !== "Page.javascriptDialogOpening") return;
      const { type, message, url: source } = event.params;
      matched = !answer && type === "confirm" && source?.split(/[?#]/)[0] === url.split(/[?#]/)[0] && message.includes(expected);
      answer = s("Page.handleJavaScriptDialog", { accept: matched && accept });
    };
    listeners.push(handle);
    try {
      await evaluate(expression);
      await answer;
      if (!matched) throw new Error("Expected confirmation containing " + expected);
    } finally {
      listeners.splice(listeners.indexOf(handle), 1);
    }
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
    await s("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", clickCount: 1 });
    await Promise.all([
      s("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }),
      s("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }),
    ]);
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
  /** Fraction of pixels inside `rect` whose RGB differs by more than 24 between two screenshots. */
  const diffRatio = (pngA, pngB, rect) => evaluate(`(async () => {
    const load = async (b64) => { const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
      const c = document.createElement("canvas"); c.width = img.width; c.height = img.height; const g = c.getContext("2d"); g.drawImage(img, 0, 0);
      const [x, y, w, h] = ${JSON.stringify(rect)}; return g.getImageData(x, y, w, h).data; };
    const a = await load("${pngA}"), b = await load("${pngB}"); let n = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) n++;
    return n / (a.length / 4);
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
  const mouse = (type, x, y, buttons = type === "mouseReleased" ? 0 : 1) =>
    s("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && buttons === 0 ? "none" : "left", buttons, clickCount: 1 });
  const drag = async (x0, y0, x1, y1, steps = 6) => {
    await mouse("mouseMoved", x0, y0, 0);
    await mouse("mousePressed", x0, y0);
    for (let i = 1; i <= steps; i++) await mouse("mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
    await mouse("mouseReleased", x1, y1);
  };
  return { evaluate, confirm, waitFor, click, mouse, drag, cdp: s, screenshot, litRatio, meanRgb, diffRatio, setFiles, setViewport, key, logs, requests, close: () => send("Target.closeTarget", { targetId }) };
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

const manifest = phoneOnly ? null : JSON.parse(readFileSync(join(root, "dist/demo/manifest.json"), "utf8"));
const plyBytes = phoneOnly ? Buffer.alloc(0) : readFileSync(join(root, "dist/demo/scene.ply"));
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

/**
 * SPZ v3 of `shScenePoints()` with `shDegree` (0..3). Degree ≥ 2 bands are zero on live splats
 * (so the ±Z colors stay those of degree 1) and junk on dead ones (catches a misaligned
 * 24 / 45-byte compaction stride).
 */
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
      for (let c = 0; c < 3; c++) out[sh + (i * dim + k) * 3 + c] = k < 3 ? q(b[k][c]) : !dead ? 128 : (k + c) % 2 ? 255 : 0;
    }
  });
  return gzipSync(out);
}

/** Standard 3DGS PLY of `shScenePoints()` with 45 channel-major f_rest (degree 3, K = 15; bands ≥ 2 zero on live splats). */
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
      for (let j = 0; j < K; j++) row[6 + c * K + j] = j < 3 ? b[j][c] : !dead ? 0 : (j + c) % 2 ? 0.9 : -0.9;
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

// ---------------- Round 2 fixtures: analytic SH 0–3, HDR DC, edge cull, .splat ----------------
const SH_C0 = 0.28209479177387814;
const SH_C1 = 0.4886025119029199;
const SH_C2 = [1.0925484305920792, -1.0925484305920792, 0.31539156525252005, -1.0925484305920792, 0.5462742152960396];
const SH_C3 = [-0.5900435899266435, 2.890611442640554, -0.4570457994644658, 0.3731763325901154, -0.4570457994644658, 1.445305721320277, -0.5900435899266435];
const SH_DIM = [0, 3, 8, 15];
const qSh = (v) => Math.max(0, Math.min(255, Math.round(v * 128 + 128)));
const dqSh = (v) => (qSh(v) - 128) / 128;
const dcByte = (fdc) => Math.max(0, Math.min(255, Math.round((fdc * 0.15 + 0.5) * 255)));
const norm3 = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * Reference real-SH evaluation, transcribed from INRIA 3DGS `utils/sh_utils.py::eval_sh` (same
 * terms as Brush `sh.wgsl` / gsplat `eval_sh`): rest[k] = 3DGS f_rest coefficient k (RGB),
 * d = normalize(splat − eye). Returns the SH contribution (without the 0.5 + C0·dc base).
 */
function evalShRef(degree, rest, d) {
  const [x, y, z] = d;
  const basis = [];
  if (degree >= 1) basis.push(-SH_C1 * y, SH_C1 * z, -SH_C1 * x);
  if (degree >= 2) {
    const xx = x * x, yy = y * y, zz = z * z, xy = x * y, yz = y * z, xz = x * z;
    basis.push(SH_C2[0] * xy, SH_C2[1] * yz, SH_C2[2] * (2 * zz - xx - yy), SH_C2[3] * xz, SH_C2[4] * (xx - yy));
    if (degree >= 3) {
      basis.push(
        SH_C3[0] * y * (3 * xx - yy), SH_C3[1] * xy * z, SH_C3[2] * y * (4 * zz - xx - yy),
        SH_C3[3] * z * (2 * zz - 3 * xx - 3 * yy), SH_C3[4] * x * (4 * zz - xx - yy),
        SH_C3[5] * z * (xx - yy), SH_C3[6] * x * (xx - 3 * yy),
      );
    }
  }
  const out = [0, 0, 0];
  basis.forEach((bk, k) => { for (let c = 0; c < 3; c++) out[c] += bk * rest[k][c]; });
  return out;
}

/** Display color the viewer must produce: max(0.5 + C0·dc + SH, 0), saturated by the 8-bit target. */
function expectedRgb(dcBytes, degree, rest, d) {
  const sh = evalShRef(degree, rest.map((k) => k.map(dqSh)), d);
  return [0, 1, 2].map((c) => Math.round(Math.min(1, Math.max(0, 0.5 + SH_C0 * ((dcBytes[c] / 255 - 0.5) / 0.15) + sh[c])) * 255));
}

/**
 * Dense, fully opaque wall of isotropic splats in the plane through the origin perpendicular to
 * `normal` (a camera on that normal sees it head-on, so the screen center has d ≈ −normal).
 * Every 4th splat is dead (α = 0) with different SH, catching a wrong compaction stride.
 */
function wallPoints(normal, { grid = 64, half = 0.9 } = {}) {
  const n = norm3(normal);
  const helper = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm3(cross3(helper, n));
  const v = cross3(n, u);
  const pts = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const s = (gx / (grid - 1) - 0.5) * 2 * half, t = (gy / (grid - 1) - 0.5) * 2 * half;
      pts.push({ p: [0, 1, 2].map((a) => s * u[a] + t * v[a]), dead: (gy * grid + gx) % 4 === 3 });
    }
  }
  return { pts, sigma: (2 * half) / (grid - 1) * 0.9 };
}

/** SPZ v3 wall: live splats use `dc` (3 bytes) + `rest` (SH_DIM[degree] × RGB coefficients). */
function encodeWallSpz({ normal, degree, dc, rest, deadRest }) {
  const { pts, sigma } = wallPoints(normal);
  const n = pts.length;
  const dim = SH_DIM[degree];
  const fb = 12;
  const out = Buffer.alloc(16 + n * (9 + 1 + 3 + 3 + 4 + dim * 3));
  out.writeUInt32LE(0x5053474e, 0); out.writeUInt32LE(3, 4); out.writeUInt32LE(n, 8);
  out.writeUInt8(degree, 12); out.writeUInt8(fb, 13); out.writeUInt8(0, 14);
  const pos = 16, alpha = pos + n * 9, color = alpha + n, scale = color + n * 3, rot = scale + n * 3, sh = rot + n * 4;
  const scaleByte = Math.round((Math.log(sigma) + 10) * 16);
  pts.forEach(({ p, dead }, i) => {
    for (let a = 0; a < 3; a++) {
      const v = Math.round(p[a] * (1 << fb)) & 0xffffff;
      out[pos + (i * 3 + a) * 3] = v & 0xff; out[pos + (i * 3 + a) * 3 + 1] = (v >> 8) & 0xff; out[pos + (i * 3 + a) * 3 + 2] = (v >> 16) & 0xff;
      out[color + i * 3 + a] = dead ? 255 - dc[a] : dc[a];
      out[scale + i * 3 + a] = scaleByte;
    }
    out[alpha + i] = dead ? 0 : 255;
    out.writeUInt32LE((3 << 30) >>> 0, rot + i * 4);
    const r = dead ? deadRest : rest;
    for (let k = 0; k < dim; k++) for (let c = 0; c < 3; c++) out[sh + (i * dim + k) * 3 + c] = qSh(r[k][c]);
  });
  return gzipSync(out);
}

/** 3DGS PLY wall with f_dc (from the same DC bytes) and 3·SH_DIM[degree] channel-major f_rest. */
function encodeWallPly({ normal, degree, dc, rest, deadRest }) {
  const { pts, sigma } = wallPoints(normal);
  const K = SH_DIM[degree];
  const props = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", ...Array.from({ length: 3 * K }, (_, i) => `f_rest_${i}`),
    "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${pts.length}\n${props.map((p) => `property float ${p}`).join("\n")}\nend_header\n`;
  const body = new Float32Array(pts.length * props.length);
  // f_dc whose SPZ DC byte equals `dc` exactly (byte = round((f·0.15 + 0.5)·255)).
  const fdc = dc.map((b) => (b / 255 - 0.5) / 0.15);
  pts.forEach(({ p, dead }, i) => {
    const row = new Array(props.length).fill(0);
    row[0] = p[0]; row[1] = p[1]; row[2] = p[2];
    for (let c = 0; c < 3; c++) row[3 + c] = dead ? -fdc[c] : fdc[c];
    const r = dead ? deadRest : rest;
    for (let c = 0; c < 3; c++) for (let j = 0; j < K; j++) row[6 + c * K + j] = r[j][c];
    const o = 6 + 3 * K;
    row[o] = dead ? -30 : 12;
    row[o + 1] = row[o + 2] = row[o + 3] = Math.log(sigma);
    row[o + 4] = 1;
    body.set(row, i * props.length);
  });
  return Buffer.concat([Buffer.from(header, "latin1"), Buffer.from(body.buffer)]);
}

/** antimatter15 .splat (32 B/splat) wall with a direct RGBA8 display color. */
function encodeWallSplat(normal, rgba) {
  const { pts, sigma } = wallPoints(normal);
  const live = pts.filter((p) => !p.dead);
  const out = Buffer.alloc(live.length * 32);
  live.forEach(({ p }, i) => {
    const o = i * 32;
    out.writeFloatLE(p[0], o); out.writeFloatLE(p[1], o + 4); out.writeFloatLE(p[2], o + 8);
    out.writeFloatLE(sigma, o + 12); out.writeFloatLE(sigma, o + 16); out.writeFloatLE(sigma, o + 20);
    rgba.forEach((v, c) => { out[o + 24 + c] = v; });
    out[o + 28] = 255; out[o + 29] = 128; out[o + 30] = 128; out[o + 31] = 128; // w = 1
  });
  return out;
}

/** Deterministic pseudo-random SH coefficients in [−amp, amp]. */
function seededRest(count, seed, amp) {
  let s = seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  return Array.from({ length: count }, () => [rnd() * amp, rnd() * amp, rnd() * amp]);
}

/**
 * One large opaque white splat at view-space x such that its center projects to NDC x = 1.35 for
 * a camera at (0, 0, 3) looking at the origin (fov 50°, 1440×900): outside the old 1.2·w center
 * cull, but its 3.33σ footprint still covers the right edge of the screen.
 */
function encodeEdgeSplatPly(ndcX, aspect, sigma) {
  const tanHalf = Math.tan((50 * Math.PI) / 360);
  const x = ndcX * 3 * tanHalf * aspect;
  const props = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex 1\n${props.map((p) => `property float ${p}`).join("\n")}\nend_header\n`;
  const fdc = (1 - 0.5) / SH_C0; // base 1.0 = white
  const row = new Float32Array([x, 0, 0, fdc, fdc, fdc, 12, Math.log(sigma), Math.log(sigma), Math.log(sigma), 1, 0, 0, 0]);
  return Buffer.concat([Buffer.from(header, "latin1"), Buffer.from(row.buffer)]);
}

/**
 * Round 3 HDR accumulation fixture: an opaque gray back wall (z = 0) with base color `back`
 * (1.44 = brighter than white, or the 1.00 control) behind a translucent black veil (z = 0.4,
 * per-splat opacity `veilAlpha`). Displayed = back · (1 − A_veil). An 8-bit pipeline clamps the
 * back wall to 1.0 before the veil darkens it; RGBA16F keeps 1.44 until the final composite, so
 * HDR / control ≈ 1.44 while the 8-bit fallback gives ≈ 1.00.
 */
function encodeVeilPly(back, veilAlpha) {
  const grid = 64, half = 0.9;
  const sigma = ((2 * half) / (grid - 1)) * 0.9;
  const props = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
  const layers = [[0, back, 12], [0.4, 0, Math.log(veilAlpha / (1 - veilAlpha))]];
  const n = layers.length * grid * grid;
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${n}\n${props.map((p) => `property float ${p}`).join("\n")}\nend_header\n`;
  const body = new Float32Array(n * props.length);
  let o = 0;
  for (const [z, base, logit] of layers) {
    const fdc = (base - 0.5) / SH_C0;
    for (let gy = 0; gy < grid; gy++) {
      for (let gx = 0; gx < grid; gx++) {
        const x = (gx / (grid - 1) - 0.5) * 2 * half, y = (gy / (grid - 1) - 0.5) * 2 * half;
        body.set([x, y, z, fdc, fdc, fdc, logit, Math.log(sigma), Math.log(sigma), Math.log(sigma), 1, 0, 0, 0], o);
        o += props.length;
      }
    }
  }
  return Buffer.concat([Buffer.from(header, "latin1"), Buffer.from(body.buffer)]);
}

/** Inspect the pose in the same microtask as the load, before the next animation frame. */
async function streamAndInspect(page, bytes, spaceId, format, cam) {
  await page.evaluate("window.__out.length = 0; 0");
  await page.evaluate(`window.__ksStreamStart(${bytes.length})`);
  const b64 = bytes.toString("base64");
  for (let o = 0; o < b64.length; o += 1 << 20) await page.evaluate(`window.__ksStreamChunk(${JSON.stringify(b64.slice(o, o + (1 << 20)))})`);
  const payload = { spaceId, splatUrl: "", splatFormat: format, initialCamera: cam, pins: [] };
  return page.evaluate(`window.__ksStreamFinish(${JSON.stringify(payload)}).then(() => window.KeepSpaceViewer.inspect())`);
}

/** Streams `bytes` into an embed page through __ksStream* and waits `waitMs`; returns an ERROR payload or null. */
async function streamInto(page, bytes, spaceId, format, cam, waitMs = 1600) {
  await streamAndInspect(page, bytes, spaceId, format, cam);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  const err = await page.evaluate("window.__out.find(m=>m.type==='ERROR')");
  return err ? JSON.stringify(err.payload) : null;
}

const vsub = (a, b) => a.map((v, i) => v - b[i]);
const vlen = (v) => Math.hypot(...v);
const angleDeg = (a, b) => (Math.acos(Math.max(-1, Math.min(1, a.reduce((s, v, i) => s + v * b[i], 0) / (vlen(a) * vlen(b))))) * 180) / Math.PI;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const maxDiff3 = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
/** Preload for an embed page on a GPU without half-float render targets. */
const NO_HALF_FLOAT_FBO = `(() => { const block = /^EXT_color_buffer_(half_)?float$/; const P = WebGL2RenderingContext.prototype;
  const ge = P.getExtension; P.getExtension = function (n) { return block.test(n) ? null : ge.call(this, n); };
  const gs = P.getSupportedExtensions; P.getSupportedExtensions = function () { return (gs.call(this) || []).filter((n) => !block.test(n)); }; })();`;
const EMBED_PRELOAD = "window.__out=[];window.ReactNativeWebView={postMessage:(m)=>window.__out.push(JSON.parse(m))};";
const VEIL_CAM = { position: [0, 0, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 50 };
const VEIL_ALPHA = 0.13;
/** Mean of the three channels at screen center for the veil fixture with back-wall base `back`. */
async function veilLevel(page, back, name) {
  const err = await streamInto(page, encodeVeilPly(back, VEIL_ALPHA), name, "ply", VEIL_CAM);
  const rgb = await page.meanRgb(await page.screenshot(`r3-${name}.png`), [704, 434, 32, 32]);
  return { v: (rgb[0] + rgb[1] + rgb[2]) / 3, rgb, err };
}

// Read the exact file copied into the APK in phone-only mode. No HTTP asset,
// Worker, Android SDK or device is needed to exercise this WebView contract.
async function verifyOfflinePhone(artifact) {
  const url = pathToFileURL(artifact).href + "?embed=1";
  const p = await openPage(url, EMBED_PRELOAD, { offlinePhone: true, block: ["http://*", "https://*"] });
  try {
    const ready = await p.waitFor("window.__out.find(m=>m.type==='READY')");
    const metrics = await p.evaluate("({offline:!navigator.onLine,width:innerWidth,height:innerHeight})");
    check("offline portrait file viewer starts without a server",
      ready.payload.webgl2 && metrics.offline && metrics.width === 360 && metrics.height === 780,
      JSON.stringify(metrics));
    const scene = encodeWallSplat([0, 0, 1], [199, 89, 30, 255]);
    const payload = {
      spaceId: "local~desk", requestId: "phone-take", coordinateFrame: "device001",
      splatUrl: "file:///offline/scene.splat", splatFormat: "splat", initialCamera: VEIL_CAM, pins: [],
    };
    await p.evaluate(`window.__ksStreamStart(${scene.length}, "phone-take")`);
    for (let offset = 0; offset < scene.length; offset += 16384) {
      const slice = scene.subarray(offset, offset + 16384).toString("base64");
      await p.evaluate(`window.__ksStreamChunk("${slice}", "phone-take")`);
    }
    await p.evaluate(`window.__ksStreamFinish(${JSON.stringify(payload)})`);
    await p.waitFor("window.__out.some(m=>m.type==='FIRST_FRAME')");
    const lifecycle = await p.evaluate("window.__out.filter(m=>m.payload?.requestId==='phone-take').map(m=>m.type)");
    check("tagged raw phone model receives one matching geometry and frame notification",
      lifecycle.join(",") === "MODEL_LOADED,FIRST_FRAME");
    await sleep(900);
    const shot = await p.screenshot("offline-phone.png");
    const rgb = await p.meanRgb(shot, [344, 764, 32, 32]);
    check("file-based phone scene renders expected RGB", maxDiff3(rgb, [199,89,30]) < 10, JSON.stringify(rgb));
    await p.evaluate(`window.KeepSpaceViewer.receive({ protocol:'keepspace-bridge/v1', type:'SET_MODE', payload:{mode:'pin'} })`);
    await p.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 180, y: 390 }] });
    await p.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    const pin = await p.waitFor("window.__out.find(m=>m.type==='PIN_PLACED')", 5000).catch(() => null);
    check("portrait touch places a pin in the local scene at the rendered surface",
      pin?.payload.spaceId === payload.spaceId && Math.hypot(...pin.payload.position) < 0.05, JSON.stringify(pin?.payload));
    const noErrors = await p.evaluate("!window.__out.some(m=>m.type==='ERROR')");
    check("phone viewer needs no network and emits no exceptions",
      noErrors && !p.logs.some(m => m.startsWith("EXCEPTION")) && !p.requests.some(u => /^https?:/.test(u)));
  } finally {
    await p.close();
  }
}

try {
if (phoneOnly) {
  const artifact = resolve(root, "../../apps/mobile/assets/viewer/embed.html");
  check("mobile asset equals the current single-file build",
    readFileSync(artifact).equals(readFileSync(join(root, "dist-embed/embed.html"))));
  await verifyOfflinePhone(artifact);
} else if (!process.argv.includes("--worker-only")) {
await verifyOfflinePhone(join(root, "dist-embed/embed.html"));
// ---------------- 1. single-file embed.html + bridge ----------------
{
  const html = readFileSync(join(root, "dist-embed/embed.html"), "utf8");
  check("embed.html is self-contained", !/<script[^>]+src=|<link[^>]+href=["'](?!data:)/i.test(html), `${(html.length / 1024).toFixed(0)} KiB`);
  const p = await openPage(`${origin}/embed/embed.html`, "window.__out=[];window.ReactNativeWebView={postMessage:(m)=>window.__out.push(JSON.parse(m))};window.__workers=0;const __W=window.Worker;window.Worker=class extends __W{constructor(...a){super(...a);window.__workers++;}};");
  const ready = await p.waitFor("window.__out.find(m=>m.type==='READY')");
  check("READY emitted", ready.protocol === "keepspace-bridge/v1" && ready.payload.embed === true, JSON.stringify(ready.payload));
  const sendHost = (type, payload) => p.evaluate(`document.dispatchEvent(new MessageEvent("message",{data:${JSON.stringify(JSON.stringify({ protocol: "keepspace-bridge/v1", type, payload, timestamp: Date.now() }))}}))`);
  await p.evaluate(`window.__load = ${JSON.stringify({ requestId:"first-demo", spaceId: manifest.id, splatUrl: "offline://demo/scene.ply", splatFormat: "ply", initialCamera: manifest.initial_camera, pins: manifest.pins })}; window.__load.splatBase64 = ${JSON.stringify(plyB64)}; 0`);
  await p.evaluate(`window.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({protocol:"keepspace-bridge/v1",type:"LOAD_SPACE",payload:window.__load,timestamp:Date.now()})}))`);
  await new Promise((r) => setTimeout(r, 2500));
  const loadErr = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
  check("LOAD_SPACE via splatBase64 without errors", !loadErr, loadErr ? JSON.stringify(loadErr.payload) : "");
  const lifecycle = await p.evaluate("window.__out.filter(m=>m.payload?.requestId==='first-demo').map(m=>m.type)");
  check("MODEL_LOADED precedes FIRST_FRAME on the same request",lifecycle.join(",")==="MODEL_LOADED,FIRST_FRAME");
  await sendHost("LOAD_SPACE", {
    requestId: "cached-demo", spaceId: manifest.id, splatUrl: "offline://demo/scene.ply",
    initialCamera: manifest.initial_camera, pins: manifest.pins,
  });
  const cached = await p.evaluate("window.__out.filter(m=>m.payload?.requestId==='cached-demo').map(m=>m.type)");
  check("a fresh request for already-visible geometry receives its own completion without reloading", cached.join(",") === "MODEL_LOADED,FIRST_FRAME");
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

  // Select a truly empty part of this camera's viewport. A reset to a backwards
  // camera now deliberately corrects the view, so its centre is no longer empty.
  const corner = await p.litRatio(shot, [1394, 24, 12, 12]);
  await p.click(1400, 30);
  const miss = await p.waitFor("window.__out.find(m=>m.type==='ERROR'&&m.payload.code==='ERR_NO_SURFACE_HIT')", 5000).catch(() => null);
  const placementCount = await p.evaluate("window.__out.filter(m=>m.type==='PIN_PLACED').length");
  check("ERR_NO_SURFACE_HIT on empty tap", corner === 0 && !!miss && placementCount === 1,
    miss ? miss.payload.message : "no event");

  // A finite pose within the distance limits but facing away should auto-frame on reset.
  await sendHost("LOAD_SPACE", { spaceId: manifest.id, splatUrl: "offline://demo/scene.ply", initialCamera: { position: [0, 1, 6], target: [0, 1, 7], up: [0, 1, 0], fov: 50 }, pins: manifest.pins });
  await sendHost("SET_MODE", { mode: "pin", resetCamera: true });
  await new Promise((r) => setTimeout(r, 1400));
  const corrected = await p.evaluate("window.KeepSpaceViewer.inspect().camera");
  const correctedLit = await p.litRatio(await p.screenshot("embed-reset-backwards.png"), [0,0,1440,900]);
  check("reset corrects a backwards saved camera and still renders the room",
    Math.abs(corrected.target[2]) < 1 && corrected.position[2] > corrected.target[2] && correctedLit > 0.15,
    JSON.stringify({ corrected, correctedLit }));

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
  const started = await p.evaluate(`window.__ksStreamStart(${spz.length}, "phone-stream")`);
  let received = 0;
  for (const [i, c] of spzB64Chunks.entries()) {
    received = await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(c)}, "phone-stream")`);
    if (i === 0) {
      await sendHost("LOAD_SPACE", {
        requestId: "phone-stream", spaceId: "stream_spz_v3", splatUrl: "stream://stream_spz_v3", splatFormat: "spz",
        initialCamera: { position: [0, 1, 400], target: [0, 1, 500], up: [0, 1, 0], fov: 50 },
        pins: [{ ...manifest.pins[0], title: "mid-stream edit" }],
      });
      const stale = await p.evaluate('window.__ksStreamAbort("old-stream"); window.__ksStreamChunk("AAAA", "old-stream")');
      check("a stale chunk and abort cannot touch the active phone stream", stale === -1);
    }
  }
  check("__ksStreamChunk assembles exact byte count", started === true && received === spz.length, `${received}/${spz.length} bytes in ${spzB64Chunks.length} slices`);
  const streamMsg = {
    protocol: "keepspace-bridge/v1",
    type: "LOAD_SPACE",
    // Absurd target 500 m away → viewer must fall back to an auto-framed pose.
    payload: { requestId: "phone-stream", spaceId: "stream_spz_v3", splatUrl: "", splatFormat: "spz", initialCamera: { position: [0, 1, 400], target: [0, 1, 500], up: [0, 1, 0], fov: 50 }, pins: [] },
    timestamp: Date.now(),
  };
  const finished = await p.evaluate(`window.__ksStreamFinish(${JSON.stringify(JSON.stringify(streamMsg))})`);
  await new Promise((r) => setTimeout(r, 2500));
  const streamErr = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
  check("__ksStreamFinish loads SPZ v3 without errors", finished === true && !streamErr, streamErr ? JSON.stringify(streamErr.payload) : `${(spz.length / 1024).toFixed(0)} KiB gzip`);
  const streamLifecycle = await p.evaluate("window.__out.filter(m=>m.payload?.requestId==='phone-stream').map(m=>m.type)");
  const updatedPin = await p.evaluate("document.querySelector('.ks-pin__label')?.textContent");
  check("mid-stream pin refresh preserves the bytes and applies latest metadata once",
    streamLifecycle.join(",") === "MODEL_LOADED,FIRST_FRAME" && updatedPin === "mid-stream edit");
  const hostLoads = await p.evaluate("window.__out.filter(m => m.ks_host === 'load')");
  check("embed emits { ks_host: 'load', done: false } and { ks_host: 'load', loaded: 1, total: 1, done: true }",
    hostLoads.some((m) => m.done === false) && hostLoads.some((m) => m.done === true && m.loaded === 1 && m.total === 1),
    JSON.stringify(hostLoads));
  const spzShot = await p.screenshot("embed-stream-spz.png");
  const spzLit = await p.litRatio(spzShot, [0, 0, 1440, 900]);
  check("SPZ v3 renders + unusable initialCamera falls back to auto-framing", spzLit > 0.15, `${(spzLit * 100).toFixed(1)}% of pixels lit`);
  await sendHost("CAMERA_SAVE_DEFAULT", { requestId: "req-2" });
  const cam2 = await p.waitFor("window.__out.find(m=>m.type==='CAMERA_SAVE_DEFAULT'&&m.payload.requestId==='req-2')", 3000).catch(() => null);
  const camTarget = cam2?.payload.camera.target ?? [0, 0, 500];
  check("fallback pose targets the scene, not the bad initialCamera", Math.hypot(...camTarget) < 10, JSON.stringify(camTarget));
  await p.evaluate("window.__out.length = 0; 0");
  const badFinish = await p.evaluate(`(async () => {
    window.__ksStreamStart(8);
    window.__ksStreamChunk("AAAA");
    try { await window.__ksStreamFinish("{not json"); return "resolved"; }
    catch (e) { return String(e && e.message || e); }
  })()`);
  const badErr = await p.waitFor("window.__out.find(m=>m.type==='ERROR'&&m.payload.code==='ERR_INVALID_MESSAGE'&&m.payload.message.includes('__ksStreamFinish'))", 3000).catch(() => null);
  check("__ksStreamFinish rejects malformed message and emits ERR_INVALID_MESSAGE", badFinish !== "resolved" && !!badErr, badFinish);

  // __ksStreamChunk throws on error and __ksStreamFinish rejects on decode failure + split `==` padding works end-to-end
  await p.evaluate("window.__out.length = 0; 0");
  const chunkThrew = await p.evaluate(`(() => { try { window.__ksStreamChunk("AAAA"); return "ok"; } catch (e) { return String(e && e.message || e); } })()`);
  const decodeReject = await p.evaluate(`(async () => {
    const raw = new Uint8Array([1, 2, 3, 4, 5, 6, 7]); // 7 % 3 === 1 → base64 ends with ==
    const b64 = btoa(String.fromCharCode(...raw));
    window.__ksStreamStart(raw.length);
    window.__ksStreamChunk(b64.slice(0, -1)); // split right between ==
    const total = window.__ksStreamChunk(b64.slice(-1));
    try {
      await window.__ksStreamFinish({ spaceId: "bad_decode", splatUrl: "", splatFormat: "ply", initialCamera: { position: [0,0,2], target: [0,0,0], up: [0,1,0], fov: 50 }, pins: [] });
      return { total, rejected: false };
    } catch (e) {
      return { total, rejected: true, msg: String(e && e.message || e) };
    }
  })()`);
  const decodeErr = await p.waitFor("window.__out.find(m=>m.type==='ERROR'&&m.payload.code==='ERR_LOAD_FAILED')", 3000).catch(() => null);
  check("__ksStreamChunk throws before start; split `==` assembles exact bytes and __ksStreamFinish rejects on decode failure",
    chunkThrew !== "ok" && decodeReject.total === 7 && decodeReject.rejected === true && !!decodeErr,
    JSON.stringify({ chunkThrew: chunkThrew.slice(0, 40), ...decodeReject }));

  // ---- >60k splats: worker sorter with ping-pong Transferable buffers ----
  const big = tilePly(plyBytes, 12);
  const bigB64 = big.ply.toString("base64");
  await p.evaluate("window.__out.length = 0; 0");
  // Deterministically exceed the old 250 ms fade timeout without depending on CPU speed.
  await p.evaluate(`(() => {
    const WorkerCtor = window.Worker;
    const proto = WebGL2RenderingContext.prototype;
    const draw = proto.drawElementsInstanced;
    const probe = window.__firstOrder = { delayed: false, waiting: false, rawDraws: 0 };
    proto.drawElementsInstanced = function(...args) {
      if (probe.waiting) probe.rawDraws++;
      return draw.apply(this, args);
    };
    window.Worker = class extends WorkerCtor {
      postMessage(msg, ...options) {
        if (msg?.type === "sort" && !probe.delayed) {
          probe.waiting = probe.delayed = true;
          setTimeout(() => {
            probe.waiting = false;
            super.postMessage(msg, ...options);
          }, 400);
          return;
        }
        super.postMessage(msg, ...options);
      }
    };
    window.__restoreSortProbe = () => { window.Worker = WorkerCtor; proto.drawElementsInstanced = draw; };
  })()`);
  await p.evaluate(`window.__ksStreamStart(${big.ply.length})`);
  for (let o = 0; o < bigB64.length; o += 1 << 20) await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(bigB64.slice(o, o + (1 << 20)))})`);
  const bigCam = { position: [2.25, 1.85, 2.75], target: [-0.15, 0.72, -0.35], up: [0, 1, 0], fov: 50 };
  await p.evaluate(`window.__ksStreamFinish(${JSON.stringify({ spaceId: "big_worker", splatUrl: "", initialCamera: bigCam, pins: [] })})`);
  await new Promise((r) => setTimeout(r, 3500));
  const orderProbe = await p.evaluate("window.__restoreSortProbe(); window.__firstOrder");
  check("a delayed first sort never draws unsorted splats", orderProbe.delayed && !orderProbe.waiting && orderProbe.rawDraws === 0,
    JSON.stringify(orderProbe));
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
  check("SPZ shDegree 3 (45-byte stride, junk-SH dead splats compacted): degree-1 view colors intact",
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

  // ================= Round 2: HDR DC, SH degree 2 / 3 analytic, edge cull, .splat, close camera =================
  const loadStream = async (bytes, spaceId, format, cam, waitMs = 1600) => {
    await p.evaluate("window.__out.length = 0; 0");
    await p.evaluate(`window.__ksStreamStart(${bytes.length})`);
    const b64 = bytes.toString("base64");
    for (let o = 0; o < b64.length; o += 1 << 20) await p.evaluate(`window.__ksStreamChunk(${JSON.stringify(b64.slice(o, o + (1 << 20)))})`);
    await p.evaluate(`window.__ksStreamFinish(${JSON.stringify({ spaceId, splatUrl: "", splatFormat: format, initialCamera: cam, pins: [] })})`);
    await new Promise((r) => setTimeout(r, waitMs));
    const err = await p.evaluate("window.__out.find(m=>m.type==='ERROR')");
    return err ? JSON.stringify(err.payload) : null;
  };
  const CENTER_RECT = [704, 434, 32, 32];
  /** Renders a wall seen head-on from `3·normal` and returns the mean RGB at screen center. */
  const viewWall = async (bytes, spaceId, format, normal) => {
    const n = norm3(normal);
    const up = Math.abs(n[1]) > 0.95 ? [0, 0, 1] : [0, 1, 0];
    const err = await loadStream(bytes, spaceId, format, { position: n.map((v) => v * 3), target: [0, 0, 0], up, fov: 50 });
    const rgb = await p.meanRgb(await p.screenshot(`r2-${spaceId}.png`), CENTER_RECT);
    return { rgb, err };
  };
  const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  const RGB_TOL = 6;

  // ---- P0-2: unclamped HDR DC. R: base 1.30 + SH −0.30 → 1.00 (old clamp-first: 0.70);
  //      G: base −0.29 + SH +0.45 → 0.16 (old: 0.45); B: base 0.50, no SH. ----
  {
    const normal = [0, 0, 1]; // camera on +Z → d = (0, 0, −1): degree-1 term = −C1 · k1
    const dc = [dcByte((1.3 - 0.5) / SH_C0), 20, 128];
    const rest = [[0, 0, 0], [0.3 / SH_C1, -0.921, 0], [0, 0, 0]];
    const deadRest = [[0.9, 0.9, 0.9], [-0.9, 0.9, -0.9], [0.9, -0.9, 0.9]];
    const d = [0, 0, -1];
    const want = expectedRgb(dc, 1, rest, d);
    const restQ = rest.map((k) => k.map(dqSh));
    const sh = evalShRef(1, restQ, d);
    const clampFirst = [0, 1, 2].map((c) => Math.round(Math.min(1, Math.max(0, Math.min(1, Math.max(0, 0.5 + SH_C0 * ((dc[c] / 255 - 0.5) / 0.15))) + sh[c])) * 255));
    for (const [fmt, bytes] of [["spz", encodeWallSpz({ normal, degree: 1, dc, rest, deadRest })], ["ply", encodeWallPly({ normal, degree: 1, dc, rest, deadRest })]]) {
      const got = await viewWall(bytes, `hdr_dc_${fmt}`, fmt, normal);
      check(`HDR DC (${fmt.toUpperCase()}): base 1.30 + SH −0.30 renders 1.00, base −0.29 + SH +0.45 renders 0.16 (no premature clamp)`,
        !got.err && maxDiff(got.rgb, want) <= RGB_TOL && got.rgb[0] >= 245 && got.rgb[0] - clampFirst[0] > 50 && clampFirst[1] - got.rgb[1] > 50,
        `rgb(${got.rgb.join(",")}) vs exact rgb(${want.join(",")}); clamp-first pipeline would give rgb(${clampFirst.join(",")})${got.err ? ` ERROR ${got.err}` : ""}`);
    }
  }

  // ---- P1-5: SH degree 2 & 3 match the Sloan / 3DGS reference from two view directions ----
  {
    const dc = [128, 128, 128];
    const dirs = [[0.55, 0.45, 0.7], [-0.6, -0.35, 0.72]];
    for (const degree of [2, 3]) {
      // Seeded coefficients; degree 2 / 3 bands are weighted up so they dominate the shift.
      const rest = seededRest(SH_DIM[degree], 0x5eed + degree, degree === 3 ? 0.24 : 0.32).map((k, i) => (i < 3 ? k.map((v) => v * 0.4) : k));
      const deadRest = rest.map((k) => k.map((v) => -v * 2));
      for (const fmt of ["spz", "ply"]) {
        const bytesFor = (normal) => (fmt === "spz" ? encodeWallSpz : encodeWallPly)({ normal, degree, dc, rest, deadRest });
        const views = [];
        for (const [vi, normal] of dirs.entries()) {
          const d = norm3(normal).map((v) => -v);
          const want = expectedRgb(dc, degree, rest, d);
          const deg1Only = expectedRgb(dc, 1, rest.slice(0, 3), d);
          const got = await viewWall(bytesFor(normal), `sh${degree}_${fmt}_v${vi}`, fmt, normal);
          views.push({ got, want, deg1Only });
        }
        const ok = views.every((v) => !v.got.err && maxDiff(v.got.rgb, v.want) <= RGB_TOL)
          && views.some((v) => maxDiff(v.want, v.deg1Only) > 25) // higher bands really matter here
          && maxDiff(views[0].got.rgb, views[1].got.rgb) > 25; // view-dependent shift
        check(`SH degree ${degree} (${fmt === "spz" ? "SPZ v3" : `PLY ${3 * SH_DIM[degree]} f_rest`}): view-dependent color matches exact Sloan SH from 2 directions`,
          ok, views.map((v, i) => `d${i} rgb(${v.got.rgb.join(",")}) vs exact rgb(${v.want.join(",")}) [deg-1 only rgb(${v.deg1Only.join(",")})]${v.got.err ? ` ERROR ${v.got.err}` : ""}`).join(" · "));
      }
    }
  }

  // ---- WebGL context loss → restore: SplatMesh.reupload() rebuilds every texture (incl. RGBA32UI SH) ----
  {
    const normal = [0.55, 0.45, 0.7];
    const rest = seededRest(15, 0x5eed + 3, 0.24).map((k, i) => (i < 3 ? k.map((v) => v * 0.4) : k));
    const want = expectedRgb([128, 128, 128], 3, rest, norm3(normal).map((v) => -v));
    const before = await viewWall(encodeWallSpz({ normal, degree: 3, dc: [128, 128, 128], rest, deadRest: rest }), "ctx_loss_sh3", "spz", normal);
    await p.evaluate("window.__out.length = 0; 0");
    const lost = await p.evaluate(`(() => { const gl = document.querySelector("canvas").getContext("webgl2"); const ext = gl && gl.getExtension("WEBGL_lose_context"); if (!ext) return false; window.__loseExt = ext; ext.loseContext(); return true; })()`);
    await new Promise((r) => setTimeout(r, 500));
    const lostEvt = await p.evaluate("!!window.__out.find(m=>m.type==='ERROR'&&m.payload.code==='ERR_WEBGL_CONTEXT_LOST'&&m.payload.recoverable===true)");
    await p.evaluate("window.__loseExt.restoreContext(); 0");
    await new Promise((r) => setTimeout(r, 1500));
    const after = await p.meanRgb(await p.screenshot("r2-context-restored.png"), CENTER_RECT);
    check("WebGL context loss → restore re-uploads splat + RGBA32UI SH textures (same SH3 color)",
      lost && lostEvt && !before.err && maxDiff(after, before.rgb) <= 3 && maxDiff(after, want) <= RGB_TOL,
      `before rgb(${before.rgb.join(",")}) → restored rgb(${after.join(",")}), exact rgb(${want.join(",")}), lost event ${lostEvt}`);
  }

  // ---- srgb color domain: .splat RGBA8 colors render as-is (not decoded as SH DC) ----
  {
    const rgba = [200, 90, 30, 255];
    const got = await viewWall(encodeWallSplat([0, 0, 1], rgba), "srgb_splat", "splat", [0, 0, 1]);
    check(".splat colors stay in the direct sRGB domain", !got.err && maxDiff(got.rgb, rgba.slice(0, 3)) <= RGB_TOL,
      `rgb(${got.rgb.join(",")}) vs rgb(${rgba.slice(0, 3).join(",")})${got.err ? ` ERROR ${got.err}` : ""}`);
  }

  // ---- P1-1: screen-space bounding-box cull keeps a large splat centred at NDC x = 1.35 ----
  {
    const edge = encodeEdgeSplatPly(1.35, 1440 / 900, 0.5);
    const err = await loadStream(edge, "edge_cull", "ply", { position: [0, 0, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 50 });
    const shotEdge = await p.screenshot("r2-edge-cull.png");
    const rightLit = await p.litRatio(shotEdge, [1340, 400, 100, 100]);
    const leftLit = await p.litRatio(shotEdge, [0, 400, 400, 100]);
    check("edge cull: large splat centred at NDC 1.35 (outside the old 1.2·w center cull) still draws its visible part",
      !err && rightLit > 0.9 && leftLit < 0.02, `right-edge ${(rightLit * 100).toFixed(1)}% lit, far-left ${(leftLit * 100).toFixed(1)}% lit${err ? ` ERROR ${err}` : ""}`);
  }

  // ---- close-range capture camera INSIDE the scene bounds is honoured (not auto-framed) ----
  {
    const t = manifest.initial_camera.target;
    const off = norm3(manifest.initial_camera.position.map((v, i) => v - t[i]));
    const close = { position: t.map((v, i) => Math.round((v + off[i] * 1.2) * 1000) / 1000), target: t, up: [0, 1, 0], fov: 60 };
    const err = await loadStream(plyBytes, "close_cam", "ply", close, 2000);
    const lit = await p.litRatio(await p.screenshot("r2-close-camera.png"), [0, 0, 1440, 900]);
    await sendHost("CAMERA_SAVE_DEFAULT", { requestId: "req-close" });
    const saved = await p.waitFor("window.__out.find(m=>m.type==='CAMERA_SAVE_DEFAULT'&&m.payload.requestId==='req-close')", 3000).catch(() => null);
    const pose = saved?.payload.camera;
    const kept = pose && maxDiff(pose.position, close.position) < 1e-3 && Math.abs(pose.fov - 60) < 1e-3;
    check("close-range capture camera (1.2 m from target, fov 60°, inside bounds) is kept and renders", !err && !!kept && lit > 0.3,
      `${pose ? `pose ${JSON.stringify(pose.position)} fov ${pose.fov}` : "no pose"}, ${(lit * 100).toFixed(1)}% lit${err ? ` ERROR ${err}` : ""}`);
  }

  // ================= Round 3: RGBA16F HDR accumulation, opening micro-dolly, volumetric sway =================
  const inspect = () => p.evaluate("window.KeepSpaceViewer.inspect()");
  {
    const hdrOn = (await inspect()).hdr;
    const ctrl = await veilLevel(p, 1.0, "veil_ctrl_hdr");
    const hot = await veilLevel(p, 1.44, "veil_hot_hdr");
    const ratio = hot.v / ctrl.v;
    check("RGBA16F HDR target active; unclamped accumulation: 1.44 wall behind a black veil stays 1.44× the 1.00 control (8-bit would clamp to 1.00×)",
      hdrOn === true && !ctrl.err && !hot.err && ctrl.v > 70 && ctrl.v < 190 && ratio > 1.34 && ratio < 1.54,
      `hdr ${hdrOn}, control rgb(${ctrl.rgb.join(",")}) → hot rgb(${hot.rgb.join(",")}), ratio ${ratio.toFixed(3)} (exact 1.440)${ctrl.err || hot.err ? ` ERROR ${ctrl.err ?? hot.err}` : ""}`);
  }

  // ---- opening micro-dolly: 5% pulled back + 2.5° to the side, glides into the exact initial_camera ----
  const camInit = { ...manifest.initial_camera };
  const initOffset = vsub(camInit.position, camInit.target);
  const initDist = vlen(initOffset);
  const setReducedMotion = async (reduce) => {
    const value = reduce ? "reduce" : "no-preference";
    await p.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
    if (await p.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches") !== reduce) {
      throw new Error("Could not emulate prefers-reduced-motion " + value);
    }
  };
  {
    // A Windows host can request reduced motion by default. Exercise both
    // settings explicitly and leave enough frame time for a real pointer event.
    await setReducedMotion(false);
    await p.setViewport(720, 450);
    const first = await streamAndInspect(p, plyBytes, "intro_a", "ply", camInit);
    const firstOff = vsub(first.camera.position, first.camera.target);
    await p.waitFor("!window.KeepSpaceViewer.inspect().intro", 4000).catch(() => null);
    const landed = await inspect();
    const exact = maxDiff(landed.camera.position, camInit.position) < 2e-3 && maxDiff(landed.camera.target, camInit.target) < 2e-3;
    check("opening micro-dolly starts pulled back / offset and lands exactly on initial_camera",
      first.intro && vlen(firstOff) / initDist > 1.004 && vlen(firstOff) / initDist <= 1.0501 && angleDeg(firstOff, initOffset) > 0.2 && angleDeg(firstOff, initOffset) <= 2.6 && !landed.intro && exact,
      first.intro ? `start ×${(vlen(firstOff) / initDist).toFixed(4)} dist, ${angleDeg(firstOff, initOffset).toFixed(2)}° side → landed ${JSON.stringify(landed.camera.position)} vs ${JSON.stringify(camInit.position)}` : "intro never started");

    // Capture the pose at dispatch. Under load several frames can elapse between
    // a CDP poll and mousePressed, so the remaining travel is not a reliable test.
    await p.mouse("mouseMoved", 360, 225, 0);
    await p.evaluate(`window.addEventListener("pointerdown", () => {
      window.__poseAtPress = window.KeepSpaceViewer.inspect();
    }, { capture: true, once: true }); 0`);
    const running = await streamAndInspect(p, plyBytes, "intro_b", "ply", camInit);
    await p.mouse("mousePressed", 360, 225);
    const afterPress = await inspect();
    const beforePress = await p.evaluate("window.__poseAtPress");
    await sleep(350);
    const held = await inspect();
    await p.mouse("mouseReleased", 360, 225);
    const drift = beforePress ? Math.max(...[afterPress, held].flatMap(({ camera }) => [
      maxDiff(camera.position, beforePress.camera.position),
      maxDiff(camera.target, beforePress.camera.target),
    ])) : Infinity;
    check("pointer down cancels the micro-dolly immediately (camera stays where it was, user in control)",
      running.intro && beforePress?.intro === true && afterPress.intro === false && !held.intro && drift < 1e-5,
      `intro at press=${beforePress?.intro} → after press=${afterPress.intro}, maximum pose drift ${drift.toExponential(2)}`);

    await setReducedMotion(true);
    const reduced = await streamAndInspect(p, plyBytes, "intro_reduced", "ply", camInit);
    await sleep(1500);
    const still = await inspect();
    check("prefers-reduced-motion: no micro-dolly, camera opens exactly on initial_camera",
      !reduced.intro && !still.intro && maxDiff(reduced.camera.position, camInit.position) < 2e-3 &&
      maxDiff(still.camera.position, camInit.position) < 2e-3, `intro seen ${reduced.intro}, pose ${JSON.stringify(still.camera.position)}`);
    await p.cdp("Emulation.setEmulatedMedia", { features: [] });
    await p.setViewport(1440, 900);
  }

  // ---- volumetric sway via window.__ksSetSway (outside keepspace-bridge/v1) ----
  {
    await p.evaluate("window.__rafTicks = 0; (function tickCount() { window.__rafTicks++; requestAnimationFrame(tickCount); })(); 0");
    const on = await p.evaluate("window.__ksSetSway(true)");
    const t0 = Date.now();
    const samples = [];
    for (const wait of [1700, 700, 700, 700]) {
      await sleep(wait);
      samples.push((await inspect()).camera);
    }
    const fps = (await p.evaluate("window.__rafTicks")) / ((Date.now() - t0) / 1000);
    const angles = samples.map((c) => angleDeg(vsub(c.position, c.target), initOffset));
    const dists = samples.map((c) => vlen(vsub(c.position, c.target)) / initDist);
    const moving = samples.slice(1).every((c, i) => maxDiff(c.position, samples[i].position) > 1e-3);
    const targetKept = samples.every((c) => maxDiff(c.target, camInit.target) < 2e-3);
    const bounded = angles.every((a) => a <= Math.hypot(4.5, 1.5) + 0.25) && dists.every((d) => Math.abs(d - 1) < 2e-3);
    check("__ksSetSway(true): camera sways smoothly around the fixed target (figure-8, ≤ ±4.5° / ±1.5°)",
      on === true && (await inspect()).swaying && moving && targetKept && bounded && Math.max(...angles) > 1,
      `returned ${on}; offsets ${angles.map((a) => `${a.toFixed(2)}°`).join(" → ")} at 1.7 / 2.4 / 3.1 / 3.8 s, radius ×${dists.map((d) => d.toFixed(4)).join("/")}, ${fps.toFixed(1)} fps (SwiftShader)`);

    await p.drag(720, 450, 750, 455);
    const stopped = await inspect();
    // OrbitControls damping is per frame: at SwiftShader frame rates (~5-6 fps) the drag inertia
    // takes ~10-12 s to decay below 1e-3. Wait (<= 16 s) for two samples 400 ms apart that agree;
    // hidden sway would never settle.
    let drift = Infinity;
    let prev = (await inspect()).camera;
    for (let waited = 0; waited < 16000 && drift >= 1e-3; waited += 400) {
      await sleep(400);
      const cur = (await inspect()).camera;
      drift = maxDiff(cur.position, prev.position);
      prev = cur;
    }
    check("pointer drag stops sway at once; camera then comes to rest (no hidden oscillation)",
      stopped.swaying === false && drift < 1e-3, `swaying after drag ${stopped.swaying}, final drift ${drift.toExponential(1)} per 400 ms`);

    const swayEvents = await p.evaluate("window.__out.filter(m => m.ks_host === 'sway')");
    check("embed emits { ks_host: 'sway', ok: true, on: true/false } to ReactNativeWebView",
      swayEvents.some((m) => m.ok === true && m.on === true) && swayEvents.some((m) => m.ok === true && m.on === false),
      JSON.stringify(swayEvents));

    const again = await p.evaluate("window.__ksSetSway(true)");
    await sendHost("SET_MODE", { mode: "pin" });
    await sleep(150);
    const inPin = await inspect();
    const refused = await p.evaluate("window.__ksSetSway(true)");
    await sendHost("SET_MODE", { mode: "orbit" });
    const off = await p.evaluate("window.__ksSetSway(true) && window.__ksSetSway(false) === false");
    check("SET_MODE pin switches sway off and refuses it while placing pins; __ksSetSway(false) stops it",
      again === true && inPin.swaying === false && refused === false && off === true, `re-enable ${again}, in pin mode swaying=${inPin.swaying}, enable in pin → ${refused}, toggle off ${off}`);
  }

  // favicon.ico is requested by desktop Chrome itself (not by the bundle; WebViews never do).
  const external = p.requests.filter((u) => !u.startsWith(`${origin}/embed/embed.html`) && u !== `${origin}/favicon.ico` && !/^(data|blob):/.test(u));
  check("embed makes zero external fetches", external.length === 0, external.join(", ") || `${p.requests.length} request(s), all self`);
  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION") || l.startsWith("error"));
  check("no page exceptions (embed)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

// ---------------- 1b. Round 3: GPU without half-float render targets → direct 8-bit fallback ----------------
{
  const p = await openPage(`${origin}/embed/embed.html`, NO_HALF_FLOAT_FBO + EMBED_PRELOAD);
  await p.waitFor("window.__out.find(m=>m.type==='READY')");
  const hdr = await p.evaluate("window.KeepSpaceViewer.inspect().hdr");
  const ctrl = await veilLevel(p, 1.0, "veil_ctrl_ldr");
  const hot = await veilLevel(p, 1.44, "veil_hot_ldr");
  const ratio = hot.v / ctrl.v;
  check("no EXT_color_buffer_(half_)float: falls back to direct 8-bit rendering (clamps as expected, renders fine)",
    hdr === false && !ctrl.err && !hot.err && ctrl.v > 70 && ratio > 0.93 && ratio < 1.08,
    `hdr ${hdr}, control rgb(${ctrl.rgb.join(",")}) → hot rgb(${hot.rgb.join(",")}), ratio ${ratio.toFixed(3)}`);
  const maxDiff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  {
    const rgba = [200, 90, 30, 255];
    const err = await streamInto(p, encodeWallSplat([0, 0, 1], rgba), "srgb_splat_ldr", "splat", VEIL_CAM);
    const rgb = await p.meanRgb(await p.screenshot("r3-srgb_splat_ldr.png"), [704, 434, 32, 32]);
    const normal = [0.55, 0.45, 0.7];
    const rest = seededRest(15, 0x5eed + 3, 0.24).map((k, i) => (i < 3 ? k.map((v) => v * 0.4) : k));
    const want = expectedRgb([128, 128, 128], 3, rest, norm3(normal).map((v) => -v));
    const n = norm3(normal);
    const err3 = await streamInto(p, encodeWallPly({ normal, degree: 3, dc: [128, 128, 128], rest, deadRest: rest.map((k) => k.map((v) => -v * 2)) }), "sh3_ldr", "ply",
      { position: n.map((v) => v * 3), target: [0, 0, 0], up: [0, 1, 0], fov: 50 });
    const rgb3 = await p.meanRgb(await p.screenshot("r3-sh3_ldr.png"), [704, 434, 32, 32]);
    check("8-bit fallback keeps exact colors (.splat sRGB + SH degree 3 vs Sloan reference)",
      !err && !err3 && maxDiff(rgb, rgba.slice(0, 3)) <= 6 && maxDiff(rgb3, want) <= 6,
      `.splat rgb(${rgb.join(",")}) vs rgb(${rgba.slice(0, 3).join(",")}); SH3 rgb(${rgb3.join(",")}) vs exact rgb(${want.join(",")})${err || err3 ? ` ERROR ${err ?? err3}` : ""}`);
  }
  const external = p.requests.filter((u) => !u.startsWith(`${origin}/embed/embed.html`) && u !== `${origin}/favicon.ico` && !/^(data|blob):/.test(u));
  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION") || l.startsWith("error"));
  check("8-bit fallback page: zero external fetches, no exceptions", external.length === 0 && exceptions.length === 0, [...external, ...exceptions].join(" | "));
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
  const sheet = await p.waitFor("document.querySelector('.ks-sheet .ks-eyebrow')?.textContent", 5000).catch(() => null);
  const hasCoords = await p.evaluate("!!document.querySelector('.ks-sheet .ks-coords')");
  check("console Pin Creator opens cleanly without raw 3D coordinates", !!sheet && !hasCoords, `${sheet ?? ""} (coords=${hasCoords})`);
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
  const readOnly = await p.evaluate("[...document.querySelectorAll('.ks-hud-mini:not(.ks-hud-mini--info)')].map(b => b.disabled)");
  check("space edit / delete disabled in demo mode (info button stays interactive)", readOnly.length === 2 && readOnly.every(Boolean), JSON.stringify(readOnly));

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

  // ---- Round 3: HUD sway toggle (O), pin markers (P), 画面调节 exposure popover, breakpoints ----
  await sleep(1200);
  await p.evaluate("document.activeElement && document.activeElement.blur(); 0");
  const swayBtn = `document.querySelector('.ks-hud-actions [aria-label*="空间微动"]')`;
  const swayIdle = await p.evaluate(`!!${swayBtn} && !${swayBtn}.classList.contains("is-active")`);
  await p.key("o");
  const swayLabel = await p.waitFor(`${swayBtn}.classList.contains("is-active") && ${swayBtn}.getAttribute("aria-label")`, 2000).catch(() => null);
  await sleep(1600);
  const swayA = await p.screenshot("r3-console-sway-a.png");
  await sleep(900);
  const swayB = await p.screenshot("r3-console-sway-b.png");
  const swayDiff = await p.diffRatio(swayA, swayB, [320, 140, 1080, 560]);
  await p.drag(900, 470, 935, 476);
  const swayAfterDrag = await p.waitFor(`!${swayBtn}.classList.contains("is-active")`, 1500).catch(() => false);
  check("shortcut O starts 空间微动 (amber HUD button, stage moves); a drag on the canvas stops it",
    swayIdle && swayLabel === "停止空间微动 (O)" && swayDiff > 0.01 && !!swayAfterDrag, `label ${JSON.stringify(swayLabel)}, ${(swayDiff * 100).toFixed(1)}% pixels changed in 0.9 s, stopped by drag ${!!swayAfterDrag}`);

  await sleep(600);
  const pinsShown = await p.evaluate("[...document.querySelectorAll('.ks-pin')].length > 0 && !document.querySelector('.ks-pin-layer.is-hidden')");
  await p.key("p");
  const pinsHiddenNow = await p.waitFor("!!document.querySelector('.ks-workspace .ks-pin-layer.is-hidden')", 1500).catch(() => false);
  const modeAfterP = await p.evaluate("document.querySelector('.ks-workspace').dataset.mode");
  await p.key("p");
  const pinsBack = await p.waitFor("!document.querySelector('.ks-pin-layer.is-hidden')", 1500).catch(() => false);
  check("shortcut P hides / shows pin markers without entering clean mode", pinsShown && !!pinsHiddenNow && modeAfterP === "orbit" && !!pinsBack,
    `shown ${pinsShown} → hidden ${!!pinsHiddenNow} (mode ${modeAfterP}) → shown ${!!pinsBack}`);

  await sleep(1900); // let the P toasts fade before measuring the stage
  const stageRect = [360, 160, 1000, 540];
  const expBefore = await p.meanRgb(await p.screenshot("r3-console-exposure-100.png"), stageRect);
  await p.evaluate(`document.querySelector('.ks-hud-actions [aria-label^="画面调节"]').click()`);
  const popover = await p.waitFor("document.querySelector('.ks-exposure')?.textContent", 1500).catch(() => null);
  await p.evaluate(`(() => { const r = document.querySelector(".ks-exposure__range"); r.value = "1.25"; r.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await sleep(300);
  const expLabel = await p.evaluate("document.querySelector('.ks-exposure__head b')?.textContent");
  await p.screenshot("r3-console-exposure-popover.png");
  const lum = (v) => v[0] + v[1] + v[2];
  await p.evaluate("document.activeElement && document.activeElement.blur(); 0");
  await p.key("Escape");
  const popClosed = await p.waitFor("!document.querySelector('.ks-exposure')", 1500).catch(() => false);
  await sleep(300);
  const expAfter = await p.meanRgb(await p.screenshot("r3-console-exposure-125.png"), stageRect);
  const modeAfterEsc = await p.evaluate("document.querySelector('.ks-workspace').dataset.mode");
  await p.evaluate(`document.querySelector('.ks-hud-actions [aria-label^="画面调节"]').click()`);
  await p.waitFor("document.querySelector('.ks-exposure__reset')", 1500);
  await p.evaluate("document.querySelector('.ks-exposure__reset').click()");
  await sleep(200);
  const resetLabel = await p.evaluate("document.querySelector('.ks-exposure__head b')?.textContent");
  await p.key("Escape");
  await sleep(400);
  const expReset = await p.meanRgb(await p.screenshot("r3-console-exposure-reset.png"), stageRect);
  check("画面调节 popover: 1.25× brightens the stage, Esc closes it (mode untouched), 复位 returns to exact 1.00×",
    !!popover && expLabel === "1.25×" && lum(expAfter) > lum(expBefore) * 1.08 && !!popClosed && modeAfterEsc === "orbit" && resetLabel === "1.00×" && maxDiff3(expReset, expBefore) <= 2,
    `rgb(${expBefore.join(",")}) → 1.25× rgb(${expAfter.join(",")}) → reset rgb(${expReset.join(",")}), label ${expLabel}/${resetLabel}`);

  const layoutProbe = `(() => { const r = (s) => document.querySelector(s)?.getBoundingClientRect() ?? null; const ws = r(".ks-workspace");
    const tl = r(".ks-hud--tl"), tr = r(".ks-hud--tr"), tb = r(".ks-toolbar"), pop = r(".ks-exposure");
    const inside = (a) => !!a && a.left >= ws.left - 0.5 && a.right <= ws.right + 0.5 && a.top >= ws.top - 0.5 && a.bottom <= ws.bottom + 0.5;
    const hit = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const t = document.querySelector(".ks-toolbar");
    return { w: innerWidth, hscroll: document.documentElement.scrollWidth > innerWidth, inside: [tl, tr, tb, pop].every(inside),
      overlaps: [["tl", "tr", tl, tr], ["tl", "bar", tl, tb], ["tr", "bar", tr, tb], ["pop", "tl", pop, tl], ["pop", "bar", pop, tb]].filter(([, , a, b]) => hit(a, b)).map(([a, b]) => a + "/" + b),
      toolbarScrolls: t.scrollWidth > t.clientWidth + 1, hudButtons: document.querySelectorAll(".ks-hud-actions .ks-hud-btn").length }; })()`;
  const layouts = [];
  for (const w of [1440, 1280, 1024, 820]) {
    await p.setViewport(w, 900);
    await sleep(700);
    await p.evaluate(`document.querySelector('.ks-hud-actions [aria-label^="画面调节"]').click()`);
    await p.waitFor("document.querySelector('.ks-exposure')", 1500).catch(() => null);
    layouts.push(await p.evaluate(layoutProbe));
    await p.screenshot(`r3-console-${w}.png`);
    await p.key("Escape");
    await sleep(150);
  }
  await p.setViewport(1440, 900);
  check("1440 / 1280 / 1024 / 820 px: HUD pill (+ open 画面调节 popover), info card and capsule never overlap or overflow",
    layouts.every((l) => !l.hscroll && l.inside && l.overlaps.length === 0 && !l.toolbarScrolls && l.hudButtons >= 5),
    layouts.map((l) => `${l.w}: ${l.overlaps.length ? `overlap ${l.overlaps.join(",")}` : "clear"}${l.inside ? "" : " OUTSIDE"}${l.hscroll ? " HSCROLL" : ""}${l.toolbarScrolls ? " BAR-SCROLL" : ""} (${l.hudButtons} btns)`).join(" · "));

  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
  check("no page exceptions (console)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

// Phone shares are real .splat scenes without a raw video or an executable "device" engine.
{
  const p = await openPage(`${origin}/?api=${encodeURIComponent(`${origin}/fakephone`)}`, null,
    { block: ["http://127.0.0.1:8787/*", "http://localhost:8787/*"] });
  await p.waitFor("document.querySelector('.ks-workspace[data-loaded-space=phone_take] .ks-hud-info')", 20000);
  await p.evaluate("document.querySelector('.ks-hud-mini--info').click()");
  await p.waitFor("document.querySelector('.ks-hud-tech [data-k=format]')");
  const phoneDetails = await p.evaluate(`({
    source: document.querySelector('.ks-hud-tech [data-k=engine] dd').textContent,
    format: document.querySelector('.ks-hud-tech [data-k=format] dd').textContent,
    card: document.querySelector('.ks-card__engine')?.textContent,
  })`);
  await p.evaluate("document.querySelectorAll('.ks-tool')[4].click()");
  await p.waitFor("document.querySelector('.ks-drawer')");
  const phoneDrawer = await p.evaluate(`({
    options: Array.from(document.querySelectorAll('.ks-drawer [data-engine]'), e=>e.dataset.engine),
    disabled: document.querySelector('.ks-drawer__submit button').disabled,
  })`);
  check("phone .splat metadata renders, while the phone engine and demo stay out of the worker choices",
    phoneDetails.source === "手机生成" && phoneDetails.card === "手机生成" &&
    phoneDetails.format === ".splat" && phoneDrawer.disabled &&
    phoneDrawer.options.includes("brush") && !phoneDrawer.options.includes("device") && !phoneDrawer.options.includes("mock"),
    JSON.stringify({phoneDetails, phoneDrawer}));
  await p.screenshot("console-phone-export.png");
  await p.close();
}

// ---------------- 2b. Console against a fake Worker advertising gsplat (clean HUD + collapsible 技术详情 + engine labels) ----------------
{
  const p = await openPage(`${origin}/?api=${encodeURIComponent(`${origin}/fakeworker`)}`, null, { block: ["http://127.0.0.1:8787/*", "http://localhost:8787/*"] });
  await p.waitFor(`document.querySelector('.ks-workspace[data-loaded-space=${FAKE_SPACE_ID}] .ks-hud-info')`, 20000);
  let vaultReq = null;
  for (let i = 0; i < 40 && !vaultReq; i++) {
    vaultReq = p.requests.find((u) => u.includes(`/vault/${FAKE_SPACE_ID}/scene.ply`)) ?? null;
    if (!vaultReq) await sleep(100);
  }
  let vaultSigOk = false;
  if (vaultReq) {
    const vu = new URL(vaultReq);
    const exp = vu.searchParams.get("exp");
    const sig = vu.searchParams.get("sig");
    const expected = exp ? createHmac("sha256", "verify-token").update(`${FAKE_SPACE_ID}/scene.ply:${exp}`).digest("hex") : "";
    vaultSigOk = Boolean(exp && sig && sig === expected);
  }
  check("console signs /vault/* splat URLs with matching HMAC-SHA256 ?exp=&sig=", vaultSigOk, vaultReq ?? "no request");
  const cleanDefault = await p.evaluate("({ techOpen: !!document.querySelector('.ks-hud-tech'), stats: !!document.querySelector('.ks-stats'), telOpen: !!document.querySelector('.ks-telemetry__details'), summary: document.querySelector('.ks-telemetry__summary')?.textContent?.trim() ?? '' })");
  check("default console hides raw PSNR / splats / stats / hardware meters (telemetry shows free disk)",
    !cleanDefault.techOpen && !cleanDefault.stats && !cleanDefault.telOpen && cleanDefault.summary.includes("剩余"), JSON.stringify(cleanDefault));
  await p.evaluate("document.querySelector('.ks-hud-mini--info').click()");
  const psnr = await p.waitFor("document.querySelector('.ks-hud-tech [data-k=\"psnr\"] dd')?.textContent", 3000).catch(() => null);
  check("clicking HUD 技术详情 (i) reveals real PSNR 29.4 dB", psnr === "PSNR 29.4 dB", JSON.stringify(psnr));
  await p.evaluate("document.querySelector('.ks-telemetry__toggle').click()");
  const telFacts = await p.waitFor("document.querySelector('.ks-telemetry__details')?.textContent", 3000).catch(() => null);
  check("clicking sidebar 电脑状态 expands hardware telemetry", !!telFacts && telFacts.includes("CPU") && telFacts.includes("内存"), (telFacts ?? "").slice(0, 80));
  await new Promise((r) => setTimeout(r, 1200));
  await p.evaluate("document.activeElement && document.activeElement.blur(); 0");
  await p.key("5");
  const drawer = await p.waitFor(`(() => { const d = document.querySelector(".ks-drawer"); if (!d) return null;
    const btns = [...d.querySelectorAll(".ks-dfield [data-engine]")].map((b) => ({ engine: b.dataset.engine, text: b.textContent.trim(), title: b.title, on: b.classList.contains("is-on") }));
    const f = [...d.querySelectorAll(".ks-drawer__grid > *")].map((e) => e.getBoundingClientRect());
    return { btns, hint: d.querySelector(".ks-dfield__hint")?.textContent, rows: new Set(f.map((r) => Math.round(r.top))).size, n: f.length }; })()`, 5000).catch(() => null);
  const by = (en) => drawer?.btns.find((b) => b.engine === en);
  check("drawer offers gsplat + brush with friendly Chinese labels and hides mock when real engines exist",
    !!drawer && by("gsplat")?.text === "云端加速" && by("brush")?.text === "电脑本地" && !by("mock")
      && drawer.hint === "云端 GPU 加速（更快 · 细节更细腻）" && by("gsplat")?.on === true && drawer.n === 6 && drawer.rows === 2,
    JSON.stringify(drawer));
  await p.evaluate(`document.querySelector('.ks-drawer [data-engine="brush"]').click()`);
  const hint = await p.waitFor(`document.querySelector(".ks-dfield__hint")?.textContent === "电脑本地重建（完全离线）"`, 2000).catch(() => false);
  check("selecting brush switches the engine hint to 电脑本地重建（完全离线）", !!hint);
  await p.screenshot("console-gsplat-drawer.png");

  // ---- Pairing & Remote Access modal: QR, route pills, Cloudflare tunnel & keep-awake controls ----
  await p.key("Escape");
  await p.evaluate("document.querySelector('[aria-label=\"配对二维码\"]').click()");
  const pairingState = await p.waitFor(`(() => {
    const svg = document.querySelector(".ks-pairing__qr svg path");
    const title = document.querySelector(".ks-modal__title")?.textContent ?? "";
    const pills = [...document.querySelectorAll(".ks-route-pill")].map((e) => e.textContent.trim());
    const startBtn = [...document.querySelectorAll(".ks-remote button")].find((b) => b.textContent.includes("开启出门远程"));
    const keepSwitch = document.querySelector(".ks-switch");
    if (!svg || !startBtn || !keepSwitch) return null;
    return { title, pills, hasStart: true, keepAwake: keepSwitch.getAttribute("aria-checked") };
  })()`, 6000).catch(() => null);
  check("PairingModal renders QR code, route pills (家中高速 + Tailscale 远程), and remote access controls",
    !!pairingState && pairingState.title === "手机配对与出门远程" && pairingState.pills.includes("家中高速")
      && pairingState.pills.includes("Tailscale 远程") && pairingState.keepAwake === "true",
    JSON.stringify(pairingState));
  await p.evaluate(`[...document.querySelectorAll(".ks-remote button")].find((b) => b.textContent.includes("开启出门远程")).click()`);
  const afterTunnel = await p.waitFor(`(() => {
    const pills = [...document.querySelectorAll(".ks-route-pill")].map((e) => e.textContent.trim());
    const stopBtn = [...document.querySelectorAll(".ks-remote button")].find((b) => b.textContent.includes("关闭远程通道"));
    const labels = [...document.querySelectorAll(".ks-copyfield__label")].map((e) => e.textContent.trim());
    if (!pills.includes("出门远程通道") || !stopBtn) return null;
    return { pills, labels };
  })()`, 5000).catch(() => null);
  await p.evaluate(`document.querySelector(".ks-switch").click()`);
  const keepOff = await p.waitFor(`document.querySelector(".ks-switch")?.getAttribute("aria-checked") === "false"`, 3000).catch(() => false);
  check("PairingModal remote actions: starting tunnel adds 出门远程通道 pill + 远程地址; keep-awake switch updates",
    !!afterTunnel && afterTunnel.labels.includes("远程地址") && !!keepOff,
    JSON.stringify({ ...afterTunnel, keepOff }));
  await p.screenshot("console-pairing-remote.png");
  await p.key("Escape");

  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
  check("no page exceptions (console + fake gsplat Worker)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

// ---------------- 2c. Round 3: JobQueue clean face + expandable 技术详情 (STEP/PSNR + error code + log) ----------------
{
  const p = await openPage(`${origin}/?api=${encodeURIComponent(`${origin}/fakejobs`)}`, null, { block: ["http://127.0.0.1:8787/*", "http://localhost:8787/*"] });
  await p.waitFor("document.querySelector('.ks-job--training')", 20000);
  const defaultClean = await p.evaluate("({ trainingChip: !!document.querySelector('.ks-job--training .ks-job__telemetry'), failedRaw: !!document.querySelector('.ks-job--failed .ks-job__error'), failedHint: document.querySelector('.ks-job--failed .ks-job__hint')?.textContent ?? '' })");
  check("JobQueue default face hides STEP/PSNR and raw error_code, keeping friendly Chinese hint",
    !defaultClean.trainingChip && !defaultClean.failedRaw && defaultClean.failedHint.includes("重叠") && defaultClean.failedHint.includes("环拍"),
    JSON.stringify(defaultClean));
  await p.evaluate("document.querySelector('.ks-job--training .ks-job__details-toggle').click()");
  const chip = await p.waitFor("document.querySelector('.ks-job--training .ks-job__telemetry')?.textContent", 3000).catch(() => null);
  const chipFit = await p.evaluate(`(() => { const c = document.querySelector(".ks-job--training .ks-job__chip"), card = c.closest(".ks-job").getBoundingClientRect(), r = c.getBoundingClientRect();
    return { clipped: c.scrollWidth > c.clientWidth + 1, inside: r.left >= card.left && r.right <= card.right, w: Math.round(r.width), card: Math.round(card.width) }; })()`);
  check("JobQueue 技术详情: live STEP / PSNR chip revealed cleanly (not clipped)", chip === "4,200 / 10,000 步 · PSNR 31.8 dB" && !chipFit.clipped && chipFit.inside,
    `${JSON.stringify(chip)} ${JSON.stringify(chipFit)}`);
  await p.evaluate("document.querySelector('.ks-job--completed .ks-job__details-toggle').click()");
  const evalChip = await p.waitFor("document.querySelector('.ks-job--completed .ks-job__telemetry')?.textContent", 3000).catch(() => null);
  check("JobQueue 技术详情: newer EVAL_PSNR wins over last step PSNR", evalChip === "7,000 / 7,000 步 · PSNR 27.5 dB", JSON.stringify(evalChip));
  await p.evaluate("document.querySelector('.ks-job--failed .ks-job__details-toggle').click()");
  const failed = await p.waitFor(`(() => { const j = document.querySelector(".ks-job--failed"); if (!j) return null;
    return { raw: j.querySelector(".ks-job__error")?.textContent ?? "", log: j.querySelector(".ks-job__log")?.textContent ?? "" }; })()`, 3000).catch(() => null);
  check("JobQueue 技术详情: FAILED job expands raw error_code + log", !!failed && failed.raw.includes("ERR_SFM_LOW_REGISTRATION") && failed.log.length > 0, JSON.stringify(failed));
  await p.screenshot("r3-console-jobs.png");
  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
  check("no page exceptions (console + fake jobs Worker)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

// ---------------- 2d. Tauri desktop cold-start (ks:worker-state), restart button, pairing guard & hoisted UploadDialog ----------------
{
  const tauriPreload = `(() => {
    try { localStorage.clear(); } catch {}
    window.__tauriCalls = [];
    window.__workerState = { status: "starting" };
    window.__TAURI_INTERNALS__ = {
      invoke: async (cmd, args) => {
        window.__tauriCalls.push({ cmd, args });
        if (cmd === "desktop_worker_state") return window.__workerState;
        if (cmd === "desktop_worker_url") return "http://127.0.0.1:8787";
        if (cmd === "desktop_restart_worker") return true;
        return null;
      },
    };
  })();`;
  const p = await openPage(`${origin}/`, tauriPreload, { block: ["http://127.0.0.1:8787/*", "http://localhost:8787/*"] });
  const startingTitle = await p.waitFor("document.querySelector('.ks-offline h2')?.textContent", 10000);
  await sleep(800); // stays in connecting while desktop reports starting (no offline flash)
  const stillStarting = await p.evaluate("document.querySelector('.ks-offline h2')?.textContent ?? ''");
  // Trigger ks:open-pairing before ready → must toast instead of latching pairingOpen
  await p.evaluate("window.dispatchEvent(new CustomEvent('ks:open-pairing')); 0");
  const pairingToast = await p.waitFor("[...document.querySelectorAll('.ks-toast')].map(e=>e.textContent).find(t=>t.includes('节点尚未就绪'))", 3000).catch(() => null);
  // Emit error state → surfaces error message & 重启算力节点 button
  await p.evaluate(`window.__workerState = { status: "error", message: "worker crashed (exit 1)" }; window.dispatchEvent(new CustomEvent("ks:worker-state", { detail: window.__workerState })); 0`);
  const errState = await p.waitFor(`(() => {
    const err = document.querySelector(".ks-offline__err")?.textContent ?? "";
    const btn = [...document.querySelectorAll(".ks-offline__actions button")].find((b) => b.textContent.includes("重启算力节点"));
    return err.includes("worker crashed") && btn ? err : null;
  })()`, 4000).catch(() => null);
  await p.evaluate(`[...document.querySelectorAll(".ks-offline__actions button")].find((b) => b.textContent.includes("重启算力节点")).click()`);
  const restarted = await p.waitFor("window.__tauriCalls.some(c => c.cmd === 'desktop_restart_worker')", 3000).catch(() => false);
  check("Tauri desktop cold-start: starting stays connecting, pairing guard toasts, error shows 重启算力节点",
    startingTitle.includes("正在启动") && stillStarting.includes("正在启动") && !!pairingToast && !!errState && !!restarted,
    JSON.stringify({ startingTitle, pairingToast, errState, restarted }));
  const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
  check("no page exceptions (desktop cold-start)", exceptions.length === 0, exceptions.join(" | "));
  await p.close();
}

}
// Only a subprocess created here, bound to its own ephemeral socket, may receive test writes.
if (process.argv.includes("--with-worker") || process.argv.includes("--worker-only")) {
  const python =
    process.env.KS_TEST_PYTHON ||
    resolve(root, "../../apps/worker/.venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const marker = join(profile, "test-running");
  writeFileSync(marker, "1");
  const child = spawn(python, ["-B", "-u", resolve(root, "../../scripts/isolated_viewer_worker.py"), marker], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  try {
    const workerUrl = await new Promise((ok, fail) => {
      const timeout = setTimeout(() => fail(new Error("Isolated Worker startup timed out")), 30000);
      let data = "";
      child.stdout.on("data", (part) => {
        data += part;
        const m = data.match(/KS_TEST_PORT=(\d+)\s/);
        if (m) {
          clearTimeout(timeout);
          ok("http://127.0.0.1:" + m[1]);
        }
      });
      child.once("error", fail);
      child.once("exit", () => {
        clearTimeout(timeout);
        fail(new Error("Worker exited early"));
      });
    });
    for (let i = 0; i < 150; i++) {
      if (
        await fetch(workerUrl + "/api/health", { signal: AbortSignal.timeout(3000) }).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      if (i === 149) throw new Error("Worker did not become ready");
      await sleep(200);
    }
    const api = async (path, init = {}) => {
      const info = await (
        await fetch(`${workerUrl}/api/pairing/info`, { signal: AbortSignal.timeout(15000) })
      ).json();
      const res = await fetch(`${workerUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(15000),
        headers: { "X-KeepSpace-Token": info.token, ...(init.headers ?? {}) },
      });
      return res.json();
    };
    const demoPath = "/api/spaces/demo_scene";
    const geo = { name: null, lat: 31.23, lng: 121.47 };
    await api(demoPath, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ location: geo }),
    });
    const p = await openPage(`${workerUrl}/`, null, {
      block: ["http://127.0.0.1:8787/*", "http://localhost:8787/*"],
    });
    await p.waitFor("document.querySelector('.ks-telemetry__toggle')", 15000);
    const mock = await p.evaluate("!!document.querySelector('.ks-pill--mock')");
    check(
      "console online via same-origin discovery + localhost token bootstrap",
      true,
      mock ? "demo pill shown" : "no mock pill",
    );
    await p.waitFor("document.querySelector('.ks-workspace[data-loaded-space=demo_scene] .ks-hud-info')", 20000);
    const before = (await api("/api/spaces")).spaces;
    if (before.length !== 1 || before[0]?.id !== "demo_scene") throw new Error("Unexpected test gallery");
    const first = before[0];
    check(
      "space list + first space loaded from Worker",
      before.length > 0,
      `${before.length} space(s), selected ${first.id}`,
    );
    await new Promise((r) => setTimeout(r, 1200));
    await p.screenshot("worker-console.png");
    await p.evaluate(`document.querySelector('[aria-label="编辑标题与地点"]').click()`);
    await p.waitFor("document.querySelector('.ks-hud-edit input')");
    await p.evaluate(
      `(()=>{const input=document.querySelector('.ks-hud-edit input');input.value="Title only";input.dispatchEvent(new Event("input",{bubbles:true}));})()`,
    );
    await p.evaluate("document.querySelector('.ks-hud-edit button[type=submit]').click()");
    await p.waitFor("document.querySelector('.ks-hud-info__title')?.textContent==='Title only'");
    const renamed = await api(demoPath);
    check(
      "title-only changes preserve unnamed GPS coordinates",
      renamed.location?.lat === geo.lat && renamed.location?.lng === geo.lng,
    );

    // Pin creation through the UI → PATCH /api/spaces/{id}/pins
    await p.evaluate("document.querySelectorAll('.ks-tool')[1].click()");
    await new Promise((r) => setTimeout(r, 200));
    await p.click(860, 520);
    await p.waitFor("document.querySelector('.ks-sheet input')", 5000);
    await p.evaluate(
      `(() => { const i = document.querySelector('.ks-sheet input'); i.value = 'E2E 测试锚点'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
    await p.evaluate(
      "[...document.querySelectorAll('.ks-sheet__foot button')].find(b=>b.textContent.includes('保存')).click()",
    );
    await p.waitFor("document.querySelector('.ks-pincard__title')", 8000);
    const detail = await api(`/api/spaces/${encodeURIComponent(first.id)}`);
    const saved = detail.pins.find((x) => x.title === "E2E 测试锚点");
    check("pin persisted to manifest.json via PATCH pins", !!saved, saved ? JSON.stringify(saved.position) : "");
    await p.screenshot("worker-pin-card.png");
    if (saved) {
      await p.evaluate(
        "[...document.querySelectorAll('.ks-sheet__foot button')].find(b=>b.textContent.includes('删除')).click()",
      );
      await p.evaluate(
        "[...document.querySelectorAll('.ks-sheet__foot button')].find(b=>b.textContent.includes('确认删除')).click()",
      );
      await p.waitFor("!document.querySelector('.ks-pincard__title')", 8000);
      const after = await api(`/api/spaces/${encodeURIComponent(first.id)}`);
      check("pin deleted through UI", !after.pins.some((x) => x.id === saved.id));
    }

    // 12 MiB fake capture → 3 × 5 MiB chunks → complete → mock job runs to COMPLETED
    // Do not mirror multi-megabyte POST bodies into the test driver's CDP transport.
    await p.cdp("Network.disable");
    const stamp = `ks-e2e-${Date.now()}`;
    const fake = join(profile, `${stamp}.mp4`);
    const buf = Buffer.alloc(12 * 1024 * 1024);
    for (let i = 0; i < buf.length; i += 4) buf.writeUInt32LE((i * 2654435761) >>> 0, i);
    writeFileSync(fake, buf);
    await p.setFiles(".ks-dropzone input[type=file]", [fake]);
    await p.waitFor("document.querySelector('.ks-modal .ks-filechip')", 5000);
    const uploadButton = "[...document.querySelectorAll('.ks-modal__foot button')].find(b=>b.textContent.includes('开始上传'))";
    await p.waitFor(`!!(${uploadButton}) && !(${uploadButton}).disabled`, 8000);
    check("video location extraction is opt-in, even for an isolated demo",
      await p.evaluate("document.querySelector('.ks-modal [name=include_embedded_location]')?.checked === false"));
    await p.confirm(uploadButton + ".click()", "示例模型", false);
    const cancelled = await p.evaluate("!!document.querySelector('.ks-modal .ks-filechip')");
    check("declining a demo keeps the selected file without starting a job",
      cancelled && !(await api("/api/jobs?limit=5")).jobs.some(j => j.title.includes(stamp)));
    await p.confirm(uploadButton + ".click()", "示例模型", true);
    const t0 = Date.now();
    const done = await p
      .waitFor(
        `[...document.querySelectorAll('.ks-job--completed .ks-job__title')].map(e=>e.textContent).find(t=>t.includes('${stamp}'))`,
        30000,
      )
      .catch((e) => {
        console.error(e.message);
        return null;
      });
    const jobs = (await api("/api/jobs?limit=5")).jobs;
    const job = jobs.find((j) => j.title.includes(stamp));
    check(
      "chunked upload → job COMPLETED (UI + API)",
      !!done && job?.status === "COMPLETED",
      `${job?.status ?? "no job"} in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
    );
    await p.screenshot("worker-after-upload.png");

    if (job) {
      await p.evaluate(
        `document.querySelectorAll('.ks-card')[[...document.querySelectorAll('.ks-card__title')].findIndex(e=>e.textContent.includes('${stamp}'))].click()`,
      );
      await p.waitFor(`document.querySelector('.ks-workspace[data-loaded-space="${job.space_id}"] .ks-hud-info__title')?.textContent.includes('${stamp}')`, 10000);
      await p.evaluate("document.querySelectorAll('.ks-tool')[4].click()");
      await p.waitFor("document.querySelector('.ks-drawer')", 3000);
      await p.screenshot("worker-reconstruct-drawer.png");
      await p.confirm(
        "[...document.querySelectorAll('.ks-drawer button')].find(b=>b.textContent.includes('重新生成')).click()",
        "演示模式", true,
      );
      await new Promise((r) => setTimeout(r, 1500));
      const recJobs = (await api("/api/jobs?limit=5")).jobs.filter((j) => j.space_id === job.space_id);
      check(
        "reconstruct from drawer enqueues a new job",
        recJobs.length >= 2,
        `${recJobs.length} jobs for ${job.space_id}`,
      );
      await p.waitFor(
        `[...document.querySelectorAll('.ks-job--completed .ks-job__title')].filter(t=>t.textContent.includes('${stamp}')).length>=2`,
        30000,
      );
      await p.evaluate("document.querySelector('.ks-hud-mini--danger').click()");
      await p.waitFor("document.querySelector('.ks-delete-options button')");
      await p.evaluate("document.querySelector('.ks-delete-options button').click()");
      await p.waitFor("document.querySelector('.ks-recovery strong')", 10000);
      const retained = await api("/api/captures");
      check(
        "default space deletion preserves a retryable original",
        retained.captures?.some((c) => c.space_id === job.space_id),
      );
    }
    const exceptions = p.logs.filter((l) => l.startsWith("EXCEPTION"));
    check("no page exceptions (worker console)", exceptions.length === 0, exceptions.join(" | "));
    await p.close();
  } finally {
    rmSync(marker, { force: true });
    const timeout = setTimeout(() => child.kill(), 20000);
    const [code] = await exited;
    clearTimeout(timeout);
    if (code !== 0) throw new Error("Isolated Worker cleanup failed");
  }
}

} finally {
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const closed = once(chrome, "exit");
    void send("Browser.close").catch(() => chrome.kill());
    const killTimer = setTimeout(() => chrome.kill(), 5000);
    await closed;
    clearTimeout(killTimer);
  }
  if (server.listening) server.close();
  // On Windows helper processes can briefly hold a lock after the parent exits.
  // The async implementation retries individual EPERM/EBUSY files and directories.
  await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots: ${outDir}`);
process.exit(failed.length ? 1 : 0);
