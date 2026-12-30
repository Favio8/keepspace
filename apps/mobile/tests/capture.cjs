/** No device or network access. Exercise the real TypeScript services with in-memory media/SQLite. */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { DatabaseSync } = require("node:sqlite");

const modules = new Map();
function load(name, deps = {}) {
  if (!modules.has(name)) {
    const input = fs.readFileSync(path.join(__dirname, "../src", name + ".ts"), "utf8");
    const output = ts.transpileModule(input, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    modules.set(name, new Function("require", "exports", output.outputText));
  }
  const exports = {};
  modules.get(name)((id) => deps[id] || {}, exports);
  return exports;
}

function box(name, payload, large = false) {
  const out = Buffer.alloc(payload.length + (large ? 16 : 8));
  out.writeUInt32BE(large ? 1 : out.length, 0);
  out.write(name, 4, 4, "ascii");
  if (large) out.writeBigUInt64BE(BigInt(out.length), 8);
  payload.copy(out, large ? 16 : 8);
  return out;
}

const movieDate = new Date("2024-03-24T08:12:34Z");
function movie({ durationMs = 32123, audio = true, large = false, data = 64 } = {}) {
  const mvhd = Buffer.alloc(large ? 32 : 20);
  const timestamp = Math.floor(movieDate.getTime() / 1000) + 2082844800;
  if (large) {
    mvhd[0] = 1;
    mvhd.writeBigUInt64BE(BigInt(timestamp), 4);
    mvhd.writeUInt32BE(1000, 20);
    mvhd.writeBigUInt64BE(BigInt(durationMs), 24);
  } else {
    mvhd.writeUInt32BE(timestamp, 4);
    mvhd.writeUInt32BE(1000, 12);
    mvhd.writeUInt32BE(durationMs, 16);
  }
  const track = kind => box("trak", box("mdia", box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from(kind)]))));
  return Buffer.concat([
    box("ftyp", Buffer.from("isom")),
    box("mdat", Buffer.alloc(data, 7), large),
    box("moov", Buffer.concat([box("mvhd", mvhd), track("vide"), ...(audio ? [track("soun")] : [])]), large),
  ]);
}

const DIR = "file:///app/documents/";
const CACHE = "file:///app/cache/";
const SOURCE = CACHE + "Camera/2f920155-ea04-4324-93ad-7fa148e0cbc8.mp4";
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const task = queue => queue.uploadStore.get().tasks[0];
const controls = { nodeId: "my-device", engine: "brush" };
const capture = { sourceUri: SOURCE, extractAudio: true, durationSec: 12, capturedAt: "2026-10-01T11:10:09+08:00" };

async function settled(queue) {
  // Wait on observable changes instead of relying on arbitrary timing.
  if (!queue.uploadStore.get().activeId) return;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { off(); reject(new Error("upload did not settle")); }, 5000);
    const off = queue.uploadStore.subscribe(() => {
      if (!queue.uploadStore.get().activeId) {
        off();
        clearTimeout(timeout);
        resolve();
      }
    });
  });
}

async function fixture(t, options = {}) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const db = {
    execAsync: async s => sql.exec(s),
    getFirstAsync: async (s, ...args) => sql.prepare(s).get(...args.flat()),
    getAllAsync: async (s, ...args) => sql.prepare(s).all(...args.flat()),
    runAsync: async (s, ...args) => sql.prepare(s).run(...args.flat()),
    withExclusiveTransactionAsync: async fn => {
      sql.exec("BEGIN");
      try { await fn(db); sql.exec("COMMIT"); }
      catch (err) { sql.exec("ROLLBACK"); throw err; }
    },
  };
  const paths = new Map([[SOURCE, movie(options)]]);
  const events = [];
  let readBytes = 0;
  const disk = {
    documentDirectory: DIR,
    cacheDirectory: CACHE,
    EncodingType: { Base64: "base64" },
    getInfoAsync: async uri => ({
      exists: paths.has(uri) || uri.endsWith("/"),
      size: paths.get(uri)?.length, isDirectory: uri.endsWith("/"), modificationTime: Date.now() / 1000,
    }),
    makeDirectoryAsync: async () => {},
    readDirectoryAsync: async dir => [...paths.keys()].filter(x => x.startsWith(dir)).map(x => x.slice(dir.length)),
    readAsStringAsync: async (uri, { position, length }) => {
      readBytes += length;
      return paths.get(uri).subarray(position, position + length).toString("base64");
    },
    deleteAsync: async uri => paths.delete(uri),
    copyAsync: async ({ from, to }) => {
      if (!paths.has(from)) throw Error("missing source");
      paths.set(to, paths.get(from));
    },
    moveAsync: async args => { await disk.copyAsync(args); paths.delete(args.from); },
  };
  let seq = 0;
  const api = load("services/apiClient");
  const store = load("state/store");
  const pairing = { node_id: controls.nodeId, available_engines: ["brush", "gsplat", "mock"] };
  const files = [];
  const client = {
    nodeId: controls.nodeId,
    pairingInfo: async () => { events.push("preflight"); return pairing; },
    initUpload: async input => {
      events.push("upload.init");
      files.push(input);
      return { upload_id: "upload-1", chunk_size: input.chunk_size, total_chunks: 1, received_chunks: [], warnings: [] };
    },
    uploadChunk: async (id, index, data, checksum) => {
      events.push("upload.chunk");
      assert.equal(sha(data), checksum);
      return { upload_id: id, index, received_chunks: [index], total_chunks: 1 };
    },
    completeUpload: async (id, digest) => {
      events.push("upload.complete");
      return { upload_id: id, archived: true, job_id: "original", space_id: "model", sha256: digest, status: "QUEUED" };
    },
    localId: sid => client.nodeId + "~" + sid,
  };
  const node = {
    nodeStore: store.createStore({ activeKind: "usb", pairing }),
    prefsStore: store.createStore({ wifiOnlyUpload: true }),
    isOnline: () => true,
    getClient: () => client,
    isOnHomeNetwork: () => true,
    onNodeHealthy() {}, onNodeOnline() {}, onNodeUnpair() {}, checkNode: async () => {},
  };
  let network;
  const deps = {
    "expo-file-system": disk,
    "expo-keep-awake": { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} },
    "expo-crypto": { CryptoDigestAlgorithm: { SHA256: "sha256" }, digest: async (alg, data) => crypto.createHash(alg).update(data).digest() },
    "@react-native-community/netinfo": { default: { addEventListener: f => { network = f; } } },
    "../state/store": store, "../utils/format": load("utils/format"), "../types/contracts": load("types/contracts"),
    "../utils/ids": { uuid: () => "capture-" + ++seq, randomId: () => "random-" + ++seq },
    "./apiClient": api, "./nodeService": node, "../utils/base64": load("utils/base64"), "../utils/sha256": load("utils/sha256"),
  };
  const meta = load("utils/videoMetadata", { "expo-file-system": disk, "./base64": deps["../utils/base64"] });
  const database = load("storage/database", { ...deps, "expo-sqlite": { openDatabaseAsync: async () => db } });
  await database.getDb();
  Object.assign(deps, { "../storage/database": database, "../utils/videoMetadata": meta });
  const storage = load("services/captureStorage", deps);
  const open = () => load("services/uploadQueue", { ...deps, "./captureStorage": storage });
  const queue = open();
  await queue.initUploadQueue();
  return {
    queue, open, storage, database, client, node, pairing, files, api, events, disk, paths, meta,
    readBytes: () => readBytes, network: opts => network(opts),
  };
}

test("ISO media probe seeks across mdat, reads both time formats and identifies silent video", async (t) => {
  const { paths, meta, readBytes } = await fixture(t);
  for (const large of [false, true]) {
    const data = movie({ large, audio: !large, data: 3 * 1024 * 1024, durationMs: 180001 });
    paths.set(SOURCE, data);
    assert.deepEqual(await meta.readVideoMetadata(SOURCE, data.length), {
      durationSec: 180.001, recordedAt: movieDate, hasAudio: !large,
    });
  }
  assert.ok(readBytes() < 20000);
  const malformed = Buffer.alloc(96);
  malformed.writeUInt32BE(1, 0);
  malformed.write("moov", 4);
  malformed.writeBigUInt64BE(0xffffffffffffffffn, 8);
  paths.set(SOURCE, malformed);
  assert.deepEqual(await meta.readVideoMetadata(SOURCE, malformed.length), {});
});

test("two stop callbacks create one local original with media duration, and opening the app never uploads it", async (t) => {
  const { queue, paths, open, events, database } = await fixture(t, { audio: false });
  const [first, second] = await Promise.all([queue.enqueueCapture(capture), queue.enqueueCapture(capture)]);
  assert.equal(first.id, second.id);
  assert.equal(first.status, "local");
  assert.equal(first.extractAudio, false);
  assert.equal(first.durationSec, 32.123);
  assert.ok(!first.title.includes("地点"));
  assert.equal(first.engine, null);
  assert.equal(first.nodeId, null);
  assert.ok(paths.has(first.fileUri) && !paths.has(SOURCE));
  assert.deepEqual(await database.temporaryTakes(), []);
  const reopened = open();
  await reopened.initUploadQueue();
  await reopened.pump();
  assert.equal(reopened.uploadStore.get().tasks.length, 1);
  assert.equal(task(reopened).status, "local");
  assert.deepEqual(events, []);
});

test("process death after native finalization recovers only the new movie from this take", async (t) => {
  const { storage, paths, open, events } = await fixture(t);
  const old = CACHE + "Camera/dd25d612-e32a-4edf-ac6c-3e40f8cb900e.mp4";
  paths.set(old, movie());
  paths.delete(SOURCE);
  const at = new Date();
  await storage.beginCameraTake(at, false);
  paths.set(SOURCE, movie());
  const reopened = open();
  await reopened.initUploadQueue();
  assert.equal(reopened.uploadStore.get().tasks.length, 1);
  assert.equal(task(reopened).extractAudio, false);
  assert.equal(task(reopened).status, "local");
  assert.ok(paths.has(old));
  assert.deepEqual(events, []);
});

test("a move followed by interrupted SQLite insertion retains title, audio and timestamp on restart", async (t) => {
  const { queue, open, database, storage, paths } = await fixture(t);
  const insert = database.insertUploadTask;
  database.insertUploadTask = async () => { throw Error("disk full"); };
  await assert.rejects(queue.enqueueCapture({ ...capture, title: "搬家前一天" }), e => {
    assert.ok(e instanceof storage.CaptureSaveError && paths.has(e.take.sourceUri));
    return true;
  });
  assert.equal((await database.temporaryTakes()).length, 1);
  database.insertUploadTask = insert;
  const reopened = open();
  await reopened.initUploadQueue();
  const recovered = task(reopened);
  assert.equal(recovered.title, "搬家前一天");
  assert.equal(recovered.capturedAt, capture.capturedAt);
  assert.equal(recovered.extractAudio, true);
  assert.equal(recovered.status, "local");
  assert.equal(reopened.uploadStore.get().tasks.length, 1);
  assert.deepEqual(await database.temporaryTakes(), []);
});

test("a full disk removes only its own partial copy, leaving an exportable take that can be saved later", async (t) => {
  const { queue, disk, paths, storage } = await fixture(t);
  const saved = { moveAsync: disk.moveAsync, copyAsync: disk.copyAsync };
  const unknown = storage.CAPTURE_DIR + "someone-else.mp4.part";
  paths.set(unknown, Buffer.alloc(66));
  disk.moveAsync = async () => { throw Error("busy"); };
  disk.copyAsync = async ({ to }) => { paths.set(to, Buffer.alloc(8)); throw Error("full"); };
  const temp = await queue.enqueueCapture(capture);
  assert.equal(temp.status, "retained");
  assert.equal(temp.fileUri, SOURCE);
  assert.deepEqual([...paths.keys()].sort(), [unknown, SOURCE].sort());
  Object.assign(disk, saved);
  await queue.retryStoreCapture(temp.id);
  assert.equal(task(queue).id, temp.id);
  assert.equal(task(queue).status, "local");
  assert.ok(storage.isStoredCapture(task(queue).fileUri));
  assert.ok(paths.has(task(queue).fileUri));
  assert.ok(paths.has(unknown));
});

test("editing a local take writes metadata and never schedules an upload", async (t) => {
  const { queue, database, events } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  await queue.editCapture(local.id, {
    title: "  My room ", location: { name: "Desk", lat: 1, lng: 2 }, extractAudio: false, preset: "high",
  });
  const read = await database.getUploadTask(local.id);
  assert.equal(read.title, "My room");
  assert.deepEqual(read.location, { name: "Desk", lat: 1, lng: 2 });
  assert.equal(read.extractAudio, false);
  assert.equal(read.preset, "high");
  await queue.pump();
  assert.equal(read.status, "local");
  assert.deepEqual(events, []);
});

test("a mock-only node, ambiguous engine and unconfirmed cloud cannot receive private originals", async (t) => {
  const { queue, pairing, events, paths } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  assert.deepEqual(queue.availableEngines(null, controls.nodeId), []);
  assert.deepEqual(queue.availableEngines(pairing, "someone-else"), []);
  assert.deepEqual(queue.availableEngines({ ...pairing, cloud_cleanup_pending: true }, controls.nodeId), ["brush"]);
  await assert.rejects(queue.submitCapture(local.id, { ...controls, engine: "gsplat" }), /确认/);
  await assert.rejects(queue.submitCapture(local.id, { ...controls, engine: "mock" }), /演示/);
  assert.deepEqual(events, []);
  pairing.available_engines = ["mock"];
  await queue.submitCapture(local.id, controls);
  await settled(queue);
  assert.deepEqual(events, ["preflight"]);
  assert.equal(task(queue).status, "failed");
  assert.ok(paths.has(local.fileUri));
});

test("duration limit is enforced from the movie, including a one-millisecond tail", async (t) => {
  const { queue, events, storage } = await fixture(t, { durationMs: 180001 });
  const local = await queue.enqueueCapture(capture);
  assert.equal(local.durationSec, 180.001);
  assert.equal(storage.captureLimit({ durationSec: 180, totalSize: 2 ** 31 }), null);
  assert.match(storage.captureLimit({ durationSec: 180, totalSize: 2 ** 31 + 1 }), /2 GiB/);
  await assert.rejects(queue.submitCapture(local.id, controls), /3 分钟/);
  assert.deepEqual(events, []);
});

test("upload runs only after explicit selection, and real proof never deletes the source", async (t) => {
  const { queue, client, events, paths, files, database } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  const arrivals = [];
  queue.onUploadArchived(item => arrivals.push(item.jobId));
  await queue.submitCapture(local.id, controls);
  await settled(queue);
  assert.deepEqual(events, ["preflight", "upload.init", "upload.chunk", "upload.complete"]);
  assert.equal(files[0].engine, "brush");
  assert.equal(files[0].include_embedded_location, false);
  assert.equal(files[0].duration_sec, 32.123);
  assert.deepEqual(arrivals, ["original"]);
  const proof = {
    engine: "brush", model_sha256: "model", space_id: "model",
    raw_sha256: sha(paths.get(local.fileUri)), capture_id: "original", publication: "final", completed_job_id: "original",
  };
  client.cacheProof = async () => proof;
  await queue.releaseTasksForSpace(client, "model");
  assert.equal(task(queue).status, "archived");
  assert.equal((await database.getUploadTask(local.id)).status, "archived");
  assert.ok(paths.has(local.fileUri));
  client.getSpace = async () => ({ ...proof, capture_id: "original" });
  client.reconstruct = async () => ({ space_id: "model", job_id: "second" });
  await queue.submitCapture(local.id, controls);
  assert.equal(task(queue).captureId, "original");
  assert.equal(task(queue).jobId, "second");
  await assert.rejects(queue.releaseTasksForSpace(client, "model"), /尚未确认/);
  proof.completed_job_id = null;
  await assert.rejects(queue.releaseTasksForSpace(client, "model"), /尚未确认/);
  proof.completed_job_id = "second";
  proof.partial = true;
  await queue.releaseTasksForSpace(client, "model");
  assert.equal(task(queue).status, "archived");
  assert.match(task(queue).error, /部分/);
  assert.deepEqual(arrivals, ["original", "second"]);
  assert.ok(paths.has(local.fileUri));
});

test("receipt replay hashes missing local digest without resending bytes; retry uses capture ID rather than current job", async (t) => {
  const { queue, api, client, paths, events } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  queue.uploadStore.set({ tasks: [{ ...local, nodeId: client.nodeId, status: "completing", uploadId: "u1", engine: "brush" }] });
  client.uploadStatus = async () => ({ upload_id: "u1", status: "completed", total_size: local.totalSize, received_chunks: [] });
  client.completeUpload = async (id, digest) => {
    assert.equal(digest, sha(paths.get(local.fileUri)));
    return {
      upload_id: id, archived: true, job_id: "primary", active_job_id: "broken",
      space_id: "model", sha256: digest, status: "RECOVERY_REQUIRED",
    };
  };
  await queue.pump();
  assert.equal(task(queue).status, "retained");
  assert.equal(task(queue).jobId, "broken");
  assert.equal(task(queue).captureId, "primary");
  assert.deepEqual(events, []);
  client.getSpace = async () => { throw new api.ApiError(404, "ERR_NOT_FOUND", "unknown"); };
  client.retryCapture = async (id, args) => {
    assert.equal(id, "primary");
    assert.deepEqual(args, { engine: "brush", preset: "balanced" });
    return { space_id: "model", job_id: "next" };
  };
  await queue.submitCapture(local.id, controls);
  assert.equal(task(queue).captureId, "primary");
  assert.equal(task(queue).jobId, "next");
  assert.equal(task(queue).status, "completed");
  assert.ok(paths.has(local.fileUri));
  assert.deepEqual(events, ["preflight"]);
});

test("a missing server archive cannot turn an unavailable receipt into success or lose the phone original", async (t) => {
  const { queue, paths, client } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  client.completeUpload = async (id, digest) => ({
    upload_id: id, archived: false, job_id: "primary", space_id: "model", sha256: digest, status: "UNAVAILABLE",
  });
  await queue.submitCapture(local.id, controls);
  await settled(queue);
  assert.equal(task(queue).status, "retained");
  assert.match(task(queue).error, /重新上传/);
  assert.ok(paths.has(local.fileUri));
});

test("a reboot cannot continue an unconfirmed paid GPU request, and old unbound tasks stay local", async (t) => {
  const { queue, open, database, events } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  await database.updateUploadTask(local.id, { status: "pending", engine: "brush", nodeId: null });
  const legacy = open();
  await legacy.initUploadQueue();
  await legacy.pump();
  assert.equal(task(legacy).status, "local");
  assert.equal(task(legacy).engine, null);
  await database.updateUploadTask(local.id, { status: "pending", engine: "gsplat", nodeId: controls.nodeId });
  const reopened = open();
  await reopened.initUploadQueue();
  await reopened.pump();
  assert.equal(task(reopened).status, "paused");
  assert.equal(task(reopened).error, queue.MANUAL_PAUSE);
  await assert.rejects(reopened.resumeTask(local.id), /确认/);
  assert.deepEqual(events, []);
});

test("a network hold is explicit; switching computers and cancelling never delete the original", async (t) => {
  const { queue, node, client, pairing, paths, events } = await fixture(t);
  node.nodeStore.set({ activeKind: "lan" });
  const local = await queue.enqueueCapture(capture);
  await queue.submitCapture(local.id, controls);
  await settled(queue);
  assert.equal(task(queue).error, queue.REMOTE_HOLD);
  client.nodeId = "second";
  pairing.node_id = "second";
  await assert.rejects(queue.submitCapture(local.id, { ...controls, nodeId: "second" }), /另一台电脑/);
  await queue.submitCapture(local.id, { ...controls, nodeId: "second", replaceNode: true });
  await settled(queue);
  assert.equal(task(queue).nodeId, "second");
  assert.equal(task(queue).uploadId, null);
  assert.deepEqual(events, []);
  await queue.cancelTask(local.id);
  assert.equal(task(queue).nodeId, null);
  assert.equal(task(queue).status, "local");
  assert.ok(paths.has(local.fileUri));
  await queue.removeTask(local.id);
  assert.equal(queue.uploadStore.get().tasks.length, 0);
  assert.equal(paths.has(local.fileUri), false);
});

test("cancel and remove reclaim only uncommitted chunks on the originating online node", async t => {
  const { queue, node, client, database, paths, events, api } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  const paused = { ...local, status: "paused", engine: "brush", uploadId: "upl_first", nodeId: client.nodeId };
  const use = value => queue.uploadStore.set({ tasks: [value] });
  client.cancelUpload = async uid => { events.push(uid); return { cancelled: true, cleaned: true, upload_id: uid }; };
  use(paused);
  await queue.cancelTask(local.id);
  assert.deepEqual(events, ["upl_first"]);
  assert.equal(task(queue).status, "local");
  assert.equal((await database.getUploadTask(local.id)).uploadId, null);
  assert.ok(paths.has(local.fileUri));
  for (const nodeId of [null, "another-device"]) {
    use({ ...paused, nodeId });
    await queue.cancelTask(local.id);
  }
  node.isOnline = () => false;
  use(paused);
  await queue.cancelTask(local.id);
  node.isOnline = () => true;
  for (const status of ["retained", "completed", "archived"]) {
    use({ ...paused, jobId: "job_real", status });
    await assert.rejects(queue.cancelTask(local.id), /已提交/);
  }
  assert.deepEqual(events, ["upl_first"]);
  client.cancelUpload = async () => { throw new api.ApiError(409, "ERR_SPACE_BUSY", "committed"); };
  use(paused);
  await assert.rejects(queue.removeTask(local.id), /归档/);
  assert.ok(paths.has(local.fileUri));
  client.cancelUpload = async uid => { events.push(uid); throw new api.ApiError(405, "OLD", "unsupported"); };
  use({ ...paused, status: "failed", uploadId: "upl_old" });
  await queue.removeTask(local.id);
  assert.deepEqual(events, ["upl_first", "upl_old"]);
  assert.equal(await database.getUploadTask(local.id), null);
});

test("legacy ownership requires a read-only exact receipt and never posts bytes or schedules compute", async t => {
  const { queue, database, paths, node, client, events, api } = await fixture(t);
  const local = await queue.enqueueCapture(capture);
  const legacy = {
    ...local, status: "completed", jobId: "job_01", uploadId: "upl_old", spaceId: "space",
    sha256: sha(paths.get(local.fileUri)), engine: "brush", nodeId: null,
  };
  queue.uploadStore.set({ tasks: [legacy] });
  const proof = {
    archived: true, status: "TRAINING", upload_id: legacy.uploadId, job_id: legacy.jobId,
    active_job_id: "job_retry", space_id: legacy.spaceId, sha256: legacy.sha256,
  };
  await assert.rejects(queue.submitCapture(local.id, controls), /另一台电脑/);
  client.uploadReceipt = async () => { throw new api.ApiError(404, "ERR_NOT_FOUND", "unknown"); };
  await queue.reconcileLegacyUploads();
  for (const mismatch of [
    { archived: false }, { status: "UNAVAILABLE" }, { upload_id: "other" }, { space_id: "wrong" },
    { job_id: "someone-else" }, { sha256: "wrong" },
  ]) {
    client.uploadReceipt = async () => ({ ...proof, ...mismatch });
    await queue.reconcileLegacyUploads();
    assert.equal(task(queue), legacy);
  }
  client.uploadReceipt = async () => { client.nodeId = "different"; return proof; };
  await queue.reconcileLegacyUploads();
  assert.equal(task(queue).nodeId, null);
  client.nodeId = controls.nodeId;
  const checked = [];
  const archived = [];
  queue.onUploadArchived(record => archived.push(record.jobId));
  client.uploadReceipt = async id => { checked.push(id); return proof; };
  node.isOnline = () => false;
  await queue.reconcileLegacyUploads();
  assert.deepEqual(checked, []);
  node.isOnline = () => true;
  await Promise.all([queue.reconcileLegacyUploads(), queue.reconcileLegacyUploads()]);
  assert.deepEqual(checked, ["upl_old"]);
  assert.deepEqual(archived, ["job_retry"]);
  assert.equal(task(queue).jobId, "job_retry");
  assert.equal(task(queue).captureId, legacy.jobId);
  assert.equal(task(queue).nodeId, controls.nodeId);
  assert.equal((await database.getUploadTask(local.id)).nodeId, controls.nodeId);
  assert.equal(task(queue).status, "completed");
  assert.ok(paths.has(local.fileUri));
  assert.deepEqual(events, []);
});

test("interrupted legacy submissions reattach as retained without enrolling unsubmitted originals", async t => {
  const { queue, paths, client, events } = await fixture(t);
  const original = await queue.enqueueCapture(capture);
  const received = {
    ...original, status: "completed", jobId: "capture1", uploadId: "upl_42", spaceId: "s",
    sha256: sha(paths.get(original.fileUri)),
  };
  queue.uploadStore.set({ tasks: [received, { ...received, id: "new", status: "local" }] });
  client.uploadReceipt = async id => {
    events.push(id);
    return {
      archived: true, status: "RECOVERY_REQUIRED", upload_id: id, job_id: received.jobId,
      space_id: received.spaceId, sha256: received.sha256,
    };
  };
  await queue.reconcileLegacyUploads();
  await queue.pump();
  assert.deepEqual(events, ["upl_42"]);
  assert.equal(task(queue).status, "retained");
  assert.equal(queue.uploadStore.get().tasks[1].nodeId, null);
  assert.ok(paths.has(original.fileUri));
});

test("import MOV through system picker, retain date and never remove a file owned by the user", async (t) => {
  const { queue, database, paths, events } = await fixture(t);
  const pickerPath = "file:///external/album/chair.mp4";
  const bytes = movie({ large: true });
  paths.set(pickerPath, bytes);
  const picked = { canceled: false, assets: [{ type: "video", fileName: "chair.MOV", uri: pickerPath, duration: 32000, mimeType: "video/quicktime" }] };
  const picker = {
    UIImagePickerPreferredAssetRepresentationMode: { Current: "current" },
    VideoExportPreset: { Passthrough: 0 },
    launchImageLibraryAsync: async opts => { assert.deepEqual(opts.mediaTypes, ["videos"]); return picked; },
  };
  const importer = load("services/importVideo", {
    "expo-image-picker": picker, "react-native": { Platform: { OS: "android" } },
    "../storage/database": database, "./uploadQueue": queue,
  });
  const result = await importer.importVideo();
  assert.equal(result.filename, "capture.mov");
  assert.ok(result.fileUri.endsWith(".mov"));
  assert.equal(Date.parse(result.capturedAt), movieDate.getTime());
  assert.equal(result.durationSec, 32.123);
  assert.equal(result.status, "local");
  assert.deepEqual(paths.get(pickerPath), bytes);
  await queue.removeTask(result.id);
  assert.deepEqual(paths.get(pickerPath), bytes);
  assert.deepEqual(events, []);
  assert.equal(await importer.recoverPendingVideoImport(), null);
  for (const response of [picked, [picked], null]) {
    await database.setSetting("pending-video-picker", String(Date.now()));
    picker.getPendingResultAsync = async () => response;
    const rescued = await importer.recoverPendingVideoImport();
    if (response) assert.equal(rescued.status, "local");
    else assert.equal(rescued, null);
  }
});

test("a stale or inaccurate location fix is never silently attached", () => {
  const { recentPosition } = load("services/captureLocation");
  const now = Date.now();
  const position = { timestamp: now - 10000, coords: { latitude: 48.26440011, longitude: 7.99501112, accuracy: 15 } };
  assert.deepEqual(recentPosition(position, now), { lat: 48.2644, lng: 7.995011 });
  assert.equal(recentPosition({ ...position, timestamp: now - 61000 }, now), null);
  assert.equal(recentPosition({ ...position, coords: { ...position.coords, accuracy: 500 } }, now), null);
  assert.equal(recentPosition({ ...position, coords: { ...position.coords, latitude: NaN } }, now), null);
});

test("camera budget is signed-Int safe and prolonged quiet cannot be reported as successful coverage", () => {
  const { MovementGuide, CAMERA_STOP_SECONDS, recordingHint, recordingBudget } = load("utils/captureGuide", {
    "../types/contracts": load("types/contracts"),
  });
  assert.ok(CAMERA_STOP_SECONDS < 180);
  assert.equal(recordingBudget(15), null);
  assert.ok(recordingBudget(null) <= 0x7fffffff);
  assert.ok(recordingBudget(256 * 1024 ** 2) < 256 * 1024 ** 2);
  assert.ok(recordingBudget(512 * 1024 ** 3) <= 0x7fffffff);
  const guide = new MovementGuide();
  guide.observe(0, 0, 1);
  assert.equal(guide.observe(2600, 0, 1), "quiet");
  assert.match(recordingHint(65, "quiet"), /侧面/);
  assert.equal(guide.observe(3000, 4.8, 1), "shaky");
  assert.equal(guide.observe(3100, 0, 1), "shaky");
  for (let i = 0; i < 30; i++) guide.observe(3200 + i * 50, 0.2, 1);
  assert.equal(guide.observe(5000, 0.2, 1), "slow");
  assert.doesNotMatch(recordingHint(70, "unknown"), /足够|理想|完成/);
});
