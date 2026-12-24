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

    // Dangling chars rejected by finish()
    r.start(4);
    r.push("AAA");
    let threw = false;
    try {
      r.finish();
    } catch {
      threw = true;
    }
    check("ChunkedReceiver.finish() rejects dangling incomplete base64 chars", threw);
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
    const initial = new Float32Array(count);
    const applied = [];
    const sorter = new SplatSorter(centers, count, null, initial, (_idx, vis) => applied.push(vis));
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

    sorter.dispose();
    delete globalThis.__lastFakeWorker;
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
