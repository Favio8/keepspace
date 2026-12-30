#!/usr/bin/env node
/**
 * Fast unit verification suite for @keepspace/viewer core logic:
 * 1. HMAC `/vault/*` URL signing parity with `apps/worker/app/pairing.py` + `ApiClient.discover()` safety
 * 2. `createIncrementalSha256().hex()` idempotency across retries
 * 3. `HostBridge` `stringSignature` & same-ms distinct delivery + dual-channel dedupe
 * 4. `ChunkedReceiver` split `==` base64 padding across chunk boundaries
 * 5. `SplatSorter` oscillation (A -> B -> A) & dolly-back re-evaluation while in-flight
 */
import { createHash, createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmpFiles = [];
const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [unit] ${name}${detail ? `  — ${detail}` : ""}`);
};

async function loadTsModule(relPath, plugins = []) {
  const out = join(tmpdir(), `ks-unit-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  tmpFiles.push(out);
  await build({
    entryPoints: [join(root, relPath)],
    outfile: out,
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["import", "default"],
    define: { "import.meta.env": JSON.stringify({ DEV: false }) },
    plugins: [
      ...plugins,
      {
        name: "stub-css-and-worker",
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, () => ({ path: "stub.css", namespace: "stub-css" }));
          b.onLoad({ filter: /.*/, namespace: "stub-css" }, () => ({ contents: "", loader: "js" }));
          b.onResolve({ filter: /\?worker/ }, () => ({ path: "stub-worker", namespace: "stub-worker" }));
          b.onLoad({ filter: /.*/, namespace: "stub-worker" }, () => ({ contents: "export default class StubWorker {}", loader: "js" }));
        },
      },
    ],
  });
  return import(pathToFileURL(out).href);
}

try {
  // ---------------- 1. HMAC /vault/* URL signing parity + ApiClient.discover() ----------------
  {
    const { signVaultPath, signVaultRelativePath, quantizedVaultExpiry, stripVaultSig } = await loadTsModule("src/api/hmac.ts");
    const token = "ks_test_secret_token_9f2a1c";
    const pySign = (spaceId, relPath, exp) => {
      const relative = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      return createHmac("sha256", Buffer.from(token, "utf8"))
        .update(Buffer.from(`${spaceId}/${relative}:${exp}`, "utf8"))
        .digest("hex");
    };

    const cases = [
      ["sp_01", "scene.ply", 1770000000],
      ["sp_02", "photos/客厅 照片.jpg", 1770000900],
      ["sp_03", "\\leading\\backslashes\\ambient.m4a", 1770003600],
      ["sp_04", "/leading/slash/model.spz", 1770007200],
    ];
    let allExact = true;
    for (const [sid, rel, exp] of cases) {
      const got = signVaultPath(sid, rel, token, exp);
      const want = pySign(sid, rel, exp);
      if (got.exp !== exp || got.sig !== want) allExact = false;
    }
    check("HMAC-SHA256 signVaultPath matches pairing.py canonical payload byte-for-byte", allExact, `${cases.length} vectors`);

    // Bucket stability & >= 45 min validity window (use a 900s-aligned boundary)
    const aligned = 1770000300; // 1770000300 % 900 === 0
    const b0 = quantizedVaultExpiry(aligned);
    const b1 = quantizedVaultExpiry(aligned + 899);
    const b2 = quantizedVaultExpiry(aligned + 900);
    const minValid = b1 - (aligned + 899);
    const maxValid = b0 - aligned;
    check(
      "quantizedVaultExpiry stabilizes across 15-min bucket and stays valid >= 45 min",
      b0 === b1 && b2 === b0 + 900 && minValid >= 2700 && maxValid <= 3600,
      `bucket=${b0}, rem=[${minValid}s..${maxValid}s]`,
    );

    // signVaultRelativePath handles percent-encoded paths and preserves query params
    const signedUrl = signVaultRelativePath("/vault/sp_02/photos/%E5%AE%A2%E5%8E%85%20%E7%85%A7%E7%89%87.jpg?v=42", token, 1770000900);
    const parsed = new URL(signedUrl, "http://127.0.0.1:8787");
    const wantSig = pySign("sp_02", "photos/客厅 照片.jpg", 1770000900);
    check(
      "signVaultRelativePath decodes percent-encoded segments and preserves existing query",
      parsed.searchParams.get("v") === "42" && parsed.searchParams.get("exp") === "1770000900" && parsed.searchParams.get("sig") === wantSig,
      parsed.search,
    );

    // stripVaultSig strips ONLY exp/sig, preserves v= cache-busters, paths, hashes, and handles relative & absolute URLs
    const relBucket1 = signVaultRelativePath("/vault/sp_01/scene.ply?v=2026-01-01~50000", token, aligned);
    const relBucket2 = signVaultRelativePath("/vault/sp_01/scene.ply?v=2026-01-01~50000", token, aligned + 900);
    const absBucket1 = `http://127.0.0.1:8787/vault/sp_01/scene.ply?exp=${aligned}&sig=aaa111&v=2026-01-01~50000#cam`;
    const absBucket2 = `http://127.0.0.1:8787/vault/sp_01/scene.ply?exp=${aligned + 900}&sig=bbb222&v=2026-01-01~50000#cam`;
    check(
      "stripVaultSig strips exp/sig from relative URLs while preserving v= across 15-min rotations",
      stripVaultSig("/vault/sp_01/scene.ply?exp=1770000900&sig=deadbeef") === "/vault/sp_01/scene.ply"
        && stripVaultSig(relBucket1) === stripVaultSig(relBucket2)
        && stripVaultSig("/vault/sp_01/scene.ply?v=2026~500&exp=1&sig=a") === "/vault/sp_01/scene.ply?v=2026~500"
        && stripVaultSig("./demo/scene.ply?v=1") === "./demo/scene.ply?v=1",
      stripVaultSig(relBucket1),
    );
    check(
      "stripVaultSig strips exp/sig from absolute URLs and preserves non-sig params, hashes & empties",
      stripVaultSig(absBucket1) === "http://127.0.0.1:8787/vault/sp_01/scene.ply?v=2026-01-01~50000#cam"
        && stripVaultSig(absBucket1) === stripVaultSig(absBucket2)
        && stripVaultSig("https://node.example.com/vault/sp_01/ambient.m4a?exp=1&sig=ff") === "https://node.example.com/vault/sp_01/ambient.m4a"
        && stripVaultSig("/vault/sp_01/scene.ply?v=1&expired=0&signature=keep&exp=1&sig=2") === "/vault/sp_01/scene.ply?v=1&expired=0&signature=keep"
        && stripVaultSig(null) === ""
        && stripVaultSig(undefined) === ""
        && stripVaultSig("") === "",
      stripVaultSig(absBucket1),
    );

    // ApiClient.url() / vaultFile() / discover() without clobbering baseUrl
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    const store = new Map();
    globalThis.window = {
      location: { search: "", protocol: "http:", hostname: "localhost", origin: "http://localhost:5173" },
      localStorage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    const { ApiClient } = await loadTsModule("src/api/client.ts");
    const client = new ApiClient("http://192.168.1.99:8787");
    client.setToken(token);
    const vf = client.vaultFile("sp_01", "photos/a b.jpg");
    const vfu = new URL(vf);
    const vfExp = Number(vfu.searchParams.get("exp"));
    const vfWant = pySign("sp_01", "photos/a b.jpg", vfExp);
    check("ApiClient.vaultFile() signs /vault/* URLs with valid exp & sig", vfu.searchParams.get("sig") === vfWant, vfu.pathname + vfu.search);

    const nonVault = client.url("/api/health");
    check("ApiClient.url() leaves non-/vault/* paths unsigned", nonVault === "http://192.168.1.99:8787/api/health", String(nonVault));

    // discover() failure must not clobber baseUrl to fallback candidate
    client.preferBase("http://192.168.1.77:8787");
    globalThis.fetch = async () => { throw new Error("ECONNREFUSED"); };
    let discoverThrew = false;
    try {
      await client.discover();
    } catch {
      discoverThrew = true;
    }
    check(
      "ApiClient.discover() keeps preferred baseUrl when all candidates fail",
      discoverThrew && client.baseUrl === "http://192.168.1.77:8787",
      `baseUrl=${client.baseUrl}`,
    );

    // Priority-ordered discover(): slower higher-priority candidate beats faster lower-priority fallback
    const abortedUrls = [];
    const mockHealthRes = (tag) => ({
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => JSON.stringify({ status: "ok", version: tag, gpu: false, engines_available: [] }),
    });
    const waitSignal = (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("aborted")); return; }
      const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      const onAbort = () => { clearTimeout(t); reject(new Error("aborted")); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    client.preferBase("http://primary.local:8787");
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.startsWith("http://primary.local:8787")) {
        await waitSignal(35, init?.signal);
        return mockHealthRes("primary");
      }
      if (s.startsWith("http://127.0.0.1:8787")) {
        await waitSignal(5, init?.signal);
        return mockHealthRes("fallback");
      }
      await waitSignal(200, init?.signal).catch((e) => { abortedUrls.push(s); throw e; });
      return mockHealthRes("other");
    };
    const hPrimary = await client.discover();
    check(
      "ApiClient.discover() preserves strict candidate priority when slower primary succeeds",
      hPrimary.version === "primary" && client.baseUrl === "http://primary.local:8787" && abortedUrls.some((u) => u.startsWith("http://localhost:5173")),
      `winner=${hPrimary.version}, base=${client.baseUrl}, aborted=${abortedUrls.length}`,
    );

    // When primary fails slowly, already-resolved secondary wins and aborts lower-priority probes
    abortedUrls.length = 0;
    globalThis.window.location.search = "?api=http://secondary.local:8787";
    client.preferBase("http://primary.local:8787");
    globalThis.fetch = async (url, init) => {
      const s = String(url);
      if (s.startsWith("http://primary.local:8787")) {
        await waitSignal(35, init?.signal);
        throw new Error("ECONNREFUSED");
      }
      if (s.startsWith("http://secondary.local:8787")) {
        await waitSignal(5, init?.signal);
        return mockHealthRes("secondary");
      }
      await waitSignal(250, init?.signal).catch((e) => { abortedUrls.push(s); throw e; });
      return mockHealthRes("late");
    };
    const hSecondary = await client.discover();
    check(
      "ApiClient.discover() falls back to highest-priority healthy candidate and aborts lower probes",
      hSecondary.version === "secondary" && client.baseUrl === "http://secondary.local:8787" && abortedUrls.some((u) => u.startsWith("http://127.0.0.1:8787")),
      `winner=${hSecondary.version}, base=${client.baseUrl}, aborted=${abortedUrls.length}`,
    );

    // clearPreferred() removes remembered base and resets baseUrl
    globalThis.window.location.search = "";
    client.clearPreferred("http://127.0.0.1:9876/");
    const clearedCustom = client.baseUrl === "http://127.0.0.1:9876" && store.get("keepspace.apiBase") === undefined;
    client.preferBase("http://remote.local:8787");
    client.clearPreferred();
    const clearedDefault = client.baseUrl === "http://127.0.0.1:8787" && store.get("keepspace.apiBase") === undefined;
    check("ApiClient.clearPreferred() clears preferred + storage and resets baseUrl", clearedCustom && clearedDefault, `base=${client.baseUrl}`);

    globalThis.fetch = prevFetch;
    globalThis.window = prevWindow;
  }

  // ---------------- 2. createIncrementalSha256().hex() idempotency on retry ----------------
  {
    const { createIncrementalSha256 } = await loadTsModule("src/api/sha256.ts");
    const h = await createIncrementalSha256();
    const c1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const c2 = new TextEncoder().encode("keepspace-retry-safe-sha256");
    h.update(c1.buffer);
    h.update(c2.buffer);
    const expected = createHash("sha256").update(c1).update(c2).digest("hex");
    const r1 = h.hex();
    const r2 = h.hex();
    const r3 = h.hex();
    check(
      "createIncrementalSha256().hex() is idempotent across repeated retry calls",
      r1 === expected && r2 === expected && r3 === expected,
      r1.slice(0, 16) + "...",
    );
  }

  // ---------------- 3. HostBridge stringSignature & same-ms distinct delivery ----------------
  {
    const { HostBridge, stringSignature } = await loadTsModule("src/bridge/hostBridge.ts");
    // Two distinct control messages with identical 80-char prefix and 64-char suffix
    const prefix = '{"protocol":"keepspace-bridge/v1","type":"SET_MODE","payload":{"pad":"' + "a".repeat(40) + '","mode":"';
    const suffix = '","tail":"' + "z".repeat(40) + '"},"timestamp":1770000000000}';
    const msgA = prefix + "orbit" + suffix;
    const msgB = prefix + "clean" + suffix;
    check(
      "stringSignature differentiates <=4096 strings with identical head & tail",
      msgA.length === msgB.length && stringSignature(msgA) !== stringSignature(msgB),
      `${stringSignature(msgA)} vs ${stringSignature(msgB)}`,
    );

    // Two >4096 strings differing only in the interior
    const bigA = "A".repeat(2000) + "XXXX" + "B".repeat(4000);
    const bigB = "A".repeat(2000) + "YYYY" + "B".repeat(4000);
    check(
      "stringSignature differentiates >4096 strings differing only in interior",
      bigA.length === bigB.length && stringSignature(bigA) !== stringSignature(bigB),
      `${stringSignature(bigA)} vs ${stringSignature(bigB)}`,
    );

    // Mock window + document targets and frozen performance.now()
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    const prevNow = performance.now.bind(performance);
    const winTarget = new EventTarget();
    const docTarget = new EventTarget();
    globalThis.window = winTarget;
    globalThis.document = docTarget;
    performance.now = () => 12345.0;

    const received = [];
    const invalid = [];
    const bridge = new HostBridge((m) => received.push(m), (r) => invalid.push(r));

    const m1 = JSON.stringify({ protocol: "keepspace-bridge/v1", type: "SET_MODE", payload: { mode: "orbit" }, timestamp: 1770000000000 });
    const m2 = JSON.stringify({ protocol: "keepspace-bridge/v1", type: "SET_MODE", payload: { mode: "clean" }, timestamp: 1770000000000 });
    const mkEvt = (data) => {
      const e = new Event("message");
      e.data = data;
      return e;
    };

    // Distinct messages in the exact same ms on window → both delivered; mirrored on document → both deduped
    winTarget.dispatchEvent(mkEvt(m1));
    winTarget.dispatchEvent(mkEvt(m2));
    docTarget.dispatchEvent(mkEvt(m1));
    docTarget.dispatchEvent(mkEvt(m2));
    bridge.dispose();

    performance.now = prevNow;
    globalThis.window = prevWin;
    globalThis.document = prevDoc;

    check(
      "HostBridge delivers same-ms distinct messages and dedupes dual window+document echoes",
      received.length === 2 && received[0].payload.mode === "orbit" && received[1].payload.mode === "clean" && invalid.length === 0,
      `received=${received.map((m) => m.payload.mode).join(",")}`,
    );
  }

  // ---------------- 4. ChunkedReceiver split `==` base64 padding ----------------
  {
    const { ChunkedReceiver } = await loadTsModule("src/embed/embedApp.ts");
    // 10 bytes → 10 % 3 === 1 → base64 ends with `==`
    const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 255]);
    const b64 = Buffer.from(payload).toString("base64");
    const r = new ChunkedReceiver();
    r.start(payload.byteLength);
    // Split right between the two `=` chars AND across non-4-byte boundaries
    r.push(b64.slice(0, 5));
    r.push(b64.slice(5, -1)); // ends with `...=` (3 chars of final quantum!)
    r.push(b64.slice(-1));    // final `=` completes the 4-char quantum
    const out = r.finish();
    const same = out.byteLength === payload.byteLength && out.every((v, i) => v === payload[i]);
    check("ChunkedReceiver handles base64 `==` padding split across chunks", b64.endsWith("==") && same, `b64=${b64} (${out.byteLength} B)`);

    // Also test single `=` padding split right before `=` (11 bytes → ends with `=`)
    const payload2 = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
    const b642 = Buffer.from(payload2).toString("base64");
    r.start(payload2.byteLength);
    r.push(b642.slice(0, -1));
    r.push(b642.slice(-1));
    const out2 = r.finish();
    const same2 = out2.byteLength === payload2.byteLength && out2.every((v, i) => v === payload2[i]);
    check("ChunkedReceiver handles single `=` padding split across chunks", b642.endsWith("=") && !b642.endsWith("==") && same2, `${out2.byteLength} B`);

    // Unpadded 2-char and 3-char base64 tails are padded cleanly by finish()
    const unpad2Payload = new Uint8Array([0x12, 0x34, 0x56, 0x78]); // 4 bytes -> 6 unpadded chars (rem=2)
    const unpad2B64 = Buffer.from(unpad2Payload).toString("base64").replace(/=+$/, "");
    r.start(4);
    r.push(unpad2B64);
    const u2Out = r.finish();
    const unpad3Payload = new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x9a]); // 5 bytes -> 7 unpadded chars (rem=3)
    const unpad3B64 = Buffer.from(unpad3Payload).toString("base64").replace(/=+$/, "");
    r.start(5);
    r.push(unpad3B64);
    const u3Out = r.finish();
    check(
      "ChunkedReceiver.finish() pads 2-char and 3-char unpadded base64 tails",
      u2Out.length === 4 && u2Out.every((v, i) => v === unpad2Payload[i])
        && u3Out.length === 5 && u3Out.every((v, i) => v === unpad3Payload[i]),
      `rem2=${unpad2B64.length % 4}, rem3=${unpad3B64.length % 4}`,
    );

    // Truly invalid 1-char dangling base64 rejected by finish()
    r.start(4);
    r.push("A");
    let threw = false;
    try {
      r.finish();
    } catch {
      threw = true;
    }
    check("ChunkedReceiver.finish() rejects dangling 1-char incomplete base64", threw);

    r.start(payload.byteLength, "active");
    r.push(b64.slice(0, 8));
    const owned = r.owns("active") && !r.owns("stale");
    let rejectedShort = false;
    try { r.finish(); } catch { rejectedShort = true; }
    r.reset();
    r.start(4, "exact");
    let rejectedLong = false;
    try { r.push(b64); } catch { rejectedLong = true; }
    r.reset();
    check("tagged mobile streams enforce request ownership and the exact declared length",
      owned && rejectedShort && rejectedLong && !r.owns("exact"));
  }

  {
    const { viewerRequest, planViewerLoad, acceptModelEvent } = await loadTsModule("../../apps/mobile/src/viewer/bridge.ts");
    const active = viewerRequest("current", "scene.spz");
    const event = (type, requestId = "current", spaceId = "s") => ({ type, payload: { requestId, spaceId } });
    check("metadata refreshes wait for their own first frame and coalesce into one follow-up",
      planViewerLoad(active, "scene.spz", false) === "defer" &&
      acceptModelEvent(active, "s", event("FIRST_FRAME")) === "ignore" &&
      acceptModelEvent(active, "s", event("MODEL_LOADED", "stale")) === "ignore" &&
      acceptModelEvent(active, "s", event("MODEL_LOADED")) === "loaded" &&
      planViewerLoad(active, "scene.spz", false) === "defer" &&
      acceptModelEvent(active, "s", event("FIRST_FRAME", "current", "other")) === "ignore" &&
      acceptModelEvent(active, "s", event("FIRST_FRAME")) === "refresh" &&
      acceptModelEvent(active, "s", event("MODEL_LOADED")) === "ignore" &&
      acceptModelEvent(active, "s", event("FIRST_FRAME")) === "ignore" &&
      active.ready && !active.metadataPending &&
      planViewerLoad(active, "scene.spz", false) === "refresh" &&
      planViewerLoad(active, "repaired.spz", false) === "start" &&
      planViewerLoad(active, "scene.spz", true) === "start");
  }

  // ---------------- 5. SplatSorter oscillation & dolly-back while in-flight ----------------
  {
    const fakeWorkerPlugin = {
      name: "fake-sort-worker",
      setup(b) {
        b.onResolve({ filter: /sortWorker/ }, (args) => {
          if (!args.path.includes("worker")) return null;
          return { path: "fake-sort-worker", namespace: "fake-worker" };
        });
        b.onLoad({ filter: /.*/, namespace: "fake-worker" }, () => ({
          contents: `
            export default class FakeSortWorker {
              constructor() {
                this.posted = [];
                this.onmessage = null;
                this.onerror = null;
                globalThis.__lastFakeWorker = this;
              }
              postMessage(msg) { this.posted.push(msg); }
              terminate() { this.terminated = true; }
              deliver(id, out, visible) {
                this.onmessage?.({ data: { id, indices: out, visible } });
              }
            }
          `,
          loader: "js",
        }));
      },
    };
    const { SplatSorter } = await loadTsModule("src/viewer/render/sorter.ts", [fakeWorkerPlugin]);
    const count = 65_000; // > SYNC_THRESHOLD (60,000) to engage worker mode
    const centers = new Float32Array(count * 3);
    const initial = new Uint32Array(count);
    const applied = [];
    const sorter = new SplatSorter(centers, count, { center: [0, 0, 0], radius: 2 }, initial, (_idx, vis) => applied.push(vis));
    const fw = globalThis.__lastFakeWorker;
    const sortMsgs = () => fw.posted.filter((m) => m.type === "sort");

    // 5a. Oscillation A -> B -> A while A is in flight must NOT dispatch stale B!
    const rowA = [0, 0, 1, 0];
    const rowB = [1, 0, 0, 0];
    sorter.request(rowA); // dispatches #1 (A)
    sorter.request(rowB); // stored in pending = B
    sorter.request(rowA); // overwrites pending = A
    const firstMsg = sortMsgs()[0];
    fw.deliver(firstMsg.id, firstMsg.out, count);
    const oscCount = sortMsgs().length;
    check(
      "SplatSorter oscillation (A -> B -> A while A in-flight) does not dispatch stale B",
      sorter.mode === "worker" && oscCount === 1 && applied.length === 1,
      `dispatched=${oscCount}`,
    );

    // 5b. Dolly-back while in-flight re-evaluates needsSort AFTER visible is updated!
    const rowC = [0, 1, 0, 5];
    const rowCBack = [0, 1, 0, 3]; // same direction, z offset decreased by 2 (> BEHIND_CAMERA_Z)
    sorter.request(rowC); // dispatches #2 (C) while visible is still `count`
    sorter.request(rowCBack); // stored in pending even though old visible === count
    const secondMsg = sortMsgs()[1];
    fw.deliver(secondMsg.id, secondMsg.out, count - 500); // 500 splats were culled!
    const afterCull = sortMsgs();
    check(
      "SplatSorter re-evaluates pending dolly-back after worker updates culled visible count",
      afterCull.length === 3 && afterCull[2].viewRow[3] === 3,
      `dispatched=${afterCull.length}, thirdRowZ=${afterCull[2]?.viewRow[3]}`,
    );

    // 5c. Large forward dolly triggers re-sort to drop newly behind-camera splats!
    const thirdMsg = afterCull[2];
    fw.deliver(thirdMsg.id, thirdMsg.out, count);
    sorter.request([0, 1, 0, 4.0]); // +1.0 > 0.25 * radius (0.5)
    check(
      "SplatSorter triggers re-sort on large forward dolly (> 0.25 * radius)",
      sortMsgs().length === 4 && sortMsgs()[3].viewRow[3] === 4.0,
      `dispatched=${sortMsgs().length}`,
    );

    sorter.dispose();
    const positions = new Float32Array(count * 3);
    positions[2] = -1;
    positions[5] = -2;
    const appliedFallback = [];
    const stalled = new SplatSorter(positions, count, null, new Uint32Array(count), (indices, vis) => {
      appliedFallback.push([indices[0], indices[1], vis]);
    });
    let notified = 0;
    stalled.onApplied = () => notified++;
    stalled.request(rowB);
    stalled.request(rowA);
    const stalledWorker = globalThis.__lastFakeWorker;
    stalledWorker.deliver(99, new Uint32Array(0), -1);
    const skipped = appliedFallback.length === 0;
    stalledWorker.onerror({});
    check("sort worker failure uses latest row, with real depth order before readiness",
      skipped && stalled.mode === "main-thread" && notified === 1 && appliedFallback.length === 1 &&
      appliedFallback[0].join(",") === "1,0," + count && stalledWorker.terminated);
    stalled.dispose();

    const hung = new SplatSorter(positions, count, null, new Uint32Array(count), (ix) => appliedFallback.push([ix[0]]));
    const realTimer = globalThis.setTimeout;
    let firstDeadline;
    try {
      globalThis.setTimeout = (callback) => { firstDeadline = callback; return 42; };
      hung.request(rowA);
    } finally {
      globalThis.setTimeout = realTimer;
    }
    const noPrematureApply = appliedFallback.length === 1;
    firstDeadline?.();
    check("silent sort worker timeout computes a sorted fallback without publishing raw order",
      noPrematureApply && appliedFallback[1]?.[0] === 1 && hung.mode === "main-thread");
    hung.dispose();

    const later = new SplatSorter(positions, count, null, new Uint32Array(count), (ix) => appliedFallback.push([ix[0]]));
    const laterWorker = globalThis.__lastFakeWorker;
    const deadlines = [];
    try {
      globalThis.setTimeout = (callback) => { deadlines.push(callback); return deadlines.length; };
      later.request(rowB);
      laterWorker.deliver(1, new Uint32Array(count), count);
      later.request(rowA);
    } finally {
      globalThis.setTimeout = realTimer;
    }
    deadlines[0]?.();
    const oldTimerIgnored = later.mode === "worker";
    deadlines[1]?.();
    check("a stalled re-sort recovers from the current camera only, even after the first order arrived",
      oldTimerIgnored && later.mode === "main-thread" && appliedFallback.at(-1)?.[0] === 1 && laterWorker.terminated);
    later.dispose();
    delete globalThis.__lastFakeWorker;
  }

  // ---------------- 6. Packed 16-bit radix sort + NaN/Inf compaction + validate FOV 10 ----------------
  {
    const { createScratch, sortSplats } = await loadTsModule("src/viewer/render/sortCore.ts");
    const n = 500;
    const centers = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      // Spread along -Z (in front of camera) and a few behind (+Z)
      centers[i * 3 + 2] = i < 50 ? 2.0 : -0.5 - ((i * 37) % 450) * 0.02;
    }
    const out = new Uint32Array(n);
    const scratch = createScratch(n);
    const vis = sortSplats(centers, n, [0, 0, 1, 0], out, scratch, { center: [0, 0, -5], radius: 5 });
    let ordered = vis === 450;
    for (let j = 1; j < vis && ordered; j++) {
      // Far to near => viewZ increasing (more negative first)
      if (centers[out[j - 1] * 3 + 2] > centers[out[j] * 3 + 2] + 1e-4) ordered = false;
    }
    check("sortSplats packed 16-bit radix sort orders visible splats far-to-near and culls behind-camera", ordered, `visible=${vis}/450`);

    const { allocSplatData, compactDeadSplats, encodeDcByte, quantizeSh } = await loadTsModule("src/viewer/splat/splatData.ts");
    const d = allocSplatData(4);
    d.centers.set([0, 0, 0, NaN, 0, 0, 1, 1, 1, 2, Infinity, 0]);
    d.scales.set([0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, NaN, 0.1, 0.1, 0.1, 0.1]);
    d.colors.set([128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255, 128, 128, 128, 255]);
    const clean = compactDeadSplats(d);
    check(
      "compactDeadSplats drops NaN/Inf center & scale rows and sanitizes NaN DC/SH",
      clean.count === 1 && encodeDcByte(NaN) === 128 && quantizeSh(NaN) === 128,
      `surviving=${clean.count}/4`,
    );

    const { asCameraPose } = await loadTsModule("src/bridge/validate.ts");
    const narrowFov = asCameraPose({ position: [0, 0, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 12 });
    const clampedFov = asCameraPose({ position: [0, 0, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 5 });
    check("validate.asCameraPose aligns min FOV to 10", narrowFov?.fov === 12 && clampedFov?.fov === 10, `12->${narrowFov?.fov}, 5->${clampedFov?.fov}`);

    // EPS_PHI overhead/nadir pole safety with poseIsUsable() & mat4LookAt()
    const { EPS_PHI, Spherical, V3, createMat4, mat4LookAt } = await loadTsModule("src/viewer/math.ts");
    const { poseIsUsable, openingPose, cameraForPose } = await loadTsModule("src/viewer/cameraRig.ts");
    const bounds = { center: [0, 0, 0], radius: 2 };
    const topPos = new Spherical(3, 0, 0.7).makeSafe().toV3(new V3());
    const botPos = new Spherical(3, Math.PI, 0.7).makeSafe().toV3(new V3());
    const topUsable = poseIsUsable({ position: [topPos.x, topPos.y, topPos.z], target: [0, 0, 0], up: [0, 1, 0], fov: 50 }, bounds);
    const botUsable = poseIsUsable({ position: [botPos.x, botPos.y, botPos.z], target: [0, 0, 0], up: [0, 1, 0], fov: 50 }, bounds);
    const viewM = mat4LookAt(createMat4(), topPos, new V3(0, 0, 0), new V3(0, 1, 0));
    const viewFinite = viewM.every(Number.isFinite);
    // At theta=0.7, right vector should align with (cos 0.7, 0, -sin 0.7) without pole fallback snap
    const expectedRx = Math.cos(0.7);
    const expectedRz = -Math.sin(0.7);
    const noSnap = Math.abs(viewM[0] - expectedRx) < 1e-4 && Math.abs(viewM[8] - expectedRz) < 1e-4;
    check(
      "EPS_PHI overhead/nadir spherical clamp passes poseIsUsable() without mat4LookAt roll snap",
      EPS_PHI === 0.002 && topUsable && botUsable && viewFinite && noSnap,
      `EPS_PHI=${EPS_PHI}, top=${topUsable}, bot=${botUsable}, rx=${viewM[0].toFixed(4)}`,
    );

    const box = { ...bounds, min: [-1, -1, -1], max: [1, 1, 1] };
    const away = { position: [0, 0, 2], target: [0, 0, 3], up: [0, 1, 0], fov: 50 };
    const auto = openingPose(away, box);
    const staged = cameraForPose(auto, box, 0.5);
    check("a valid saved camera facing behind the point cloud is reframed before the first sort",
      poseIsUsable(away, box) && auto !== away && openingPose(auto, box) === auto &&
      staged.aspect === 0.5 && staged.viewMatrix[14] < 0 && staged.near > 0);

    const { resolutionSteps } = await loadTsModule("src/viewer/viewerEngine.ts");
    check("the display budget remains adaptive below 1x, with full resolution at rest",
      [0.72, 1, 1.25, 1.5, 2].every((top) => {
        const steps = resolutionSteps(top);
        return steps[0] === top && steps.length >= 3 && steps.at(-1) >= top * 0.5 &&
          steps.slice(1).every((step, i) => step < steps[i] && step > 0);
      }));

    // DecodeWorker pre-ready onerror falls back synchronously without neutering bytes and sets decodeWorkerBlocked
    const blockedWorkerPlugin = {
      name: "blocked-decode-worker",
      setup(b) {
        b.onResolve({ filter: /decodeWorker/ }, (args) => {
          if (!args.path.includes("worker")) return null;
          return { path: "blocked-decode-worker", namespace: "blocked-worker" };
        });
        b.onLoad({ filter: /.*/, namespace: "blocked-worker" }, () => ({
          contents: `
            export default class BlockedDecodeWorker {
              constructor() {
                globalThis.__decodeWorkerSpawns = (globalThis.__decodeWorkerSpawns || 0) + 1;
                this.onmessage = null;
                this.onerror = null;
                queueMicrotask(() => this.onerror?.(new Error("CSP blocked")));
              }
              postMessage() { throw new Error("should not postMessage before ready"); }
              terminate() {}
            }
          `,
          loader: "js",
        }));
      },
    };
    const prevWorkerGlobal = globalThis.Worker;
    globalThis.Worker = class {};
    globalThis.__decodeWorkerSpawns = 0;
    const { loadSplatSource } = await loadTsModule("src/viewer/splat/loadSplat.ts", [blockedWorkerPlugin]);
    const mkSplatBuf = (nRows) => {
      const buf = new Uint8Array(nRows * 32);
      const dv = new DataView(buf.buffer);
      for (let i = 0; i < nRows; i++) {
        const o = i * 32;
        dv.setFloat32(o, i * 0.01, true);
        dv.setFloat32(o + 12, 0.1, true);
        dv.setFloat32(o + 16, 0.1, true);
        dv.setFloat32(o + 20, 0.1, true);
        buf[o + 24] = 200; buf[o + 25] = 150; buf[o + 26] = 100; buf[o + 27] = 255;
        buf[o + 28] = 255; buf[o + 29] = 128; buf[o + 30] = 128; buf[o + 31] = 128;
      }
      return buf;
    };
    const b1 = mkSplatBuf(4096); // 131072 B >= WORKER_DECODE_THRESHOLD
    const res1 = await loadSplatSource({ bytes: b1, format: "splat" });
    const spawnsAfterFirst = globalThis.__decodeWorkerSpawns;
    const res2 = await loadSplatSource({ bytes: mkSplatBuf(4096), format: "splat" });
    const spawnsAfterSecond = globalThis.__decodeWorkerSpawns;
    globalThis.Worker = prevWorkerGlobal;
    delete globalThis.__decodeWorkerSpawns;
    check(
      "loadSplatSource falls back synchronously on pre-ready worker.onerror without neutering buffer and caches decodeWorkerBlocked",
      res1.data.count === 4096 && b1.byteLength === 4096 * 32 && spawnsAfterFirst === 1 && res2.data.count === 4096 && spawnsAfterSecond === 1,
      `spawns=${spawnsAfterFirst}->${spawnsAfterSecond}, count=${res1.data.count}`,
    );
    for (const bits of [0x3f808b1f, 0x3f088b1f]) {
      const marker = mkSplatBuf(1);
      new DataView(marker.buffer).setUint32(0, bits, true);
      const explicit = await loadSplatSource({ bytes: marker, format: "splat" });
      const extension = await loadSplatSource({ bytes: marker, url: "file:///scene.splat?v=3" });
      check("valid .splat coordinate sharing a gzip prefix remains readable (" + bits.toString(16) + ")",
        explicit.format === "splat" && extension.format === "splat" && explicit.data.count === 1);
    }
    let rejectedGzip = false;
    try {
      await loadSplatSource({ bytes: new Uint8Array([31, 139, 8, 0, 1, 2, 3, 4]), format: "spz" });
    } catch { rejectedGzip = true; }
    check("truncated SPZ is rejected even with relaxed raw .splat detection", rejectedGzip);
  }
  {
    const { sampledRow, computeBounds } = await loadTsModule("src/viewer/splat/splatData.ts");
    const { loadSplatFile } = await loadTsModule("src/viewer/splat/splatLoader.ts");
    const { loadPly } = await loadTsModule("src/viewer/splat/plyLoader.ts");
    const { loadSpz } = await loadTsModule("src/viewer/splat/spzLoader.ts");
    const count = 32768;
    const budget = { maxPoints: count / 2, maxDegree: 0 };
    const body = new Float32Array(count * 3);
    const rows = new Uint8Array(count * 32);
    const spz = new Uint8Array(16 + count * 20);
    const header = new DataView(spz.buffer);
    [0x5053474e, 3, count].forEach((x, i) => header.setUint32(i * 4, x, true));
    const dataView = new DataView(rows.buffer);
    for (let i = 0; i < count; i++) {
      body[i * 3] = i % 2;
      dataView.setFloat32(i * 32, i % 2, true);
      rows.set([i % 2, 0, 0, 255, 255, 128, 128, 128], i * 32 + 24);
      spz[16 + i * 9] = i % 2;
      spz[16 + count * 9 + i] = 255;
      spz[16 + count * 10 + i * 3] = i % 2;
    }
    const cloud = Buffer.concat([Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${count}\nproperty float x\nproperty float y\nproperty float z\nend_header\n`), Buffer.from(body.buffer)]);
    const tested = [loadSplatFile(rows.buffer, budget), loadPly(cloud, budget), loadSpz(gzipSync(spz), budget)];
    const mix = tested.map((d) => d.centers.reduce((sum, x) => sum + x, 0) / d.count);
    const bounds = computeBounds(body, count);
    check("2:1 phone sampling preserves interleaved surfaces across PLY, SPLAT, gzip SPZ and camera bounds",
      tested.every((d) => d.count === budget.maxPoints) && mix.every((x) => x > 0.47 && x < 0.53) &&
      bounds.center[0] === 0.5 &&
      tested.every((d) => d.centers.every((v, i) => i % 3 || v === sampledRow(i / 3, count, budget.maxPoints) % 2)) &&
      [tested[0], tested[2]].every((d) => d.colors.every((v, i) => i % 4 || v === d.centers[(i / 4) * 3])),
      "fraction retained from odd rows " + mix.join(", "));
    const sample = Array.from({ length: 2999 }, (_, i) => sampledRow(i, 8191, 2999));
    check("uneven sample bins remain deterministic, monotone, distinct and within the source",
      sample.every((x, i) => Number.isInteger(x) && x >= 0 && x < 8191 && (i === 0 || x > sample[i - 1]) && x === sampledRow(i, 8191, 2999)));
  }
  {
    // Exercise real sorting, packing, scene transitions and event handling.
    // Simulate DOM and GL calls only. Pixel checks run separately in Chromium.
    const { ViewerEngine } = await loadTsModule("src/viewer/viewerEngine.ts");
    const draw = [];
    let error = 0, masked = false, failMasked = false, cameraZ = 0, frame;
    const gl = new Proxy({
      NO_ERROR: 0, drawingBufferWidth: 320, drawingBufferHeight: 320,
      getParameter: () => 4096, getExtension: () => null, isContextLost: () => false,
      getError: () => { const result = error; error = 0; return result; },
      getUniformLocation: (_program, name) => name,
      uniformMatrix4fv(name, _transpose, matrix) { if (name === "uView") cameraZ = -matrix[14]; },
      colorMask(on) { masked = !on; },
      drawElementsInstanced() {
        draw.push({ masked, cameraZ });
        if (masked && failMasked) error = 0x0505;
      },
    }, { get: (target, key) => target[key] ?? (() => true) });
    const element = () => Object.assign(new EventTarget(), {
      style: {}, dataset: {}, classList: { add() {}, toggle() {} },
      remove() {}, appendChild() {}, getContext: () => gl, clientWidth: 320, clientHeight: 320,
    });
    const elements = [];
    const globals = {
      window: Object.assign(new EventTarget(), { clearTimeout, setTimeout, devicePixelRatio: 1 }),
      document: Object.assign(new EventTarget(), { hidden: false, createElement: element }),
      matchMedia: () => ({ matches: true }),
      ResizeObserver: class { observe() {} disconnect() {} },
      requestAnimationFrame: (fn) => { frame = fn; return 1; }, cancelAnimationFrame() {},
      Audio: class extends EventTarget {
        constructor() { super(); elements.push(this); }
        pause() {} removeAttribute() {} load() {}
      },
    };
    const old = Object.fromEntries(Object.keys(globals).map((key) => [key, globalThis[key]]));
    Object.assign(globalThis, globals);
    const events = [];
    const engine = new ViewerEngine(element(), {
      onLoaded: (info) => events.push("model-" + info.requestId),
      onFirstFrame: (info) => events.push("frame-" + info.requestId),
      onError: (code, _message, _recoverable, id) => events.push(code + "-" + id),
    });
    const scene = (z, id) => {
      const bytes = new Uint8Array(32);
      new Float32Array(bytes.buffer).set([0, 0, z, 0.08, 0.08, 0.08]);
      bytes.set([100, 100, 100, 255, 255, 128, 128, 128], 24);
      return { requestId: id, coordinateFrame: id, spaceId: "s", splatUrl: id + ".splat",
        splatBytes: bytes, pins: [], ambientAudioUrl: "ambient.m4a",
        initialCamera: { position: [0, 0, z + 3], target: [0, 0, z], up: [0, 1, 0], fov: 50 } };
    };
    try {
      await engine.loadSpace(scene(0, "v1"));
      const noEarlyAudio = elements.length === 0;
      frame(performance.now() + 500);
      await Promise.resolve();
      check("ambient audio starts loading only after a successful first model draw",
        noEarlyAudio && elements.length === 1 && events.join(",") === "model-v1,frame-v1");
      elements[0].dispatchEvent(new Event("error"));
      const resetAudio = !engine.audio.available;
      await engine.loadSpace({ ...scene(0, "v1"), splatBytes: undefined });
      check("failed HTML audio fallback clears availability and allows the same URL to load again",
        resetAudio && elements.length === 2 && engine.audio.available);
      error = 0x0502; // An unrelated error before candidate allocation.
      const next = scene(10, "v2");
      await engine.loadSpace(next, { keepView: true });
      frame(performance.now() + 600);
      check("cross-frame validation uses the new camera even when all new points are behind the old camera",
        draw.some((d) => d.masked && d.cameraZ === 13) && events.at(-1) === "frame-v2" && !masked);
      failMasked = true;
      await engine.loadSpace(scene(20, "v3"), { keepView: true });
      const previousRemains = events.at(-1) === "ERR_LOAD_FAILED-v3" && engine.peekCameraPose().position[2] === 13 && !masked;
      await engine.loadSpace({ ...next, splatBytes: undefined, requestId: "rollback" }, { keepView: true });
      check("failed validation preserves the old camera and a cached restore re-emits model and frame",
        previousRemains && events.slice(-2).join(",") === "model-rollback,frame-rollback");
      await engine.loadSpace({ ...next, splatBytes: undefined, initialCamera: {
        position: [0, 0, 11], target: [0, 0, 12], up: [0, 1, 0], fov: 50,
      } }, { keepView: true });
      engine.resetCamera();
      engine.rig.completeFlight();
      check("resetting the camera also corrects a stored pose facing away from the scene",
        engine.peekCameraPose().target.join(",") === "0,0,10");
    } finally {
      engine.dispose();
      Object.assign(globalThis, old);
    }
  }
  {
    const { pickSplat } = await loadTsModule("src/viewer/picking.ts");
    const { allocSplatData, computeBounds } = await loadTsModule("src/viewer/splat/splatData.ts");
    const d = allocSplatData(1);
    d.centers.set([0, 0, -2]);
    d.rotations[0] = 1;
    d.scales.fill(0.05);
    d.colors[3] = 30;
    d.bounds = computeBounds(d.centers, 1);
    check("isolated low-opacity floater is not a pin surface", !pickSplat(d, [0, 0, 0], [0, 0, -1]));
    const layered = allocSplatData(16384);
    layered.scales.fill(0.08);
    for (let i = 0; i < layered.count; i++) {
      layered.centers[i * 3 + 2] = -2;
      layered.rotations[i * 4] = 1;
      layered.colors[i * 4 + 3] = 126;
    }
    layered.bounds = computeBounds(layered.centers, layered.count);
    const overlap = pickSplat(layered, [0, 0, 0], [0, 0, -1]);
    check("overlapping layers maintain source-order ties and reject a zero-length ray",
      overlap?.splatIndex === 1 && overlap.t === 2 && !pickSplat(layered, [0, 0, 0], [0, 0, 0]));
    const mixed = allocSplatData(2048);
    const reference = [];
    for (let i = 0; i < mixed.count; i++) {
      mixed.centers[i * 3 + 2] = -(1 + ((i * 571) % mixed.count) / 256);
      mixed.scales.fill(0.01 + (i % 5) * 0.1, 3 * i, 3 * i + 3);
      mixed.rotations[i * 4] = 1;
      const byte = (i * 29) % 150;
      mixed.colors[i * 4 + 3] = byte;
      if (byte > 25.5) reference.push({ i, t: -mixed.centers[i * 3 + 2], alpha: byte / 255 });
    }
    mixed.bounds = computeBounds(mixed.centers, mixed.count);
    reference.sort((a, b) => a.t - b.t || a.i - b.i);
    let exact = true;
    for (const near of [0.001, 1.5, 3.71, 6.2, 8.98]) {
      for (const far of [2, 5, 8.99, Infinity]) {
        for (const surfaceAlpha of [0.3, 0.5, 0.8, 0.98]) {
          let through = 1;
          const expected = reference.find((r) => r.t >= near && r.t <= far && (1 - (through *= 1 - r.alpha)) >= surfaceAlpha);
          const hit = pickSplat(mixed, [0, 0, 0], [0, 0, -1], { near, far, surfaceAlpha });
          if (hit?.splatIndex !== expected?.i || (hit && Math.abs(hit.alpha - (1 - through)) > 1e-9)) exact = false;
        }
      }
    }
    check("front-to-back heap matches a full depth sort across overlapping boxes, 80 clipping and opacity cases", exact);
    const { loadSpz } = await loadTsModule("src/viewer/splat/spzLoader.ts");
    const raw = new Uint8Array(16 + 10 * 65);
    const header = new DataView(raw.buffer);
    header.setUint32(0, 0x5053474e, true);
    header.setUint32(4, 3, true);
    header.setUint32(8, 10, true);
    raw[12] = 3;
    raw[13] = 12;
    raw.fill(128, 16);
    const small = loadSpz(raw, { maxPoints: 5, maxDegree: 1 });
    check(
      "mobile SPZ limits apply before output allocation",
      small.count === 5 && small.shDegree === 1 && small.sh.length === 45,
    );
    for (const version of [2, 3])
      for (const degree of [0, 1, 2, 3]) {
        const count = 8191;
        const size = 16 + count * (16 + (version === 2 ? 3 : 4) + 3 * ((degree + 1) ** 2 - 1));
        const input = new Uint8Array(size);
        const head = new DataView(input.buffer);
        [0x5053474e, version, count].forEach((x, i) => head.setUint32(i * 4, x, true));
        input[12] = degree;
        input[13] = 12;
        let state = 7;
        for (let i = 16; i < input.length; i++) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          input[i] = state >>> 24;
        }
        input.fill(200, 16 + 9 * count, 16 + 10 * count);
        const limit = { maxPoints: 2999, maxDegree: 1 };
        const expected = loadSpz(input, limit);
        const actual = loadSpz(gzipSync(input), limit);
        const equal = ["centers", "rotations", "colors", "scales", "sh"].every((k) =>
          expected[k]
            ? actual[k]?.length === expected[k].length && expected[k].every((v, i) => actual[k][i] === v)
            : !actual[k],
        );
        check("streaming SPZ v" + version + " SH" + degree + " preserves sampled rows at plane boundaries", equal);
      }
  }
  {
    const { reconstructionDraft } = await loadTsModule("src/console/components/ReconstructDrawer.tsx");
    const { engineLabel, reconstructionEngines, visibleEngines } = await loadTsModule("src/console/format.ts");
    const { mergeEngines } = await loadTsModule("src/console/useWorker.ts");
    check("phone models are labelled as phone-generated and never advertised as a worker action",
      engineLabel("device") === "手机生成" &&
      mergeEngines(["device", "mock", "unknown"], ["brush", "device"]).join(",") === "mock,brush" &&
      visibleEngines(["device"]).length === 0 &&
      reconstructionEngines("device", ["mock"]).length === 0 &&
      reconstructionEngines("device", ["device", "mock", "brush", "gsplat"]).join(",") === "brush,gsplat" &&
      reconstructionEngines("mock", ["mock"]).join(",") === "mock");
    const presets = { brush: { high: { target_frames: 120, max_splats: 800000, iterations: 12000,
      max_image_edge: 1600, sh_degree: 3 } } };
    const edits = { itersText: "13000" };
    const draft = reconstructionDraft("brush", "high", presets, edits);
    const polled = reconstructionDraft("brush", "high", structuredClone(presets), edits);
    const modified = structuredClone(presets);
    modified.brush.high.target_frames = 135;
    const refreshed = reconstructionDraft("brush", "high", modified, edits);
    const expected = JSON.stringify({ engine: "brush", preset: "high", iterations: 13000 });
    check("high quality edits keep the baseline across polling and send only changed fields",
      [draft, polled, refreshed].every(d => d.custom && JSON.stringify(d.request) === expected) &&
      refreshed.frames === 135 && refreshed.itersText === "13000" && refreshed.splats === 800000);
    check("unchanged, partial and cloud drafts preserve their own preset values",
      !reconstructionDraft("brush", "high", presets, { itersText: "12000" }).custom &&
      reconstructionDraft("brush", "high", presets, { itersText: "" }).itersText === "" &&
      JSON.stringify(reconstructionDraft("gsplat", "high", undefined, { frames: 140, splats: 1000000 }).request) ===
        JSON.stringify({ engine: "gsplat", preset: "high", target_frames: 140 }));
  }
  {
    const { resumeKey, ChunkedUpload, uploadConfirmation, probeVideoDuration } = await loadTsModule("src/api/uploader.ts");
    const file = new File(["desk"], "desk.mp4", { lastModified: 100 });
    const prevDoc = globalThis.document, prevWin = globalThis.window;
    try {
      const video = {
        duration: 180.01, load() {}, removeAttribute() {},
        set src(_url) { this.onloadedmetadata(); },
      };
      globalThis.document = { createElement: () => video };
      globalThis.window = { setTimeout, clearTimeout };
      check("duration preflight never rounds an overlong video into the 180 second allowance",
        await probeVideoDuration(file) === 180.01);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
    const key = await resumeKey("node", file, { engine: "brush" });
    check(
      "resume fingerprint binds node and engine",
      key !== (await resumeKey("other", file, { engine: "brush" })) &&
        key !== (await resumeKey("node", file, { engine: "gsplat" })),
    );
    const prev = globalThis.window;
    const memory = new Map([[key, "upl_old"]]);
    globalThis.window = { localStorage: {
      getItem: (k) => memory.get(k), setItem: (k, id) => memory.set(k, id), removeItem: (k) => memory.delete(k),
    } };
    const digest = createHash("sha256").update("desk").digest("hex");
    const api = {
      baseUrl: "test",
      nodeId: "node",
      uploadStatus: async () => ({
        upload_id: "upl_old",
        status: "completed",
        total_size: 4,
        chunk_size: 1024,
        total_chunks: 1,
        received_chunks: [0],
      }),
      uploadComplete: async () => { throw new Error("a confirmed session should only read the receipt"); },
      uploadReceipt: async (id) => ({
        archived: true,
        upload_id: id,
        sha256: digest,
        space_id: "s",
        job_id: "correct",
      }),
    };
    const done = await new ChunkedUpload(api, file, { engine: "brush" }, () => {}).start();
    check("resumed committed web upload replays receipt", done.job_id === "correct" && !memory.size);
    const confirmation = (status, engine = "brush") => uploadConfirmation({ ...done, status }, engine);
    check("upload confirmations distinguish queued, running, published, demo and recoverable originals",
      confirmation("QUEUED").message.includes("排队") && confirmation("TRAINING").message.includes("进行中") &&
      confirmation("COMPLETED").message.includes("已发布") && confirmation("COMPLETED", "mock").message.includes("演示") &&
      ["FAILED", "CANCELLED", "RECOVERY_REQUIRED"].every(status => {
        const info = confirmation(status);
        return info.warning && info.message.includes("待恢复原片") && !info.message.includes("排队");
      }) && confirmation(undefined).warning);
    memory.set(key, "upl_old");
    const complete = api.uploadReceipt;
    api.uploadReceipt = async (...args) => ({ ...await complete(...args), status: "RECOVERY_REQUIRED" });
    let recovered;
    const saved = await new ChunkedUpload(api, file, { engine: "brush" }, p => { recovered = p; }).start();
    check("a saved original without a job does not cause a duplicate upload or queue claim",
      saved.status === "RECOVERY_REQUIRED" && recovered.phase === "done" &&
      recovered.message.includes("待恢复原片") && !memory.size);
    for (const invalid of [
      { archived: false },
      { sha256: "different" },
      { upload_id: "different" },
      { job_id: "" },
    ]) {
      memory.set(key, "upl_old");
      api.uploadReceipt = async (id) => ({
        archived: true,
        upload_id: id,
        sha256: digest,
        space_id: "s",
        job_id: "correct",
        ...invalid,
      });
      let phase = "";
      await new ChunkedUpload(api, file, { engine: "brush" }, (p) => (phase = p.phase)).start().catch(() => {});
      check(
        "invalid acknowledgement keeps resume state " + Object.keys(invalid)[0],
        phase === "error" && memory.has(key),
      );
    }
    const opened = {
      ...api,
      uploadInit: async () => ({ upload_id: "upl_live", chunk_size: 1024, total_chunks: 1, received_chunks: [], warnings: [] }),
      uploadChunk: async () => ({ received_chunks: [0] }),
      uploadComplete: async id => ({ ...await complete(id), status: "QUEUED" }),
    };
    for (const [explicit, switchNode] of [[true,false], [false,false], [true,true]]) {
      memory.clear();
      let cancelled = 0;
      const temp = { ...opened, cancelUpload: async id => { cancelled++; return { cancelled:true, upload_id:id }; } };
      const transfer = new ChunkedUpload(temp, file, { engine: "brush" }, p => {
        if (p.phase === "uploading") {
          if (switchNode) temp.nodeId = "different";
          transfer.cancel(explicit);
        }
      });
      await transfer.start().catch(() => {});
      const discarded = explicit && !switchNode;
      check("only explicit cancellation of this node frees unfinished chunks " + JSON.stringify({ explicit, switchNode }),
        discarded ? cancelled === 1 && !memory.size : cancelled === 0 && memory.get(key) === "upl_live");
    }
    memory.set(key, "upl_old");
    const wrongSession = { ...api, uploadStatus: async () => ({ ...await api.uploadStatus(), upload_id: "other" }) };
    const wrong = await new ChunkedUpload(wrongSession, file, { engine: "brush" }, () => {}).start().catch(e => e);
    check("a mismatched status response cannot redirect or discard a resumed upload",
      wrong instanceof Error && wrong.message.includes("上传会话") && memory.get(key) === "upl_old");
    memory.clear();
    globalThis.window.localStorage.setItem = () => { throw Error("quota"); };
    const live = await new ChunkedUpload(opened, file, { engine: "brush" }, () => {}).start();
    check("a full web storage quota does not interrupt an in-memory upload",
      live.archived && live.upload_id === "upl_live" && live.sha256 === digest);
    globalThis.window = prev;
  }
} finally {
  for (const f of tmpFiles) {
    try {
      rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\nUnit checks: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
