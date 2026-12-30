const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const compiled = new Map();
function load(name, deps = {}) {
  if (!compiled.has(name)) {
    const source = fs.readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    compiled.set(name, new Function('require', 'exports', outputText));
  }
  const exports = {};
  compiled.get(name)(id => deps[id] ?? {}, exports);
  return exports;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const root = 'file:///synthetic/documents/';
const cache = 'file:///synthetic/cache/';
const at = '2026-02-15T12:40:05+08:00';
const secret = 'synthetic-not-for-backup';
const id = secret + '~album';
const prefix = 'vault/' + id + '/';
const offline = 'offline/gen_78/versions/v17/';
const takeId = 'a11a1111-1111-4111-8111-111111111111';
const take = (name = takeId, ext = 'mov') => ({
  id: name, title: '岛上的第一天', capturedAt: at, durationSec: 18.75,
  fileUri: root + 'captures/' + name + '.' + ext,
  filename: 'capture.' + ext, location: { name: '沙滩', lat: 5, lng: 108, token: secret },
  totalSize: 5, sha256: digest('video'), extractAudio: true, preset: 'high', engine: 'brush',
  status: 'archived', nodeId: secret, captureId: secret, jobId: secret, spaceId: id,
  uploadId: secret, error: secret, receivedChunks: [0], sha256State: secret, sha256Chunks: 1,
  createdAt: at, updatedAt: at, hashedBytes: 5, chunkSize: 5242880, totalChunks: 1,
});

const pin = name => ({
  id: name, title: name, note: '旅行', photos: ['attachments/沙滩.jpg'],
  position: [0.5, 0, -1], created_at: at, auth: secret,
});
const album = () => ({
  id, title: '离线相册', schema_version: '1.0', captured_at: at, local_capture_id: takeId,
  location: { name: '沙滩', lat: 5, lng: 108, token: secret }, revision: 28,
  assets: { splat: 'versions/v17/scene.ply', cover: 'cover.jpg', ambient_audio: 'ambient.m4a', raw_video: secret },
  cached_assets: { splat: offline + 'scene.ply', cover: offline + 'cover.jpg', ambient_audio: 'offline/gen_78/ambient.m4a' },
  model_sha256: digest('desktop'), mobile_copy: { sha256: digest('mobile'), count: 31, token: secret },
  model_version: 'v17', coordinate_frame_id: secret, snapshot_id: secret,
  initial_camera: { position: [0, 0, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 45, settings: secret },
  reconstruction: {
    engine: 'brush', preset: 'balanced', partial: true, registration_ratio: 0.7, frames_used: 75,
    splat_count: 123, psnr: null, duration_sec: 33, created_at: at, token: secret,
  },
  base_title: secret, base_pins: [pin(secret)], base_camera: { token: secret },
  pins: [pin('pin_1')], unplaced_pins: { draft: 'older', stale: secret },
  pending_pins: [{ ...pin('draft'), photos: ['attachments/沙滩.jpg', 'attachments/new.png', 'attachments/uncached.webp'] }],
  urls: { model: secret }, token: secret, applied_changes: { p: secret },
});

function fixture(options = {}) {
  const documents = new Map([[id, album()]]);
  const files = new Map([
    ['captures/' + takeId + '.mov', 'video'],
    [prefix + offline + 'scene.ply', 'mobile'], [prefix + 'versions/v17/scene.ply', 'old'],
    [prefix + offline + 'cover.jpg', 'cover'], [prefix + 'offline/gen_78/ambient.m4a', 'audio'],
    [prefix + 'attachments/沙滩.jpg', 'photo'], [prefix + 'attachments/new.png', 'draft'],
    [prefix + 'attachments/removed.jpg', secret], ['SQLite/keepspace.db', secret],
  ]);
  const rows = [take()];
  const calls = { stats: [], exports: 0, imports: 0, discarded: 0, publishes: 0, inserted: 0, refreshes: 0 };
  const state = { archive: null, prepared: null, staged: false, listener: null };
  const store = load('state/store');
  const uploadStore = store.createStore({ tasks: [...rows], activeId: 'running', speedBps: 120 });
  const sql = options.sql || {
    listUploadTasks: async () => rows.slice(),
    insertUploadTask: async task => {
      assert.ok(!rows.some(t => t.id === task.id));
      calls.inserted++;
      rows.push(task);
    },
    pendingWriteIds: () => [],
  };
  const bridge = {
    addListener(name, handler) {
      assert.equal(name, 'onBackupProgress');
      state.listener = handler;
      return { remove() { state.listener = null; } };
    },
    async sizes(paths) {
      calls.stats.push(...paths);
      return paths.map(key => files.get(key)?.length ?? 0);
    },
    async exportBackup(catalog, paths, sizes, expected) {
      calls.exports++;
      const data = paths.map(key => files.get(key));
      const hashes = data.map(digest);
      for (const [i, hash] of expected.entries()) {
        if (hash && hash !== hashes[i]) throw { code: 'ERR_BACKUP_INVALID', message: '本机文件摘要不符' };
        assert.equal(sizes[i], data[i].length);
      }
      state.archive = { catalog, sizes, hashes, data };
      return true;
    },
    async importBackup() {
      calls.imports++;
      if (!state.archive) return null;
      state.staged = true;
      const { catalog, sizes, hashes } = state.archive;
      return { catalog, sizes, hashes };
    },
    async prepareRestore(targets, ids, json, receipt) {
      assert.equal(state.prepared, null);
      assert.equal(targets.length, state.archive.data.length);
      assert.equal(new Set(targets).size, targets.length);
      for (const key of targets) assert.ok(!files.has(key));
      for (const key of ids) assert.ok(!documents.has(key));
      state.prepared = { targets, ids, json, receipt, published: false };
    },
    async recoverRestore() {
      const p = state.prepared;
      if (!p) { state.staged = false; return null; }
      if (!p.published) {
        calls.publishes++;
        p.targets.forEach((key, i) => files.set(key, state.archive.data[i]));
        p.ids.forEach((key, i) => documents.set(key, JSON.parse(p.json[i])));
        p.published = true;
      }
      return p.receipt;
    },
    async finishRestore() { state.prepared = null; state.staged = false; },
    async discardRestore() {
      calls.discarded++;
      if (state.prepared) return false;
      state.staged = false;
      return true;
    },
    cancelBackup() {},
  };
  const contracts = load('types/contracts');
  const vault = load('storage/localVault', { '../types/contracts': contracts });
  let nextId = 0;
  function open() {
    return load('services/phoneBackup', {
      'react-native': { Platform: { OS: options.os ?? 'android' } },
      expo: { requireOptionalNativeModule(name) {
        assert.equal(options.os ?? 'android', 'android');
        assert.equal(name, 'KeepSpaceBackup');
        return options.expoGo ? null : bridge;
      } },
      'expo-file-system': { documentDirectory: root, cacheDirectory: cache },
      '../types/contracts': contracts, '../state/store': store, '../storage/database': sql,
      '../storage/localVault': {
        isManifest: vault.isManifest,
        listLocalSpaceIds: async () => [...documents.keys()],
        readManifest: async key => documents.get(key) ?? null,
      },
      '../utils/spaceLock': load('utils/spaceLock'),
      '../utils/ids': { uuid: () => options.collision || '11111111-1111-4111-8111-' + String(++nextId).padStart(12, '0') },
      './syncService': { bumpVault() { calls.refreshes++; } },
      './uploadQueue': { uploadStore },
    });
  }
  const backup = open();
  return { backup, open, bridge, state, documents, rows, files, sql, calls, uploadStore, view: backup.phoneBackupStore.get };
}

test('the catalog contains only local content, current cached assets and referenced draft photos', async () => {
  const f = fixture();
  f.rows.push({ ...take('missing'), status: 'paused' });
  f.rows.push({ ...take('old'), fileUri: root + 'SQLite/keepspace.db' });
  f.documents.set('damaged', null);
  f.documents.set('../outside', null);
  await f.backup.exportPhoneBackup();
  const { archive } = f.state;
  assert.equal(f.view().error, false);
  assert.ok(!JSON.stringify(archive).includes(secret));
  const c = JSON.parse(archive.catalog);
  assert.deepEqual(c.files, [
    'captures/c0.mov', 'vault/s0/scene.ply', 'vault/s0/cover.jpg', 'vault/s0/ambient.m4a',
    'vault/s0/attachments/p0.jpg', 'vault/s0/attachments/p1.png',
  ]);
  assert.deepEqual(archive.data, ['video', 'mobile', 'cover', 'audio', 'photo', 'draft']);
  assert.ok(!f.calls.stats.some(p => /SQLite|removed|outside/.test(p)));
  assert.equal(c.spaces[0].local_capture_id, 'c0');
  assert.equal(c.spaces[0].reconstruction.splat_count, 31);
  assert.equal(c.spaces[0].model_sha256, digest('mobile'));
  assert.equal(c.spaces[0].assets.raw_video, null);
  assert.equal(c.spaces[0].pending_pins[0].photos.length, 3);
  assert.equal(c.captures[0].capturedAt, at);
  assert.deepEqual(f.view().result, {
    spaces: 1, models: 1, takes: 1, pins: 1, drafts: 1, photos: 2, missingPhotos: 1,
    missingCovers: 0, missingAudio: 0, missingLinks: 0, skippedSpaces: 2, skippedTakes: 2, bytes: 31,
  });
  assert.equal(f.state.listener, null);
});

test('each restore creates separate local-only copies and remaps take, frame and photo references', async () => {
  const f = fixture();
  await f.backup.exportPhoneBackup();
  const summary = f.view().result;
  for (let round = 1; round <= 2; round++) {
    await f.backup.restorePhoneBackup();
    assert.deepEqual(f.view().result, summary);
    assert.equal(f.rows.length, round + 1);
    const row = f.rows[round];
    const m = [...f.documents.values()][round];
    assert.match(m.id, /^local~[A-Za-z0-9_]{1,60}$/);
    assert.match(row.fileUri, /\/captures\/[a-f0-9-]{36}\.mov$/);
    assert.equal(row.status, 'local');
    for (const key of ['nodeId', 'uploadId', 'jobId', 'spaceId', 'captureId', 'error', 'sha256State']) {
      assert.equal(row[key], null, key);
    }
    assert.deepEqual(row.receivedChunks, []);
    assert.equal(row.filename, 'capture.mov');
    assert.equal(row.title, take().title);
    assert.equal(row.capturedAt, at);
    assert.equal(row.sha256, digest('video'));
    assert.equal(row.durationSec, 18.75);
    assert.equal(row.location.name, '沙滩');
    assert.equal(m.local_capture_id, row.id);
    assert.equal(m.pending_pins[0].id, 'draft');
    assert.equal(m.pins[0].photos[0], m.pending_pins[0].photos[0]);
    assert.notEqual(m.unplaced_pins.draft, m.coordinate_frame_id);
    assert.equal(f.files.get('vault/' + m.id + '/' + m.pending_pins[0].photos[1]), 'draft');
    assert.equal(f.files.get('vault/' + m.id + '/' + m.assets.splat), 'mobile');
    assert.deepEqual(f.documents.get(id), album());
    assert.deepEqual(f.rows[0], take());
    assert.ok(!JSON.stringify([m, row]).includes(secret));
  }
  assert.equal(f.uploadStore.get().tasks.length, 3);
  assert.equal(f.uploadStore.get().activeId, 'running');
  assert.equal(f.calls.refreshes, 2);
  assert.equal(f.state.prepared, null);
});

test('a phone-only space with no cached assets still restores its camera, pins and drafts with a warning', async () => {
  const f = fixture();
  f.files.clear();
  const m = f.documents.get(id);
  m.assets.splat = 'scene.splat';
  m.reconstruction.engine = 'device';
  delete m.cached_assets;
  delete m.mobile_copy;
  delete m.model_sha256;
  await f.backup.exportPhoneBackup();
  assert.deepEqual(f.state.archive.data, []);
  await f.backup.restorePhoneBackup();
  const restored = [...f.documents.values()][1];
  assert.equal(restored.local_capture_id, undefined);
  assert.equal(restored.reconstruction.engine, 'device');
  assert.equal(restored.initial_camera.fov, 45);
  assert.equal(restored.pending_pins[0].note, '旅行');
  assert.equal(f.rows.length, 1);
  assert.deepEqual(f.view().result, {
    spaces: 1, models: 0, takes: 0, pins: 1, drafts: 1, photos: 0, missingPhotos: 3, missingLinks: 1,
    missingAudio: 1, missingCovers: 1, skippedTakes: 1, skippedSpaces: 0, bytes: 0,
  });
});

test('device model, ambient track, cover, edits and linked take survive a fully offline migration', async () => {
  const f = fixture();
  const m = f.documents.get(id);
  f.documents.clear();
  f.files.clear();
  f.rows[0] = { ...take(), status: 'local', nodeId: null, engine: null, sha256: null };
  const localId = 'local~phone_1';
  const localRoot = 'vault/' + localId + '/';
  const scene = { ...m, id: localId, cached_assets: undefined, mobile_copy: undefined,
    model_sha256: digest('one splat'), assets: { splat: 'scene.splat', cover: 'cover.jpg',
      ambient_audio: 'ambient.m4a', raw_video: null }, reconstruction: { ...m.reconstruction, engine: 'device' },
    unplaced_pins: { pin_1: 'previous', draft: 'previous' } };
  f.documents.set(localId, scene);
  f.files.set('captures/' + takeId + '.mov', 'video');
  for (const [file, value] of [
    ['scene.splat', 'one splat'], ['ambient.m4a', 'sound'], ['cover.jpg', 'cover'],
    ['attachments/沙滩.jpg', 'one'], ['attachments/new.png', 'two'], ['attachments/uncached.webp', 'three'],
  ]) f.files.set(localRoot + file, value);
  await f.backup.exportPhoneBackup();
  assert.equal(f.view().error, false);
  assert.ok(!f.state.archive.catalog.includes(localId));
  await f.backup.restorePhoneBackup();
  assert.equal(f.view().error, false);
  const restored = [...f.documents.values()][1];
  assert.notEqual(restored.id, localId);
  assert.equal(restored.local_capture_id, f.rows[1].id);
  assert.equal(f.rows[1].status, 'local');
  assert.equal(f.rows[1].nodeId, null);
  assert.equal(restored.reconstruction.engine, 'device');
  assert.equal(restored.unplaced_pins.pin_1, restored.unplaced_pins.draft);
  assert.notEqual(restored.unplaced_pins.pin_1, restored.coordinate_frame_id);
  assert.equal(restored.model_sha256, digest('one splat'));
  assert.equal(f.files.get('vault/' + restored.id + '/scene.splat'), 'one splat');
  assert.equal(f.files.get('vault/' + restored.id + '/ambient.m4a'), 'sound');
  assert.equal(f.files.get('vault/' + restored.id + '/cover.jpg'), 'cover');
  assert.equal(f.view().result.missingPhotos + f.view().result.missingLinks, 0);
  await f.backup.exportPhoneBackup();
  const second = JSON.parse(f.state.archive.catalog);
  assert.deepEqual(second.spaces.map(space => space.local_capture_id), ['c0', 'c1']);
});

test('link a verified node-scoped reconstruction only when there is one matching original', async () => {
  const node = '5'.repeat(32);
  const key = node + '~room';
  for (const scenario of ['verified', 'pending', 'other', 'unscoped', 'ambiguous']) {
    const f = fixture();
    const m = f.documents.get(id);
    f.documents.clear();
    const sid = scenario === 'unscoped' ? 'room' : key;
    f.documents.set(sid, { ...m, id: sid, local_capture_id: undefined });
    f.rows[0] = { ...take(), spaceId: 'room', nodeId: scenario === 'other' ? '6'.repeat(32) : node,
      status: scenario === 'pending' ? 'completed' : 'archived' };
    if (scenario === 'ambiguous') {
      f.rows.push({ ...f.rows[0], id: 'second', fileUri: root + 'captures/second.mov' });
      f.files.set('captures/second.mov', 'video');
    }
    await f.backup.exportPhoneBackup();
    assert.equal(f.view().error, false);
    assert.ok(!f.state.archive.catalog.includes(node));
    assert.equal(JSON.parse(f.state.archive.catalog).spaces[0].local_capture_id,
      scenario === 'verified' ? 'c0' : undefined, scenario);
    assert.equal(f.view().result.missingLinks, scenario === 'ambiguous' ? 1 : 0);
  }
});

test('oversized UTF-8 metadata is rejected before creating a new SAF document', async () => {
  const f = fixture();
  const note = '海'.repeat(2000);
  f.documents.get(id).pending_pins = Array.from({ length: 1400 }, (_, i) =>
    ({ ...pin('draft' + i), photos: [], note }));
  await f.backup.exportPhoneBackup();
  assert.equal(f.view().error, true);
  assert.match(f.view().message, /容量/);
  assert.equal(f.calls.exports, 0);
});

test('temporary Expo Camera and ImagePicker take rows are scoped by UUID and preserve QuickTime type', async () => {
  const f = fixture();
  f.documents.clear();
  f.rows.length = 0;
  for (const source of ['Camera', 'ImagePicker']) {
    const path = source + '/' + takeId + '.mp4';
    f.files.set(path, 'video');
    f.rows.push({ ...take(source), status: 'retained', fileUri: cache + path });
  }
  for (const source of ['Camera/other.mp4', 'ImagePicker/other.mov', 'Camera/../setting.mp4', 'random/' + takeId + '.mp4']) {
    f.files.set(source, 'video');
    f.rows.push({ ...take(source), status: 'retained', fileUri: cache + source });
  }
  await f.backup.exportPhoneBackup();
  assert.deepEqual(f.calls.stats, ['Camera/' + takeId + '.mp4', 'ImagePicker/' + takeId + '.mp4']);
  assert.deepEqual(JSON.parse(f.state.archive.catalog).files, ['captures/c0.mp4', 'captures/c1.mov']);
  assert.equal(f.view().result.skippedTakes, 4);
});

test('permission and path checks run before any media from an untrusted local manifest is opened', async () => {
  for (const path of ['../private.jpg', 'file:///other/cover.jpg', '/absolute.jpg', 'attachments/%2e%2e/x.jpg',
    'attachments/a\\b.jpg', 'attachments/a.jpg?token=test', 'attachments/.hidden.jpg']) {
    const f = fixture();
    f.documents.get(id).pending_pins[0].photos = [path];
    await f.backup.exportPhoneBackup();
    assert.equal(f.view().error, true, path);
    assert.equal(f.calls.exports, 0);
    assert.ok(!f.calls.stats.some(p => p.includes(path)));
    assert.deepEqual(f.rows, [take()]);
  }
  const f = fixture();
  f.documents.get(id).cached_assets.splat = '../../settings.splat';
  await f.backup.exportPhoneBackup();
  assert.equal(f.calls.exports, 0);
  assert.ok(!f.calls.stats.some(p => p.includes('settings')));
});

test('even a checksum-valid forged catalog cannot select destinations, aliases, hidden records or oversized media', async () => {
  const f = fixture();
  await f.backup.exportPhoneBackup();
  const original = structuredClone(f.state.archive);
  const changes = [
    c => c.files[0] = 'captures/../../SQLite/keepspace.db',
    c => c.files[2] = c.files[1],
    c => c.files.pop(),
    c => c.files[2] = 'vault/s9/cover.jpg',
    c => c.spaces[0].assets.splat = '../scene.ply',
    c => c.spaces[0].cached_assets = { cover: 'cache.jpg' },
    c => c.spaces[0].local_capture_id = 'unknown',
    c => c.spaces[0].pending_pins[0].photos[1] = 'attachments/../../photo.png',
    c => c.spaces[0].pending_pins[0].id = '__proto__',
    c => c.spaces[0].pins[0].id = 'draft',
    c => c.spaces[0].reconstruction.engine = 'unknown',
    c => c.spaces[0].location.lat = 400,
    c => c.spaces[0].model_sha256 = digest('bad'),
    c => c.spaces[0].id = 'local~forged',
    c => c.captures[0].ext = '../secret',
    c => c.captures[0].id = 'c3',
    c => c.captures[0].durationSec = -5,
    (c, a) => a.sizes[0] = -1,
    (c, a) => a.sizes[0] = 16 * 1024 ** 3 + 1,
    (c, a) => a.hashes[0] = 'no checksum',
  ];
  for (const change of changes) {
    const a = f.state.archive = structuredClone(original);
    const c = JSON.parse(a.catalog);
    change(c, a);
    a.catalog = JSON.stringify(c);
    await f.backup.restorePhoneBackup();
    assert.equal(f.view().error, true, String(change));
    assert.equal(f.state.staged, false);
    assert.equal(f.calls.publishes, 0);
    assert.equal(f.rows.length, 1);
    assert.equal(f.documents.size, 1);
  }
  assert.equal(f.calls.discarded, changes.length);
});

test('import drops extraneous nested fields; fresh IDs cannot collide with an existing task', async () => {
  const f = fixture();
  await f.backup.exportPhoneBackup();
  const c = JSON.parse(f.state.archive.catalog);
  Object.assign(c.captures[0], { fileUri: secret, status: 'pending', nodeId: secret, captureId: secret });
  Object.assign(c.spaces[0], { urls: { splat: secret }, nodeId: secret, base_title: secret });
  c.spaces[0].pending_pins[0].sensitive = secret;
  c.spaces[0].reconstruction.token = secret;
  f.state.archive.catalog = JSON.stringify(c);
  await f.backup.restorePhoneBackup();
  assert.equal(f.view().error, false);
  assert.ok(!JSON.stringify([[...f.documents.values()][1], f.rows[1]]).includes(secret));
  const conflict = fixture({ collision: takeId });
  conflict.state.archive = f.state.archive;
  await conflict.backup.restorePhoneBackup();
  assert.equal(conflict.view().error, true);
  assert.equal(conflict.calls.publishes, 0);
});

test('a process kill during SQLite insertion replays the receipt exactly once before the orphan scan', async () => {
  const f = fixture();
  f.files.set('captures/second.mp4', 'video');
  f.rows.push(take('second', 'mp4'));
  await f.backup.exportPhoneBackup();
  const insert = f.sql.insertUploadTask;
  f.sql.insertUploadTask = async task => {
    if (f.calls.inserted === 1) throw new Error('simulated power loss');
    await insert(task);
  };
  await f.backup.restorePhoneBackup();
  assert.equal(f.view().retryRecovery, true);
  assert.equal(f.rows.length, 3);
  assert.ok(f.state.prepared);
  const firstId = f.rows[2].id;
  f.rows[2].title = 'Edited after publication';
  f.sql.insertUploadTask = insert;
  const reboot = f.open();
  await reboot.recoverPhoneBackup();
  assert.equal(reboot.phoneBackupStore.get().result.takes, 2);
  assert.equal(f.rows.length, 4);
  assert.equal(f.rows[2].title, 'Edited after publication');
  assert.equal([...f.documents.values()][1].local_capture_id, firstId);
  assert.equal(f.rows[3].capturedAt, at);
  assert.equal(f.state.prepared, null);
  await f.open().recoverPhoneBackup();
  assert.equal(f.calls.publishes, 1);
  assert.equal(f.calls.inserted, 2);
  assert.equal(f.calls.refreshes, 1);
  assert.equal(f.documents.size, 2);
});

test('an interrupted durable commit resumes instead of deleting the only recovery receipt', async () => {
  const f = fixture();
  await f.backup.exportPhoneBackup();
  const prepare = f.bridge.prepareRestore;
  f.bridge.prepareRestore = async (...args) => {
    await prepare(...args);
    throw new Error('lost acknowledgement');
  };
  await f.backup.restorePhoneBackup();
  assert.equal(f.view().retryRecovery, true);
  assert.equal(f.calls.publishes, 0);
  await f.backup.recoverPhoneBackup();
  assert.equal(f.calls.publishes, 1);
  assert.equal(f.view().retryRecovery, false);
  assert.equal(f.view().result.drafts, 1);
});

test('picker cancellation and cancellation while streaming never publish or issue concurrent operations', async () => {
  const f = fixture();
  await f.backup.restorePhoneBackup();
  assert.match(f.view().message, /取消/);
  assert.equal(f.view().error, false);
  f.bridge.exportBackup = async () => null;
  await f.backup.exportPhoneBackup();
  assert.match(f.view().message, /取消/);
  let stop;
  f.bridge.importBackup = async () => {
    f.state.listener({ phase: 'read', done: 150, total: 300 });
    return new Promise((_, reject) => { stop = reject; });
  };
  f.bridge.cancelBackup = () => stop({ code: 'ERR_BACKUP_CANCELLED' });
  const running = f.backup.restorePhoneBackup();
  assert.equal(f.view().done, 150);
  await f.backup.exportPhoneBackup();
  assert.equal(f.view().operation, 'restore');
  f.backup.cancelPhoneBackup();
  await running;
  assert.equal(f.view().operation, null);
  assert.equal(f.view().error, false);
  assert.equal(f.state.listener, null);
  assert.equal(f.calls.publishes, 0);
  assert.deepEqual(f.rows, [take()]);
});

test('empty libraries, changed files, unexpected digests and unverified output cannot claim success', async () => {
  const f = fixture();
  f.documents.clear();
  f.files.clear();
  await f.backup.exportPhoneBackup();
  assert.equal(f.calls.exports, 0);
  assert.equal(f.view().error, true);
  f.files.set('captures/' + takeId + '.mov', 'partial');
  await f.backup.exportPhoneBackup();
  assert.equal(f.calls.exports, 0);
  assert.match(f.view().message, /大小/);
  f.files.set('captures/' + takeId + '.mov', 'other');
  await f.backup.exportPhoneBackup();
  assert.match(f.view().message, /摘要/);
  assert.equal(f.view().result, null);
  f.bridge.exportBackup = async () => { throw { code: 'ERR_BACKUP_PARTIAL', message: '校验失败，请删除未完成的文件' }; };
  await f.backup.exportPhoneBackup();
  assert.equal(f.view().error, true);
  assert.match(f.view().message, /校验/);
  assert.equal(f.view().result, null);
});

test('Expo Go and non-Android platforms remain usable without native backup', async () => {
  for (const options of [{ expoGo: true }, { os: 'ios' }, { os: 'web' }]) {
    const f = fixture(options);
    assert.equal(f.backup.phoneBackupAvailable, false);
    await f.backup.recoverPhoneBackup();
    await f.backup.exportPhoneBackup();
    await f.backup.restorePhoneBackup();
    assert.equal(f.calls.exports + f.calls.imports + f.calls.refreshes, 0);
    assert.equal(f.view().operation, null);
  }
});
