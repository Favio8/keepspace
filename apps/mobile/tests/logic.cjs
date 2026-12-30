const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");

const modules = new Map();
function load(name, deps = {}) {
  if (!modules.has(name)) {
    const src = fs.readFileSync(path.join(__dirname, "../src", name + ".ts"), "utf8");
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    modules.set(name, new Function("require", "exports", outputText));
  }
  const exports = {};
  modules.get(name)((id) => deps[id] || {}, exports);
  return exports;
}

test("editing text preserves uncached remote photos", async () => {
  const { resolveSubmittedPinPhotos } = load("utils/spaceLock");
  const paths = ["attachments/remote.jpg"];
  const actual = await resolveSubmittedPinPhotos("s", paths, {
    maxPhotos: 5,
    isSafeRelativePath: () => true,
    storedFileExists: async () => false,
  });
  assert.deepEqual(actual, paths);
});

const pin = (id) => ({
  id,
  title: id,
  position: [1, 2, 3],
  photos: [],
  created_at: "2026-01-01T00:00:00Z",
  note: "",
});
const album = (pins = []) => ({
  id: "s",
  schema_version: "1.0",
  title: "album",
  location: null,
  captured_at: "2026-01-01T00:00:00Z",
  model_version: "v1",
  coordinate_frame_id: "f1",
  snapshot_id: "s1",
  assets: { splat: "old.spz", cover: null, ambient_audio: null, raw_video: null },
  reconstruction: { created_at: "1", splat_count: 100 },
  initial_camera: { position: [0, 0, 1], target: [0, 0, 0], up: [0, 1, 0], fov: 45 },
  revision: 1,
  pins,
  base_pins: pins,
  urls: { splat: "old.spz" },
  unplaced_pins: {},
});
async function fixture(t, legacy = false) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const shim = {
    execAsync: async (sql) => db.exec(sql),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args),
    getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args),
    runAsync: async (sql, ...args) => db.prepare(sql).run(...args.flat()),
    withExclusiveTransactionAsync: async (fn) => {
      db.exec("BEGIN");
      try {
        await fn(shim);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  if (legacy)
    db.exec(`CREATE TABLE upload_tasks(id TEXT PRIMARY KEY,status TEXT,error TEXT);
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE pending_sync(space_id TEXT,kind TEXT,updated_at TEXT,rev INTEGER,PRIMARY KEY(space_id,kind));
    CREATE TABLE pending_attachments(space_id TEXT,local_path TEXT,created_at TEXT);
    CREATE TABLE pin_changes(space_id TEXT,pin_id TEXT,op TEXT,updated_at TEXT,rev INTEGER,PRIMARY KEY(space_id,pin_id));
    INSERT INTO pending_sync values ('s','pins','2026-01-01',2);
    INSERT INTO pin_changes values ('s','p','delete','2026-01-01',1);
    INSERT INTO settings VALUES('_sync_rev','2');
    PRAGMA user_version=3;`);
  let seq = 0;
  const mem = new Map(),
    disk = {
      documentDirectory: "memory://",
      getInfoAsync: async (u) => ({ exists: mem.has(u), isDirectory: u.endsWith("/"), size: mem.get(u)?.length }),
      readAsStringAsync: async (u) => mem.get(u),
      writeAsStringAsync: async (u, v) => mem.set(u, v),
      moveAsync: async ({ from, to }) => {
        mem.set(to, mem.get(from));
        mem.delete(from);
      },
      makeDirectoryAsync: async (u) => mem.set(u, ""),
      deleteAsync: async (u) => mem.delete(u),
      getFreeDiskStorageAsync: async () => 1e9,
      readDirectoryAsync: async () => [],
      createDownloadResumable: (url, tmp) => ({
        downloadAsync: async () => {
          mem.set(tmp, "blob");
          return { status: 200, headers: { "Content-Length": "4" } };
        },
      }),
    };
  const client = { owns: () => true, nodeId: "a", authHeaders: () => ({}), resolve: (x) => x, remoteId: (x) => x };
  async function open() {
    const deps = {
      "expo-file-system": disk,
      "../utils/sha256": load("utils/sha256"),
      "../utils/base64": load("utils/base64"),
      "../types/contracts": load("types/contracts"),
      "react-native": { AppState: { currentState: "active" } },
      "../state/store": load("state/store"),
      "../utils/spaceLock": load("utils/spaceLock"),
      "../utils/format": load("utils/format"),
      "../utils/ids": { randomId: (prefix) => prefix + "_" + ++seq },
      "./apiClient": load("services/apiClient"),
      "./nodeService": { getClient: () => client, isOnline: () => false },
    };
    const sql = load("storage/database", { ...deps, "expo-sqlite": { openDatabaseAsync: async () => shim } });
    await sql.getDb();
    deps["../storage/database"] = deps["./database"] = sql;
    const vault = load("storage/localVault", deps);
    deps["../storage/localVault"] = vault;
    const sync = load("services/syncService", deps);
    deps["./syncService"] = sync;
    const edits = load("services/pinService", deps);
    return { sql, vault, sync, edits, client, mem, disk, api: deps["./apiClient"], db, open };
  }
  return open();
}
function ack(m, op, id = op.id, outcome = "applied") {
  return { ...m, applied_changes: { [op.operation_id]: { pin_id: id, outcome } } };
}
function sizeProbe(t, size) {
  const previous = global.XMLHttpRequest;
  t.after(() => {
    global.XMLHttpRequest = previous;
  });
  global.XMLHttpRequest = class {
    open() {}
    setRequestHeader() {}
    getResponseHeader(k) {
      return k === "Content-Range" ? "bytes 0-0/" + size : null;
    }
    send() {
      this.readyState = 2;
      this.status = 206;
      this.onreadystatechange();
    }
    abort() {}
  };
}

const sqliteTest = Number(process.versions.node.split(".")[0]) >= 22 ? test : test.skip;
sqliteTest("the private album can be renamed, pinned and replayed without acquiring a sync recipient", async t => {
  const { vault, edits, sql, open } = await fixture(t);
  const id = "local~study";
  await vault.writeManifestAtomic({ ...album(), id, local_capture_id: "take" });
  await edits.renameSpace(id, "my own space");
  await edits.savePin(id, { ...pin("desk"), id: null });
  await edits.saveDefaultCamera(id, { ...album().initial_camera, fov: 64 });
  const restored = await (await open()).vault.readManifest(id);
  assert.equal(restored.local_capture_id, "take");
  assert.equal(restored.initial_camera.fov, 64);
  assert.equal(restored.title, "my own space");
  assert.equal(restored.pins.length, 1);
  assert.deepEqual(await sql.listPendingSync(), []);
  assert.deepEqual(await sql.listPinChanges(id), []);
  assert.deepEqual(await sql.pendingWriteIds(), []);
  const { shareManifest } = load("services/shareSpace");
  assert.equal(shareManifest(restored).local_capture_id, undefined);
});

sqliteTest("relocation survives same coordinates and a later note edit, rejects stale selection", async t => {
  const { vault, edits, sync, client, sql } = await fixture(t);
  const p = pin("desk");
  await vault.writeManifestAtomic({ ...album([p]), unplaced_pins: { desk: "old-frame" } });
  await assert.rejects(edits.repositionPin("s", "desk", p.position, "old-frame", p), /更新/);
  await assert.rejects(edits.repositionPin("s", "desk", p.position, "f1", { ...p, position: [9,9,9] }), /变化/);
  const saved = await edits.repositionPin("s", "desk", p.position, "f1", p);
  assert.deepEqual(saved.unplaced_pins, {});
  await edits.savePin("s", { ...p, note: "still here", opened: p, frame: "f1" });
  assert.equal((await sql.listPinChanges("s"))[0].reposition, true);
  client.getSpace = async () => album([p]);
  let request;
  client.patchPins = async (_, args) => {
    request = args.changes[0];
    return ack(album([request.after]), request);
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.equal(request.reposition, true);
  assert.equal(request.source_frame, "f1");
  assert.equal(request.after.note, "still here");
  assert.deepEqual(await sql.listPinChanges("s"), []);
});

sqliteTest("old dirty-only journals retain independent edits when the server reaches the pin limit", async t => {
  const { vault, sync, client, sql, db, api } = await fixture(t);
  const shared = Array.from({ length: 99 }, (_, i) => pin("p" + i));
  await vault.writeManifestAtomic({
    ...album([{ ...shared[0], title: "my correction" }, ...shared.slice(1), pin("local")]),
    base_pins: shared,
  });
  db.exec("INSERT INTO pending_sync VALUES ('s','pins','2026-12-22',2)");
  const remote = vault.toManifest(album([...shared, pin("last")]));
  client.getSpace = async () => remote;
  client.patchPins = async () => { throw new api.ApiError(400, "ERR_PIN_LIMIT_EXCEEDED", "capacity"); };
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  const m = await vault.readManifest("s");
  assert.equal(m.pins[0].title, "my correction");
  assert.equal(m.pins.length, 100);
  assert.deepEqual(m.pending_pins.map(p => p.id), ["local"]);
  assert.deepEqual((await sql.listPinChanges("s")).map(r => r.pinId).sort(), ["local", "p0"]);
  client.patchPins = async (_, args) => {
    const [op] = args.changes;
    return ack(album([op.after, ...remote.pins.slice(1)]), op);
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.deepEqual((await sql.listPinChanges("s")).map(r => r.pinId), ["local"]);
});

sqliteTest("a changed camera frame doesn't block the title or discard it on a 409", async t => {
  const { vault, sync, client, edits, sql, api } = await fixture(t);
  await vault.writeManifestAtomic(album());
  await edits.saveDefaultCamera("s", { ...album().initial_camera, fov: 66 });
  await edits.renameSpace("s", "New name");
  const newer = { ...album(), coordinate_frame_id: "different", revision: 2 };
  let calls = 0;
  client.getSpace = async () => newer;
  client.patchSpace = async (_, args) => {
    if (!calls++) throw new api.ApiError(409, "ERR_REVISION_CONFLICT", "retry");
    return { ...newer, title: args.title };
  };
  const r = await sync.pushDirty(client);
  assert.equal(calls, 2);
  assert.equal(r.failures.length, 1);
  assert.equal((await vault.readManifest("s")).base_title, "New name");
  assert.deepEqual((await sql.listPendingSync()).map(r => r.kind), ["camera"]);
  assert.deepEqual(sync.syncStore.get().conflicts.s, ["camera"]);
});

sqliteTest("manual download fails early on pending edits, local and other-node assets are never fetched", async t => {
  const { vault, sync, client, edits } = await fixture(t);
  await vault.writeManifestAtomic(album());
  await edits.renameSpace("s", "offline edits");
  let requests = 0;
  client.getSpace = async () => { requests++; return album(); };
  const options = { force: true, splat: "always" };
  await assert.rejects(sync.downloadSpace(client, "s", options), /未同步/);
  await assert.rejects(sync.downloadSpace(client, "local~s", options), /原计算设备/);
  client.owns = () => false;
  await assert.rejects(sync.downloadSpace(client, "another~s", options), /原计算设备/);
  assert.equal(requests, 0);
});

sqliteTest("gallery lists offline originals from multiple sources even when one computer is selected", async t => {
  const { vault, sync, client, disk, mem } = await fixture(t);
  const ids = ["old-unscoped", "local~phone", "a~same", "b~same"];
  for (const id of ids) {
    const m = { ...album(), id };
    await vault.writeManifestAtomic(m);
    mem.set(vault.spaceFileUri(id, "old.spz"), "model");
  }
  disk.readDirectoryAsync = async () => ids;
  client.owns = id => id.startsWith("a~");
  const items = await sync.loadGallery();
  assert.deepEqual(items.map(m=>m.id).sort(), [...ids].sort());
  assert.ok(items.every(i => i.cached));
  assert.equal(sync.filterGallery(items, "2026-01").length, 4);
});

sqliteTest("a local job recognizes atomic publication after an interrupted return; cancellation preserves originals", async t => {
  const { vault, sql, mem, sync, db } = await fixture(t);
  const task = { id: "one", nodeId: null, fileUri: "memory://captures/one.mp4", filename: "one.mp4",
    totalSize: 256, chunkSize: 1024, sha256: null, title: "my desk", capturedAt: "2026-01-02T00:00:00Z",
    location: null, extractAudio: false, preset: "balanced", engine: null, durationSec: 12, uploadId: null,
    totalChunks: 1, receivedChunks: [], hashedBytes: 0, sha256State: null, sha256Chunks: 0, status: "local",
    jobId: null, spaceId: null, error: null, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  await sql.insertUploadTask(task);
  await sql.updateUploadTask("one", { title: "edit", location: { name: "room", lat: null, lng: null }, extractAudio: true });
  const take = await sql.getUploadTask("one");
  assert.deepEqual([take.title, take.location.name, take.extractAudio], ["edit", "room", true]);
  const spaceId = "local~device_" + "1".repeat(24);
  const m = { ...album(), id: spaceId, assets: { ...album().assets, splat: "scene.splat" },
    local_capture_id: task.id, model_sha256: "a".repeat(64), publication: "final",
    reconstruction: { ...album().reconstruction, engine: "device" }};
  await vault.writeManifestAtomic(m);
  mem.set(vault.spaceFileUri(spaceId, "scene.splat"), Buffer.alloc(3200));
  db.prepare("INSERT INTO device_jobs VALUES(?,?,?,?,?)").run(task.id, spaceId, "running", "", 1);
  let stop, started;
  const began = new Promise(resolve => { started = resolve; });
  const native = { lowMemory:()=>true, recover:async()=>{}, canAutoGenerate:()=>false,
    addListener: () => ({remove(){}}),
    generate: async () => new Promise((_,reject)=>{ stop=reject; started(); }),
    cancel: () => stop(new Error("stopped")),
  };
  const device = load("services/deviceReconstruction", {
    expo: { requireOptionalNativeModule: () => native },
    "expo-keep-awake": {activateKeepAwakeAsync: async()=>{},deactivateKeepAwake: async()=>{}},
    "react-native": { Platform: { OS: "android" } },
    "../state/store": load("state/store"), "../storage/database": sql, "../storage/localVault": vault,
    "../utils/ids": { randomId: () => "device_"+"2".repeat(24) },
    "./captureStorage": {isStoredCapture:()=>true,captureLimit:()=>null}, "./syncService": sync,
  });
  await device.initDeviceJobs();
  assert.equal(device.deviceStore.get().jobs.one.state, "ready");
  await device.generateDeviceSpace("one", true);
  assert.equal(device.deviceStore.get().activeId, null);
  const pending = device.generateDeviceSpace("one");
  await began;
  await assert.rejects(device.generateDeviceSpace("one"), /正在生成/);
  device.stopDeviceGeneration("one");
  await pending;
  assert.equal(device.deviceStore.get().jobs.one.state,"paused");
  assert.equal((await sql.getUploadTask("one")).status, "local");
  assert.equal((await vault.readManifest(spaceId)).local_capture_id, "one");
  assert.equal(await vault.hasLocalSplat(m), true);
});

sqliteTest("98 pins plus two devices and a later edit never truncate the 101st", async (t) => {
  const { vault, edits, sync, client, sql } = await fixture(t);
  const shared = Array.from({ length: 98 }, (_, i) => pin("b" + i));
  await vault.writeManifestAtomic(album(shared));
  await edits.savePin("s", { ...pin("phone1"), id: null });
  let last;
  client.getSpace = async () => album([...shared, pin("desktop")]);
  client.patchPins = async (_, args) => {
    const op = args.changes[0];
    const during = await edits.savePin("s", { ...pin("phone2"), id: null });
    last = during.pins.at(-1);
    return ack(album([...shared, pin("desktop"), op.after]), op);
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  const local = await vault.readManifest("s");
  assert.equal(local.pins.length, 100);
  assert.deepEqual(local.pending_pins, [last]);
  assert.equal((await sync.pushDirty(client)).pushed, 0);
  assert.equal((await sql.listPinChanges("s"))[0].pinId, last.id);
  await edits.deletePin("s", "b1");
  const promoted = await edits.promoteDraft("s", last.id);
  assert.equal(promoted.pins.length, 100);
  assert.equal(promoted.pins.at(-1).title, "phone2");
  await assert.rejects(vault.writeManifestAtomic(album([...promoted.pins, pin("over")])), /超限/);
});

sqliteTest("a full server shows the real 100 pins plus drafts and retries independent edits", async (t) => {
  const { vault, edits, sync, client, sql, api } = await fixture(t);
  const shared = Array.from({ length: 99 }, (_, i) => pin("b" + i));
  await vault.writeManifestAtomic(album(shared));
  await edits.savePin("s", { ...shared[0], title: "edited offline", opened: shared[0] });
  await edits.savePin("s", { ...pin("phone"), id: null });
  const remote = album([{ ...shared[0], note: "desktop note" }, ...shared.slice(1), pin("desktop")]);
  client.getSpace = async () => remote;
  client.patchPins = async () => {
    throw new api.ApiError(400, "ERR_PIN_LIMIT_EXCEEDED", "capacity");
  };
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  const local = await vault.readManifest("s");
  assert.equal(local.pins.length, 100);
  assert.equal(local.pins.at(-1).id, "desktop");
  assert.deepEqual(
    local.pending_pins.map((p) => p.title),
    ["phone"],
  );
  const draft = local.pending_pins[0];
  await assert.rejects(edits.promoteDraft("s", draft.id), /腾出/);
  client.patchPins = async (_, args) => {
    assert.deepEqual(
      args.changes.map((op) => op.id),
      ["b0"],
    );
    const updated = { ...remote.pins[0], title: args.changes[0].after.title };
    return ack(album([updated, ...remote.pins.slice(1)]), args.changes[0]);
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  const merged = await vault.readManifest("s");
  assert.equal(merged.pins[0].note, "desktop note");
  assert.equal(merged.pins[0].title, "edited offline");
  assert.deepEqual(
    (await sql.listPinChanges("s")).map((op) => op.pinId),
    [draft.id],
  );
});

sqliteTest("desktop can free a slot while an offline draft survives restart and promotion", async (t) => {
  const first = await fixture(t);
  const shared = Array.from({ length: 100 }, (_, i) => pin("slot" + i));
  await first.vault.writeManifestAtomic(album(shared));
  first.mem.set(first.vault.spaceFileUri("s", "old.spz"), "model");
  const saved = await first.edits.savePin("s", { ...pin("offline"), id: null, frame: "old-frame" });
  const [draft] = saved.pending_pins;
  const { client, sql, vault, sync, edits } = await first.open();
  const before = await sql.listPinChanges("s");
  const remote = { ...album(shared.slice(1)), revision: 2, snapshot_id: "s2" };
  client.listSpaces = async () => ({ spaces: [remote] });
  client.getSpace = async () => remote;
  assert.deepEqual((await sync.pullSpaces(client)).failures, []);
  const refreshed = await vault.readManifest("s");
  assert.equal(refreshed.pins.length, 99);
  assert.deepEqual(refreshed.pending_pins, [draft]);
  assert.deepEqual(await sql.listPinChanges("s"), before);
  assert.equal(refreshed.unplaced_pins[draft.id], "old-frame");
  await edits.promoteDraft("s", draft.id);
  client.patchPins = async (_, { changes }) => {
    assert.equal(changes.length, 1);
    const [op] = changes;
    assert.deepEqual(op.after, draft);
    assert.equal(op.source_frame, "old-frame");
    return ack({ ...remote, pins: [...remote.pins, draft], unplaced_pins: { [draft.id]: "old-frame" } }, op);
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.deepEqual(await sql.listPinChanges("s"), []);
  const confirmed = await vault.readManifest("s");
  assert.equal(confirmed.pins.length, 100);
  assert.equal(confirmed.pending_pins, undefined);
  assert.equal(confirmed.pins.filter((p) => p.id === draft.id).length, 1);
});

sqliteTest("refreshing drafts cannot overwrite an edit saved during the request", async (t) => {
  const { client, vault, sync, edits, mem } = await fixture(t);
  const shared = Array.from({ length: 100 }, (_, i) => pin("slot" + i));
  await vault.writeManifestAtomic(album(shared));
  mem.set(vault.spaceFileUri("s", "old.spz"), "model");
  await edits.savePin("s", { ...pin("offline"), id: null });
  const remote = { ...album(shared.slice(1)), revision: 2, snapshot_id: "s2" };
  client.listSpaces = async () => ({ spaces: [remote] });
  client.getSpace = async () => {
    await edits.savePin("s", { ...shared[1], title: "saved during request", opened: shared[1] });
    return remote;
  };
  assert.deepEqual((await sync.pullSpaces(client)).failures, []);
  const local = await vault.readManifest("s");
  assert.equal(local.pins[1].title, "saved during request");
  assert.equal(local.pending_pins[0].title, "offline");
});

sqliteTest("open editor preserves desktop photos and keeps both conflicting titles", async (t) => {
  const { vault, edits } = await fixture(t);
  const opened = pin("p"),
    remote = { ...opened, note: "desktop", photos: ["attachments/x.jpg"] };
  await vault.writeManifestAtomic(album([remote]));
  const first = await edits.savePin("s", { ...opened, title: "mobile", opened });
  assert.deepEqual(first.pins[0], { ...remote, title: "mobile" });
  const second = await edits.savePin("s", { ...opened, title: "later", opened });
  assert.deepEqual(
    second.pins.map((p) => p.title),
    ["mobile", "later"],
  );
  const deleted = await edits.savePin("s", { ...pin("deleted"), opened: pin("deleted") });
  assert.match(deleted.pins.at(-1).id, /^conflict_local/);
});

sqliteTest("second edit follows the acknowledged conflict copy, even across a lost response", async (t) => {
  const { vault, edits, sync, client, sql } = await fixture(t);
  const base = pin("p"),
    pc = { ...base, title: "desktop" },
    one = { ...base, title: "phone1" },
    two = { ...base, title: "phone2" };
  await vault.writeManifestAtomic(album([base]));
  await edits.savePin("s", { ...one, opened: base });
  let first;
  let count = 0;
  client.getSpace = async () => album([pc]);
  client.patchPins = async (_, args) => {
    const op = args.changes[0];
    count++;
    if (count === 1) {
      first = structuredClone(op);
      await edits.savePin("s", { ...two, opened: one });
      throw Error("response lost");
    }
    if (count === 2) {
      assert.deepEqual(op, first);
      return ack(album([pc, { ...one, id: "conflict_1" }]), op, "conflict_1", "conflict");
    }
    assert.equal(op.id, "conflict_1");
    assert.equal(op.before.title, "phone1");
    return ack(album([pc, op.after]), op, "conflict_1");
  };
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.equal((await sql.listPinChanges("s"))[0].pinId, "conflict_1");
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.deepEqual(
    (await vault.readManifest("s")).pins.map((p) => p.title),
    ["desktop", "phone2"],
  );
  assert.deepEqual(await sql.listPinChanges("s"), []);
});

sqliteTest("the SQLite journal recovers a killed manifest write and an unacknowledged edit", async (t) => {
  const { vault, edits, disk, open } = await fixture(t);
  await vault.writeManifestAtomic(album([]));
  const write = disk.writeAsStringAsync;
  disk.writeAsStringAsync = async () => {
    throw Error("disk full");
  };
  await assert.rejects(edits.savePin("s", { ...pin("remember"), id: null }), /disk full/);
  disk.writeAsStringAsync = write;
  const restarted = await open();
  await restarted.vault.recoverEdits();
  assert.equal((await restarted.vault.readManifest("s")).pins[0].title, "remember");
  assert.equal((await restarted.sql.listPinChanges("s")).length, 1);
  assert.deepEqual(restarted.sql.pendingWriteIds(), []);
});

sqliteTest("v3 unbased offline deletion stays pending until confirmed", async (t) => {
  const { vault, sql, client, sync, db } = await fixture(t, true);
  await vault.writeManifestAtomic({ ...album(), base_pins: undefined });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 6);
  const remote = pin("p");
  client.getSpace = async () => album([remote]);
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  assert.deepEqual(await sql.oldDeletionSpaces(), ["s"]);
  await sql.confirmOldDeletes("s", [remote], true);
  client.patchPins = async (_, args) => {
    const op = args.changes[0];
    assert.deepEqual(op.before, remote);
    assert.equal(op.after, null);
    return ack(album(), op, op.id, "deleted");
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.deepEqual(await sql.listPendingSync(), []);
});

sqliteTest("large new frame cannot leak positions into a cached older model", async (t) => {
  sizeProbe(t, 44_000_000);
  const { vault, edits, sync, client, mem } = await fixture(t);
  const local = album();
  await vault.writeManifestAtomic(local);
  mem.set(vault.spaceFileUri("s", "old.spz"), "old");
  await edits.savePin("s", { ...pin("local"), id: null });
  const remote = {
    ...album([pin("new")]),
    revision: 3,
    coordinate_frame_id: "f2",
    model_version: "v2",
    snapshot_id: "s3",
    assets: { splat: "new.spz" },
    urls: { splat: "new.spz" },
  };
  client.getSpace = async () => remote;
  client.patchPins = async (_, args) =>
    ack({ ...remote, pins: [...remote.pins, args.changes[0].after] }, args.changes[0]);
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  await sync.downloadSpace(client, "s");
  const display = await vault.readManifest("s");
  assert.equal(display.coordinate_frame_id, "f1");
  assert.equal(display.pins[0].title, "local");
  assert.equal(sync.syncStore.get().deferredSplatBytes.s, 44_000_000);
});

sqliteTest(
  "rollback requires explicit recovery; manual eviction persists and incremental pulls skip unchanged detail",
  async (t) => {
    sizeProbe(t, 4);
    const { vault, sync, client, sql } = await fixture(t);
    await vault.writeManifestAtomic({ ...album(), revision: 22 });
    let reads = 0;
    client.getSpace = async () => {
      reads++;
      return { ...album(), revision: 15 };
    };
    client.listSpaces = async () => ({ spaces: [{ id: "s", snapshot_id: "s1" }] });
    await assert.rejects(sync.downloadSpace(client, "s"), /旧备份/);
    const m = await sync.downloadSpace(client, "s", { force: true, splat: "always" });
    assert.equal(m.revision, 15);
    assert.equal(await vault.hasLocalSplat(m), true);
    const old = reads;
    await sync.pullSpaces(client);
    assert.equal(reads, old);
    await sql.setCacheManual("s", true);
    await vault.deleteSpaceAssets(m);
    await sync.pullSpaces(client);
    assert.equal(await vault.hasLocalSplat(m), false);
    await sync.downloadSpace(client, "s", { splat: "always" });
    assert.equal((await sql.cachePolicies()).get("s").manual, 0);
  },
);

sqliteTest("10,000 unchanged versions cost one list call, one change gets one detail", async (t) => {
  const { client, sync, sql, vault } = await fixture(t);
  const spaces = Array.from({ length: 10000 }, (_, i) => ({ id: "s" + i, snapshot_id: "version1" }));
  const policies = new Map(spaces.map((s) => [s.id, { manual: 1, snapshot: s.snapshot_id, checked: Date.now() }]));
  sql.cachePolicies = async () => policies;
  sql.manualCacheOnly = async () => true;
  let list = 0;
  const details = [];
  client.listSpaces = async () => {
    list++;
    return { spaces };
  };
  client.getSpace = async (id) => {
    details.push(id);
    return { ...album(), id, snapshot_id: "version2" };
  };
  assert.deepEqual((await sync.pullSpaces(client)).failures, []);
  assert.equal(list, 1);
  assert.equal(details.length, 0);
  spaces[977].snapshot_id = "version2";
  await sync.pullSpaces(client);
  assert.deepEqual(details, ["s977"]);
  let concurrent = 0,
    peak = 0;
  const result = await vault.mapVaultItems(spaces, async (s) => {
    peak = Math.max(peak, ++concurrent);
    await Promise.resolve();
    concurrent--;
    return s.id;
  });
  assert.equal(result[9999], "s9999");
  assert.ok(peak <= 8);
});

sqliteTest("cache accounting bounds native reads across large attachment directories", async (t) => {
  const { vault, disk } = await fixture(t);
  const root = vault.vaultRoot();
  const album = root + "s";
  const photos = album + "/attachments";
  const children = Array.from({ length: 500 }, (_, i) => "photo " + i + ".jpg");
  disk.readDirectoryAsync = async (uri) => {
    if (uri === root) return ["s"];
    if (uri === album) return ["attachments", "missing"];
    assert.equal(uri, photos);
    return children;
  };
  let peak = 0,
    active = 0;
  disk.getInfoAsync = async (uri) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (uri.endsWith("/missing")) return { exists: false };
    assert.ok(!uri.includes(" "));
    return { exists: true, isDirectory: [root, album, photos].includes(uri), size: 3 };
  };
  assert.equal(await vault.totalCacheBytes(), 1500);
  assert.ok(peak <= 8);
});

sqliteTest("unacknowledged operations and atomic overflow rejection remain recoverable", async (t) => {
  const { vault, sync, sql, client, edits, api } = await fixture(t);
  await vault.writeManifestAtomic(album());
  await edits.savePin("s", { ...pin("draft"), id: null });
  client.getSpace = async () => album();
  client.patchPins = async () => album();
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  const original = await sql.getPinBatch("s");
  assert.equal(original.changes.length, 1);
  client.patchPins = async () => {
    throw new api.ApiError(400, "ERR_PIN_LIMIT_EXCEEDED", "capacity");
  };
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  assert.equal((await vault.readManifest("s")).pending_pins[0].title, "draft");
  assert.equal((await sql.listPinChanges("s")).length, 1);
});

sqliteTest("failed update preserves the previous asset and removes only staged bytes", async (t) => {
  const { vault, sync, client, mem, disk } = await fixture(t);
  const m = album();
  await vault.writeManifestAtomic(m);
  const old = vault.spaceFileUri("s", "old.spz");
  mem.set(old, "old");
  const remote = {
    ...album(),
    model_version: "v2",
    snapshot_id: "s2",
    revision: 2,
    assets: { ...m.assets, cover: "cover.jpg" },
    urls: { splat: "old.spz", cover: "cover.jpg" },
  };
  client.getSpace = async () => remote;
  disk.createDownloadResumable = (url, tmp) => ({
    downloadAsync: async () => {
      if (url === "cover.jpg") throw Error("interrupted");
      mem.set(tmp, "new");
      return { status: 200, headers: {} };
    },
  });
  sync.syncStore.set({ deferredSplatBytes: { s: 3 } });
  await assert.rejects(sync.downloadSpace(client, "s", { splat: "always" }), /interrupted/);
  assert.equal(mem.get(old), "old");
  assert.equal((await vault.readManifest("s")).model_version, "v1");
  assert.equal([...mem.values()].includes("new"), false);
});

test("viewer completion requires a correlated model and frame event", () => {
  const { parseViewerMessage } = load("viewer/bridge", { "../types/contracts": load("types/contracts") });
  const msg = { protocol: "keepspace-bridge/v1", type: "FIRST_FRAME", payload: { spaceId: "s" } };
  assert.equal(parseViewerMessage(JSON.stringify(msg)), null);
  msg.payload.requestId = "load-1";
  assert.equal(parseViewerMessage(JSON.stringify(msg)).payload.requestId, "load-1");
  msg.type = "MODEL_LOADED";
  assert.equal(parseViewerMessage(JSON.stringify(msg)).type, "MODEL_LOADED");
});

sqliteTest("a periodic audit replaces damaged model bytes after verifying the new copy", async (t) => {
  const { client, sync, vault, disk, mem } = await fixture(t);
  const digest = require("node:crypto").createHash("sha256").update("blob").digest("hex");
  const remote = { ...album(), model_sha256: digest };
  const key = vault.spaceFileUri("s", remote.assets.splat);
  await vault.writeManifestAtomic(remote);
  mem.set(key, "oops");
  disk.EncodingType = { Base64: "base64" };
  disk.readAsStringAsync = async (uri, opts) =>
    opts?.encoding === "base64" ? Buffer.from(mem.get(uri)).toString("base64") : mem.get(uri);
  client.getSpace = async () => remote;
  client.listSpaces = async () => ({ spaces: [remote] });
  sizeProbe(t, 4);
  const download = disk.createDownloadResumable;
  disk.createDownloadResumable = (_, tmp) => ({
    downloadAsync: async () => {
      mem.set(tmp, "bad!");
      return { status: 200, headers: { "Content-Length": "4" } };
    },
  });
  const failed = await sync.pullSpaces(client, true);
  assert.equal(failed.failures.length, 1);
  assert.equal(mem.get(key), "oops");
  assert.equal([...mem.values()].includes("bad!"), false);
  assert.equal(vault.localAsset(await vault.readManifest("s"), "splat"), remote.assets.splat);
  disk.createDownloadResumable = download;
  const result = await sync.pullSpaces(client, true);
  assert.deepEqual(result.failures, []);
  const saved = await vault.readManifest("s");
  assert.equal(mem.get(vault.spaceFileUri("s", vault.localAsset(saved, "splat"))), "blob");
  assert.equal(mem.has(key), false);
  disk.createDownloadResumable = () => {
    throw Error("healthy model must not download again");
  };
  assert.deepEqual((await sync.pullSpaces(client, true)).failures, []);
  assert.equal(await vault.hasLocalSplat(await vault.readManifest("s")), true);
});

function loadQueue(deps) {
  deps["../utils/videoMetadata"] = load("utils/videoMetadata", {
    "expo-file-system": deps["expo-file-system"],
    "./base64": load("utils/base64"),
  });
  deps["./captureStorage"] = load("services/captureStorage", deps);
  return load("services/uploadQueue", deps);
}

test("camera handoff failures keep an exportable temporary take instead of auto-uploading", async () => {
  const store = load("state/store");
  let saved;
  const temporary = "file:///private/cache/only.mp4";
  const queue = loadQueue({
    "../state/store": store,
    "../utils/format": load("utils/format"),
    "../types/contracts": load("types/contracts"),
    "../utils/ids": { uuid: () => "id" },
    "../storage/database": {
      temporaryTakes: async () => [temporary],
      listUploadTasks: async () => [],
      setSetting: async () => {},
      deleteSetting: async () => {},
      insertUploadTask: async (t) => {
        saved = t;
      },
    },
    "expo-file-system": {
      documentDirectory: "file:///docs/",
      getInfoAsync: async (uri) => ({ exists: uri === temporary, size: 4096 }),
      makeDirectoryAsync: async () => {
        throw Error("disk full");
      },
    },
    "@react-native-community/netinfo": { default: { addEventListener() {} } },
    "./nodeService": {
      prefsStore: store.createStore({}),
      onNodeOnline() {},
      onNodeUnpair() {},
      onNodeHealthy() {},
    },
  });
  await queue.initUploadQueue();
  assert.equal(saved.fileUri, temporary);
  assert.equal(saved.status, "retained");
  assert.equal(saved.nodeId, null);
  assert.equal(saved.uploadId, null);
});

test("two nodes never address each other's cached demo_scene", () => {
  const { ApiClient } = load("services/apiClient");
  const clients = ["a", "b"].map((nodeId) => new ApiClient({ nodeId, baseUrl: "http://node", token: "" }));
  const id = clients[0].localId("demo_scene");
  assert.equal(clients[0].remoteId(id), "demo_scene");
  assert.throws(() => clients[1].remoteId(id));
  assert.equal(clients[1].owns("demo_scene"), false);
});

test("pin snapshot plus acknowledgement keeps an edit saved during PATCH", async () => {
  const lock = load("utils/spaceLock");
  const api = load("services/apiClient");
  let local = {
    assets: { splat: "a" },
    reconstruction: {},
    pins: [{ id: "p", title: "v1", photos: [] }],
    base_pins: [],
  };
  let log = [{ pinId: "p", op: "upsert", rev: 1 }];
  let dirty = [{ spaceId: "s", kind: "pins", rev: 2 }];
  const db = {
    listPendingSync: async () => [...dirty],
    dirtySpaceIds: async () => new Set(["s"]),
    listPendingAttachments: async () => [],
    listPinChanges: async () => [...log],
    getPinBatch: async () => null,
    storePinBatch: async () => {},
    clearDirty: async (_, k, rev) => {
      dirty = dirty.filter((r) => r.rev > rev);
    },
  };
  const sync = load("services/syncService", {
    "react-native": { AppState: { currentState: "active" } },
    "../state/store": load("state/store"),
    "../utils/spaceLock": lock,
    "../storage/database": db,
    "./apiClient": api,
    "../utils/ids": { randomId: () => "op" },
    "../types/contracts": load("types/contracts"),
    "../storage/localVault": {
      readManifest: async () => structuredClone(local),
      commitDocument: async (m, c) => {
        local = m;
        log = c.remaining;
      },
    },
  });
  const client = {
    owns: () => true,
    getSpace: async () => ({ pins: [], revision: 0, snapshot_id: "epoch" }),
    patchPins: async (_, args) => {
      await lock.withSpaceLock("s", async () => {
        log = [{ pinId: "p", op: "upsert", rev: 3 }];
        dirty = [{ spaceId: "s", kind: "pins", rev: 4 }];
        local.pins[0].title = "v2";
      });
      return {
        ...local,
        pins: [args.changes[0].after],
        revision: 1,
        applied_changes: { op: { pin_id: "p", outcome: "applied" } },
      };
    },
  };
  assert.equal((await sync.pushDirty(client)).pushed, 1);
  assert.equal(local.pins[0].title, "v2");
  assert.equal(log.length, 1);
  client.getSpace = async () => {
    throw new api.ApiError(404, "ERR_BAD_RESPONSE", "gateway");
  };
  assert.equal((await sync.pushDirty(client)).failures.length, 1);
  assert.equal(dirty.length, 1);
});

test("receipt recovery uses exact upload ID and never looks up a title", async () => {
  const store = load("state/store");
  let removed = 0;
  let receipts = 0;
  const client = {
    nodeId: "node",
    uploadStatus: async () => ({ status: "completed", received_chunks: [0] }),
    completeUpload: async (id) => {
      receipts++;
      return { archived: true, upload_id: id, sha256: "test", job_id: "ours", space_id: "space" };
    },
  };
  const queue = loadQueue({
    "./apiClient": load("services/apiClient"),
    "../state/store": store,
    "../storage/database": { updateUploadTask: async () => {}, deleteUploadTask: async () => {} },
    "expo-keep-awake": { activateKeepAwakeAsync: async () => {}, deactivateKeepAwake: async () => {} },
    "expo-file-system": {
      getInfoAsync: async () => ({ exists: true }),
      deleteAsync: async () => {
        removed++;
      },
    },
    "./nodeService": {
      getClient: () => client,
      isOnline: () => true,
      isOnHomeNetwork: () => true,
      nodeStore: store.createStore({ activeKind: "usb" }),
    },
  });
  const task = {
    id: "t",
    nodeId: "node",
    uploadId: "upl_ours",
    sha256: "test",
    totalSize: 10,
    totalChunks: 1,
    chunkSize: 10,
    status: "completing",
  };
  queue.uploadStore.set({ tasks: [task, { ...task, id: "other", nodeId: "other" }] });
  await queue.pump();
  assert.equal(receipts, 1);
  assert.equal(removed, 0);
  assert.equal(queue.uploadStore.get().tasks[0].jobId, "ours");
  assert.equal(queue.uploadStore.get().tasks[1].status, "completing");
  client.localId = (id) => id;
  const proof = {
    publication: "preview",
    model_sha256: "model",
    capture_id: "ours",
    space_id: "space",
    raw_sha256: "test",
  };
  client.cacheProof = async () => proof;
  await assert.rejects(queue.releaseTasksForSpace(client, "space"));
  await queue.retainTasksForJob(client, "ours");
  assert.equal(queue.uploadStore.get().tasks[0].status, "retained");
  proof.publication = "final";
  proof.raw_sha256 = "different";
  await assert.rejects(queue.releaseTasksForSpace(client, "space"));
  assert.equal(removed, 0);
  proof.raw_sha256 = "test";
  proof.engine = "mock";
  await assert.rejects(queue.releaseTasksForSpace(client, "space"));
  assert.equal(queue.uploadStore.get().tasks[0].status, "retained");
  proof.engine = "brush";
  await queue.releaseTasksForSpace(client, "space");
  assert.equal(removed, 0);
  assert.equal(queue.uploadStore.get().tasks[0].status, "archived");
  client.completeUpload = async () => ({ archived: false });
  queue.uploadStore.set({ tasks: [task] });
  await queue.pump();
  assert.equal(removed, 0);
});

test("portable archives omit raw video, precise location, node prefix and sync base", () => {
  const { shareManifest } = load("services/shareSpace");
  const m = shareManifest({
    id: "a~demo",
    base_pins: [{ title: "old" }],
    assets: { raw_video: "raw/test.mp4" },
    location: { name: "A", lat: 1, lng: 2 },
  });
  assert.equal(m.id, "demo");
  assert.equal(m.assets.raw_video, null);
  assert.equal(m.base_pins, undefined);
  assert.equal(m.location.lat, null);
});

test("disk pressure during format change keeps previous offline scene", async () => {
  const fs = {
    getFreeDiskStorageAsync: async () => 1,
    deleteAsync: async () => {
      throw Error("old model removed");
    },
  };
  const base = {
    id: "s",
    model_version: "v1",
    assets: { splat: "scene.ply" },
    pins: [],
    reconstruction: { created_at: "a" },
  };
  const sync = load("services/syncService", {
    "react-native": { AppState: { currentState: "active" } },
    "../state/store": load("state/store"),
    "./apiClient": load("services/apiClient"),
    "expo-file-system": fs,
    "../storage/database": { cachePolicies: async () => new Map(), dirtySpaceIds: async () => new Set() },
    "../utils/ids": { randomId: () => "gen" },
    "../storage/localVault": {
      readManifest: async () => base,
      toManifest: (x) => x,
      ensureDir: async () => {},
      spaceDir: () => "",
      spaceFileUri: (_, p) => p,
      localAsset: (m, k) => m.assets[k],
      hasLocalSplat: async () => false,
      isSafeRelativePath: () => true,
      fileExists: async (p) => p === "scene.ply",
    },
  });
  sync.syncStore.set({ deferredSplatBytes: { s: 80000 } });
  await assert.rejects(
    sync.downloadSpace(
      {
        owns: () => true,
        getSpace: async () => ({
          ...base,
          model_version: "v2",
          assets: { splat: "scene.spz" },
          urls: { splat: "s" },
        }),
      },
      "s",
      { splat: "always" },
    ),
    /存储空间不足/,
  );
});

test("ZIP round trip includes all referenced files without capture or private sync data", async () => {
  const z = require("fflate");
  const source = {
    id: "a~desk",
    title: "书桌",
    base_pins: [],
    revision: 4,
    pins: [{ photos: ["attachments/p.jpg"] }],
    assets: {
      splat: "versions/v1/scene.spz",
      cover: "cover.jpg",
      ambient_audio: "ambient.m4a",
      raw_video: "raw/test.mp4",
    },
  };
  const chunks = [];
  const bytes = Buffer.alloc(530000, 42);
  source.model_sha256 = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  let shared;
  class File {
    constructor(uri) {
      this.uri = uri;
    }
    create() {}
    open() {
      let off = 0;
      return {
        writeBytes: (b) => chunks.push(Buffer.from(b)),
        readBytes: (n) => {
          let pos = off;
          off += n;
          return bytes.slice(pos, off);
        },
        close() {},
      };
    }
  }
  const service = load("services/shareSpace", {
    fflate: z,
    "../utils/sha256": load("utils/sha256"),
    "expo-file-system": {
      cacheDirectory: "memory://",
      readDirectoryAsync: async () => [],
      getFreeDiskStorageAsync: async () => 1e9,
      deleteAsync: async () => {},
    },
    "expo-file-system/next": { File },
    "expo-sharing": { shareAsync: async () => (shared = z.unzipSync(Buffer.concat(chunks))) },
    "../utils/spaceLock": load("utils/spaceLock"),
    "../storage/localVault": {
      readManifest: async () => source,
      spaceFileUri: (_, p) => p,
      fileSize: async () => bytes.length,
    },
  });
  await service.shareSpace("a~desk");
  assert.deepEqual(Object.keys(shared).sort(), [
    "desk/ambient.m4a",
    "desk/attachments/p.jpg",
    "desk/cover.jpg",
    "desk/manifest.json",
    "desk/versions/v1/scene.spz",
  ]);
  assert.equal(JSON.parse(z.strFromU8(shared["desk/manifest.json"])).title, source.title);
  assert.deepEqual(Buffer.from(shared["desk/versions/v1/scene.spz"]), bytes);
  shared = null;
  bytes[543] ^= 1;
  await assert.rejects(service.shareSpace("a~desk"), /校验/);
  assert.equal(shared, null);
});

test("camera crash recovery isolates unknown files and never auto-uploads them", async () => {
  let inserted;
  const store = load("state/store");
  const queue = loadQueue({
    "../state/store": store,
    "../utils/format": load("utils/format"),
    "../types/contracts": load("types/contracts"),
    "@react-native-community/netinfo": { default: { addEventListener() {} } },
    "../storage/database": {
      temporaryTakes: async () => [],
      listUploadTasks: async () => [],
      insertUploadTask: async (t) => {
        inserted = t;
      },
    },
    "expo-file-system": {
      documentDirectory: "file:///test/",
      readDirectoryAsync: async () => ["orphan.mp4", "orphan.mp4.part"],
      getInfoAsync: async (uri) => ({ exists: true, isDirectory: uri.endsWith("/"), size: 4096 }),
    },
    "./nodeService": {
      prefsStore: store.createStore({}),
      onNodeOnline() {},
      onNodeUnpair() {},
      onNodeHealthy() {},
    },
  });
  await queue.initUploadQueue();
  assert.equal(inserted.id, "orphan");
  assert.equal(inserted.status, "paused");
  assert.equal(inserted.nodeId, null);
});

test(
  "v4 migration and upload binding survive SQLite reopen",
  { skip: Number(process.versions.node.split(".")[0]) < 22 },
  async () => {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    const shim = {
      execAsync: async (sql) => db.exec(sql),
      getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args),
      getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args),
      runAsync: async (sql, ...args) => db.prepare(sql).run(...args.flat()),
      withExclusiveTransactionAsync: async (fn) => {
        db.exec("BEGIN");
        try {
          await fn(shim);
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    };
    const open = () => load("storage/database", { "expo-sqlite": { openDatabaseAsync: async () => shim } });
    try {
      const a = open();
      await a.getDb();
      await a.insertUploadTask({
        id: "one",
        nodeId: "our-node",
        fileUri: "file:///take",
        filename: "test.mp4",
        totalSize: 4096,
        chunkSize: 1024,
        sha256: null,
        title: "test",
        capturedAt: "2026-12-24",
        location: null,
        extractAudio: false,
        preset: "balanced",
        engine: "brush",
        durationSec: 10,
        uploadId: null,
        totalChunks: 4,
        receivedChunks: [],
        hashedBytes: 0,
        sha256State: null,
        sha256Chunks: 0,
        status: "paused",
        jobId: null,
        spaceId: null,
        error: null,
        createdAt: "2026-12-24",
        updatedAt: "2026-12-24",
      });
      const b = open();
      assert.equal((await b.listUploadTasks())[0].nodeId, "our-node");
      await b.recordPinChange("a~s", "p", "upsert");
      await b.markDirty("a~s", "pins");
      await b.recordPinChange("b~s", "p", "delete");
      await b.markDirty("b~s", "pins");
      await b.clearAllForSpace("a~s");
      assert.equal((await b.listPendingSync())[0].spaceId, "b~s");
    } finally {
      db.close();
    }
  },
);
