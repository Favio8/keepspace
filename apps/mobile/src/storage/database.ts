/**
 * expo-sqlite persistence for phone-local volatile state:
 *  - settings         : node credentials + preferences (key/value)
 *  - upload_tasks     : resumable chunked upload sessions (survive app kill)
 *  - pending_sync     : dirty pins / camera edits waiting to be pushed to the Worker
 *  - pending_attachments : locally added pin photos not yet uploaded
 *  - pin_changes    : per-pin local upserts / deletions since the last successful push, so the
 *                     push can merge with desktop-side pin edits instead of blindly overwriting
 *
 * The phone Vault folder (localVault.ts) remains the source of truth for space content;
 * SQLite only tracks "what still needs to happen".
 */
import * as SQLite from 'expo-sqlite';

import type { CapturePreset, EndpointKind, EngineName, NodeEndpoint, SpaceLocation, Manifest, MemoryPin, PinOperation } from '../types/contracts';
import { randomId } from '../utils/ids';
import type {
  NodeCredentials,
  PendingAttachmentRow,
  PendingSyncKind,
  PendingSyncRow,
  UploadTask,
  UploadTaskStatus,
} from '../types/local';

const DB_NAME = 'keepspace.db';
const SCHEMA_VERSION = 6;
const SYNC_REV_KEY = '_sync_rev';

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let txTail: Promise<unknown> = Promise.resolve();

function withWriteTx<T>(db: SQLite.SQLiteDatabase, fn: (txn: SQLite.SQLiteDatabase) => Promise<T>): Promise<T> {
  const run = txTail.then(async () => {
    let out!: T;
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync('PRAGMA busy_timeout = 5000;');
      out = await fn(txn);
    });
    return out;
  });
  txTail = run.catch(() => undefined);
  return run;
}

export function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await db.execAsync('PRAGMA busy_timeout = 5000;');
      await db.execAsync('PRAGMA journal_mode = WAL;');
      await migrate(db);
      const saved = await db.getAllAsync<{space_id: string; document: string; rev: number}>(
        'SELECT space_id, document, rev FROM manifest_journal',
      );
      for (const row of saved) staged.set(row.space_id, {document: row.document, rev: row.rev});
      return db;
    })().catch((e: unknown) => {
      // Never cache a rejected open/migrate: the next caller retries instead of failing forever.
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

async function migrate(db: SQLite.SQLiteDatabase): Promise<void> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  const current = row?.user_version ?? 0;
  if (current >= SCHEMA_VERSION) return;
  await withWriteTx(db, async (txn) => {
    const innerRow = await txn.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
    const ver = innerRow?.user_version ?? 0;
    if (ver >= SCHEMA_VERSION) return;
    if (ver < 1) await migrateV1(txn);
    if (ver < 2) {
      // v2: per-task reconstruction engine override + per-pin change log for merge-on-push.
      const cols = await txn.getAllAsync<{ name: string }>('PRAGMA table_info(upload_tasks);');
      if (!cols.some((c) => c.name === 'engine')) {
        await txn.execAsync('ALTER TABLE upload_tasks ADD COLUMN engine TEXT;');
      }
      await txn.execAsync(`
        CREATE TABLE IF NOT EXISTS pin_changes (
          space_id TEXT NOT NULL,
          pin_id TEXT NOT NULL,
          op TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (space_id, pin_id)
        );
      `);
    }
    if (ver < 3) {
      // v3: checkpointable incremental SHA-256 on upload_tasks + monotonic integer rev for sync tables.
      const taskCols = await txn.getAllAsync<{ name: string }>('PRAGMA table_info(upload_tasks);');
      if (!taskCols.some((c) => c.name === 'sha256_state')) {
        await txn.execAsync('ALTER TABLE upload_tasks ADD COLUMN sha256_state TEXT;');
      }
      if (!taskCols.some((c) => c.name === 'sha256_chunks')) {
        await txn.execAsync('ALTER TABLE upload_tasks ADD COLUMN sha256_chunks INTEGER NOT NULL DEFAULT 0;');
      }
      const syncCols = await txn.getAllAsync<{ name: string }>('PRAGMA table_info(pending_sync);');
      if (!syncCols.some((c) => c.name === 'rev')) {
        await txn.execAsync('ALTER TABLE pending_sync ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;');
        await txn.execAsync('UPDATE pending_sync SET rev = rowid WHERE rev = 0;');
      }
      const pinCols = await txn.getAllAsync<{ name: string }>('PRAGMA table_info(pin_changes);');
      if (!pinCols.some((c) => c.name === 'rev')) {
        await txn.execAsync('ALTER TABLE pin_changes ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;');
        await txn.execAsync('UPDATE pin_changes SET rev = rowid WHERE rev = 0;');
      }
      const maxSync = await txn.getFirstAsync<{ m: number | null }>('SELECT MAX(rev) AS m FROM pending_sync;');
      const maxPin = await txn.getFirstAsync<{ m: number | null }>('SELECT MAX(rev) AS m FROM pin_changes;');
      const existingSeq = await txn.getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key = ?', SYNC_REV_KEY);
      const seed = Math.max(
        maxSync?.m ?? 0,
        maxPin?.m ?? 0,
        existingSeq ? Number.parseInt(existingSeq.value, 10) || 0 : 0,
      );
      await txn.runAsync(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        SYNC_REV_KEY,
        String(seed),
      );
    }
    if (ver < 4) {
      await txn.execAsync("ALTER TABLE upload_tasks ADD COLUMN node_id TEXT;");
      await txn.runAsync("UPDATE upload_tasks SET status='paused', error=? WHERE status NOT IN ('completed','cancelled')", '已手动暂停');
    }
    if (ver < 5) {
      await txn.execAsync(`
        ALTER TABLE pin_changes ADD COLUMN operation_id TEXT;
        ALTER TABLE pin_changes ADD COLUMN baseline TEXT;
        ALTER TABLE pin_changes ADD COLUMN frame TEXT;
        CREATE TABLE manifest_journal(space_id TEXT PRIMARY KEY, document TEXT NOT NULL, rev INTEGER NOT NULL);
        CREATE TABLE pin_batches(space_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE cache_policy(space_id TEXT PRIMARY KEY, manual INTEGER NOT NULL DEFAULT 0,
          snapshot TEXT, checked INTEGER NOT NULL DEFAULT 0);
        INSERT OR IGNORE INTO pending_sync(space_id,kind,updated_at,rev)
          SELECT space_id,'pins',MAX(updated_at),MAX(rev) FROM pin_changes GROUP BY space_id;
      `);
    }
    if (ver < 6) {
      await txn.execAsync(`
        ALTER TABLE upload_tasks ADD COLUMN capture_id TEXT;
        ALTER TABLE pin_changes ADD COLUMN reposition INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE device_jobs (
          take_id TEXT PRIMARY KEY,
          space_id TEXT NOT NULL,
          state TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL
        );
      `);
    }
    await txn.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  });
}

async function nextSyncRev(db: SQLite.SQLiteDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key = ?', SYNC_REV_KEY);
  const next = (row ? Number.parseInt(row.value, 10) || 0 : 0) + 1;
  await db.runAsync(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    SYNC_REV_KEY,
    String(next),
  );
  return next;
}

async function migrateV1(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS upload_tasks (
      id TEXT PRIMARY KEY NOT NULL,
      file_uri TEXT NOT NULL,
      filename TEXT NOT NULL,
      total_size INTEGER NOT NULL,
      chunk_size INTEGER NOT NULL,
      sha256 TEXT,
      title TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      location_json TEXT,
      extract_audio INTEGER NOT NULL DEFAULT 1,
      preset TEXT NOT NULL DEFAULT 'balanced',
      duration_sec REAL NOT NULL DEFAULT 0,
      upload_id TEXT,
      total_chunks INTEGER NOT NULL DEFAULT 0,
      received_chunks_json TEXT NOT NULL DEFAULT '[]',
      hashed_bytes INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      job_id TEXT,
      space_id TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_sync (
      space_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (space_id, kind)
    );
    CREATE TABLE IF NOT EXISTS pending_attachments (
      space_id TEXT NOT NULL,
      local_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (space_id, local_path)
    );
  `);
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

export async function getSetting(key: string): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  );
}

export async function deleteSetting(key: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM settings WHERE key = ?', key);
}

export async function temporaryTakes(): Promise<string[]> {
  const rows = await (
    await getDb()
  ).getAllAsync<{ value: string }>("SELECT value FROM settings WHERE key LIKE 'temporary-take:%'");
  return rows.map((r) => r.value);
}

const VALID_ENDPOINT_KINDS: ReadonlySet<string> = new Set<EndpointKind>([
  'usb',
  'lan',
  'tailscale',
  'tunnel',
  'custom',
]);

function parseEndpoints(json: string | null): NodeEndpoint[] | undefined {
  if (!json) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return undefined;
    const out: NodeEndpoint[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.url !== 'string' || !rec.url.trim()) continue;
      if (typeof rec.kind !== 'string' || !VALID_ENDPOINT_KINDS.has(rec.kind)) continue;
      const ep: NodeEndpoint = { kind: rec.kind as EndpointKind, url: rec.url };
      if (typeof rec.label === 'string' && rec.label.trim()) ep.label = rec.label;
      out.push(ep);
    }
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

export async function loadCredentials(): Promise<NodeCredentials | null> {
  const [baseUrl, token, nodeName, endpointsJson, nodeId, owner] = await Promise.all([
    getSetting('node_url'),
    getSetting('node_token'),
    getSetting('node_name'),
    getSetting('node_endpoints'), getSetting('node_id'), getSetting('legacy_owner'),
  ]);
  if (!baseUrl || !token) return null;
  const endpoints = parseEndpoints(endpointsJson);
  return { baseUrl, token, nodeName, endpoints, nodeId: nodeId ?? undefined, legacy: !!nodeId && nodeId === owner };
}

export async function saveCredentials(creds: NodeCredentials): Promise<void> {
  const db = await getDb();
  await withWriteTx(db, async (txn) => {
    await txn.runAsync(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'node_url',
      creds.baseUrl,
    );
    await txn.runAsync(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'node_token',
      creds.token,
    );
    if (creds.nodeId) {
      await txn.runAsync("INSERT OR REPLACE INTO settings (key,value) VALUES ('node_id',?)", creds.nodeId);
      if (creds.legacy) await txn.runAsync("INSERT OR IGNORE INTO settings (key,value) VALUES ('legacy_owner',?)", creds.nodeId);
    }
    if (creds.nodeName) {
      await txn.runAsync(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'node_name',
        creds.nodeName,
      );
    } else {
      await txn.runAsync('DELETE FROM settings WHERE key = ?', 'node_name');
    }
    if (creds.endpoints && creds.endpoints.length > 0) {
      await txn.runAsync(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'node_endpoints',
        JSON.stringify(creds.endpoints),
      );
    } else {
      await txn.runAsync('DELETE FROM settings WHERE key = ?', 'node_endpoints');
    }
  });
}

export async function clearCredentials(): Promise<void> {
  const db = await getDb();
  await withWriteTx(db, async (txn) => {
    await txn.runAsync(
      "DELETE FROM settings WHERE key IN ('node_url', 'node_token', 'node_name', 'node_endpoints', 'node_id')",
    );
  });
}

// ---------------------------------------------------------------------------
// upload_tasks
// ---------------------------------------------------------------------------

interface UploadTaskRow {
  capture_id: string | null;
  node_id: string | null;
  id: string;
  file_uri: string;
  filename: string;
  total_size: number;
  chunk_size: number;
  sha256: string | null;
  title: string;
  captured_at: string;
  location_json: string | null;
  extract_audio: number;
  preset: string;
  engine: string | null;
  duration_sec: number;
  upload_id: string | null;
  total_chunks: number;
  received_chunks_json: string;
  hashed_bytes: number;
  sha256_state: string | null;
  sha256_chunks: number;
  status: string;
  job_id: string | null;
  space_id: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

function parseChunks(json: string): number[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((n): n is number => typeof n === 'number') : [];
  } catch {
    return [];
  }
}

function parseLocation(json: string | null): SpaceLocation | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as SpaceLocation;
  } catch {
    return null;
  }
}

function toPreset(value: string): CapturePreset {
  return value === 'fast' || value === 'high' ? value : 'balanced';
}

function toEngine(value: string | null): EngineName | null {
  return value === 'mock' || value === 'brush' || value === 'gsplat' ? value : null;
}

function rowToTask(row: UploadTaskRow): UploadTask {
  return {
    captureId: row.capture_id ?? null,
    id: row.id,
    nodeId: row.node_id,
    fileUri: row.file_uri,
    filename: row.filename,
    totalSize: row.total_size,
    chunkSize: row.chunk_size,
    sha256: row.sha256,
    title: row.title,
    capturedAt: row.captured_at,
    location: parseLocation(row.location_json),
    extractAudio: row.extract_audio === 1,
    preset: toPreset(row.preset),
    engine: toEngine(row.engine ?? null),
    durationSec: row.duration_sec,
    uploadId: row.upload_id,
    totalChunks: row.total_chunks,
    receivedChunks: parseChunks(row.received_chunks_json),
    hashedBytes: row.hashed_bytes,
    sha256State: row.sha256_state ?? null,
    sha256Chunks: row.sha256_chunks ?? 0,
    status: row.status as UploadTaskStatus,
    jobId: row.job_id,
    spaceId: row.space_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function insertUploadTask(task: UploadTask): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO upload_tasks (id, node_id, file_uri, filename, total_size, chunk_size, sha256, title, captured_at,
      location_json, extract_audio, preset, engine, duration_sec, upload_id, total_chunks, received_chunks_json,
      hashed_bytes, sha256_state, sha256_chunks, status, job_id, space_id, error, created_at, updated_at, capture_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    task.id,
    task.nodeId,
    task.fileUri,
    task.filename,
    task.totalSize,
    task.chunkSize,
    task.sha256,
    task.title,
    task.capturedAt,
    task.location ? JSON.stringify(task.location) : null,
    task.extractAudio ? 1 : 0,
    task.preset,
    task.engine,
    task.durationSec,
    task.uploadId,
    task.totalChunks,
    JSON.stringify(task.receivedChunks),
    task.hashedBytes,
    task.sha256State,
    task.sha256Chunks,
    task.status,
    task.jobId,
    task.spaceId,
    task.error,
    task.createdAt,
    task.updatedAt,
    task.captureId ?? null,
  );
}

export type UploadTaskPatch = Partial<
  Pick<
    UploadTask,
    | 'nodeId'
    | 'captureId'
    | 'fileUri'
    | 'filename'
    | 'totalSize'
    | 'title'
    | 'location'
    | 'extractAudio'
    | 'preset'
    | 'engine'
    | 'durationSec'
    | 'sha256'
    | 'uploadId'
    | 'chunkSize'
    | 'totalChunks'
    | 'receivedChunks'
    | 'hashedBytes'
    | 'sha256State'
    | 'sha256Chunks'
    | 'status'
    | 'jobId'
    | 'spaceId'
    | 'error'
  >
>;

const PATCH_COLUMNS: Record<keyof UploadTaskPatch, string> = {
  captureId: 'capture_id',
  fileUri: 'file_uri',
  filename: 'filename',
  totalSize: 'total_size',
  title: 'title',
  location: 'location_json',
  extractAudio: 'extract_audio',
  preset: 'preset',
  engine: 'engine',
  durationSec: 'duration_sec',
  nodeId: 'node_id',
  sha256: 'sha256',
  uploadId: 'upload_id',
  chunkSize: 'chunk_size',
  totalChunks: 'total_chunks',
  receivedChunks: 'received_chunks_json',
  hashedBytes: 'hashed_bytes',
  sha256State: 'sha256_state',
  sha256Chunks: 'sha256_chunks',
  status: 'status',
  jobId: 'job_id',
  spaceId: 'space_id',
  error: 'error',
};

export async function updateUploadTask(id: string, patch: UploadTaskPatch): Promise<void> {
  const sets: string[] = [];
  const values: SQLite.SQLiteBindValue[] = [];
  for (const key of Object.keys(patch) as Array<keyof UploadTaskPatch>) {
    const value = patch[key];
    if (value === undefined) continue;
    sets.push(`${PATCH_COLUMNS[key]} = ?`);
    values.push(typeof value === 'boolean' ? Number(value)
      : value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
  }
  if (sets.length === 0) return;
  sets.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);
  const db = await getDb();
  await db.runAsync(`UPDATE upload_tasks SET ${sets.join(', ')} WHERE id = ?`, values);
}

export async function listUploadTasks(): Promise<UploadTask[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<UploadTaskRow>('SELECT * FROM upload_tasks ORDER BY created_at ASC');
  return rows.map(rowToTask);
}

export async function getUploadTask(id: string): Promise<UploadTask | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<UploadTaskRow>('SELECT * FROM upload_tasks WHERE id = ?', id);
  return row ? rowToTask(row) : null;
}

export async function deleteUploadTask(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM upload_tasks WHERE id = ?', id);
}

// ---------------------------------------------------------------------------
// pending_sync / pending_attachments
// ---------------------------------------------------------------------------

export async function markDirty(spaceId: string, kind: PendingSyncKind): Promise<void> {
  const db = await getDb();
  await withWriteTx(db, async (txn) => {
    const rev = await nextSyncRev(txn);
    await txn.runAsync(
      `INSERT INTO pending_sync (space_id, kind, updated_at, rev) VALUES (?, ?, ?, ?)
       ON CONFLICT(space_id, kind) DO UPDATE SET updated_at = excluded.updated_at, rev = excluded.rev`,
      spaceId,
      kind,
      new Date().toISOString(),
      rev,
    );
  });
}

export async function listPendingSync(): Promise<PendingSyncRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ space_id: string; kind: PendingSyncKind; updated_at: string; rev: number }>(
    'SELECT space_id, kind, updated_at, rev FROM pending_sync ORDER BY rev ASC, updated_at ASC',
  );
  return rows.map((r) => ({ spaceId: r.space_id, kind: r.kind, updatedAt: r.updated_at, rev: r.rev }));
}

export async function dirtyKindsForSpace(spaceId: string): Promise<Set<PendingSyncKind>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ kind: PendingSyncKind }>(
    'SELECT kind FROM pending_sync WHERE space_id = ?',
    spaceId,
  );
  return new Set(rows.map((r) => r.kind));
}

/** Clears a dirty flag only if it was not re-dirtied at a newer monotonic rev (edits during a push survive). */
export async function clearDirty(spaceId: string, kind: PendingSyncKind, maxRev: number): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'DELETE FROM pending_sync WHERE space_id = ? AND kind = ? AND rev <= ?',
    spaceId,
    kind,
    maxRev,
  );
}

export async function clearAllForSpace(spaceId: string): Promise<void> {
  const db = await getDb();
  await withWriteTx(db, async (txn) => {
    await txn.runAsync('DELETE FROM pending_sync WHERE space_id = ?', spaceId);
    await txn.runAsync('DELETE FROM pending_attachments WHERE space_id = ?', spaceId);
    await txn.runAsync('DELETE FROM pin_changes WHERE space_id = ?', spaceId);
    await txn.runAsync('DELETE FROM pin_batches WHERE space_id = ?', spaceId);
    await txn.runAsync('DELETE FROM manifest_journal WHERE space_id = ?', spaceId);
    await txn.runAsync('DELETE FROM cache_policy WHERE space_id = ?', spaceId);
    await txn.runAsync('DELETE FROM device_jobs WHERE space_id = ?', spaceId);
  });
  staged.delete(spaceId);
}

export async function addPendingAttachment(spaceId: string, localPath: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'INSERT OR IGNORE INTO pending_attachments (space_id, local_path, created_at) VALUES (?, ?, ?)',
    spaceId,
    localPath,
    new Date().toISOString(),
  );
}

export async function listPendingAttachments(spaceId: string): Promise<PendingAttachmentRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ space_id: string; local_path: string; created_at: string }>(
    'SELECT space_id, local_path, created_at FROM pending_attachments WHERE space_id = ? ORDER BY created_at ASC',
    spaceId,
  );
  return rows.map((r) => ({ spaceId: r.space_id, localPath: r.local_path, createdAt: r.created_at }));
}

export async function removePendingAttachment(spaceId: string, localPath: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'DELETE FROM pending_attachments WHERE space_id = ? AND local_path = ?',
    spaceId,
    localPath,
  );
}

export async function dirtySpaceIds(): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ space_id: string }>(
    'SELECT space_id FROM pending_sync UNION SELECT space_id FROM pending_attachments',
  );
  return new Set(rows.map((r) => r.space_id));
}

// ---------------------------------------------------------------------------
// pin_changes (local per-pin edit log, consumed by the merge-on-push in syncService)
// ---------------------------------------------------------------------------

export type PinChangeOp = 'upsert' | 'delete';

export interface PinChangeRow {
  pinId: string;
  op: PinChangeOp;
  updatedAt: string;
  rev: number;
  operationId?: string;
  before?: MemoryPin | null;
  frame?: string;
  reposition?: boolean;
}

export async function recordPinChange(spaceId: string, pinId: string, op: PinChangeOp): Promise<void> {
  const db = await getDb();
  await withWriteTx(db, async (txn) => {
    const rev = await nextSyncRev(txn);
    await txn.runAsync(
      `INSERT INTO pin_changes (space_id, pin_id, op, updated_at, rev) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space_id, pin_id) DO UPDATE SET op = excluded.op, updated_at = excluded.updated_at, rev = excluded.rev`,
      spaceId,
      pinId,
      op,
      new Date().toISOString(),
      rev,
    );
  });
}

export async function listPinChanges(spaceId: string): Promise<PinChangeRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    pin_id: string;
    op: string;
    updated_at: string;
    rev: number;
    operation_id: string | null;
    baseline: string | null;
    frame: string | null;
    reposition: number;
  }>('SELECT * FROM pin_changes WHERE space_id = ? ORDER BY rev ASC, updated_at ASC', spaceId);
  return rows.map((r) => ({
    pinId: r.pin_id,
    operationId: r.operation_id ?? undefined,
    before: r.baseline === null ? undefined : JSON.parse(r.baseline),
    frame: r.frame ?? undefined,
    ...(r.reposition ? { reposition: true } : {}),
    op: r.op === 'delete' ? 'delete' : 'upsert',
    updatedAt: r.updated_at,
    rev: r.rev,
  }));
}

export interface PinBatch {
  rev: number;
  changes: PinOperation[];
}

export async function getPinBatch(id: string): Promise<PinBatch | null> {
  const row = await (
    await getDb()
  ).getFirstAsync<{ payload: string }>('SELECT payload FROM pin_batches WHERE space_id=?', id);
  return row ? JSON.parse(row.payload) : null;
}

export async function storePinBatch(id: string, batch: PinBatch): Promise<void> {
  await (await getDb()).runAsync('INSERT INTO pin_batches VALUES (?,?)', id, JSON.stringify(batch));
}

type LocalEdit = {
  kind: PendingSyncKind;
  pin?: { id: string; before: MemoryPin | null; frame: string; op: PinChangeOp; reposition?: boolean };
  attachments?: string[];
};
type PinCommit = { batchDone: true; remaining: PinChangeRow[] };
type Staged = { document: string; rev: number };
const staged = new Map<string, Staged>();
export const pendingWrite = (id: string): Staged | undefined => staged.get(id);
export const pendingWriteIds = (): string[] => [...staged.keys()];

/** One transaction records both the exact document and its outbox mutation.
 * Call only under the per-space lock, after reading any interrupted prior write. */
export async function stageDocument(doc: Manifest, change: LocalEdit | PinCommit): Promise<void> {
  const key = doc.id;
  const db = await getDb();
  const document = JSON.stringify(doc);
  const now = new Date().toISOString();
  const rev = await withWriteTx(db, async (tx) => {
    const seq = await nextSyncRev(tx);
    // Phone-owned albums have no remote recipient. Still journal the complete
    // document so a crash before the atomic rename cannot lose an offline edit.
    if (key.startsWith('local~')) {
      await tx.runAsync('INSERT OR REPLACE INTO manifest_journal VALUES (?,?,?)', key, document, seq);
      return seq;
    }
    if ('batchDone' in change) {
      await tx.runAsync('DELETE FROM pin_batches WHERE space_id=?', key);
      await tx.runAsync('DELETE FROM pin_changes WHERE space_id=?', key);
      await tx.runAsync("DELETE FROM pending_sync WHERE space_id=? AND kind='pins'", key);
      for (const row of change.remaining) {
        await tx.runAsync(
          'INSERT INTO pin_changes(space_id,pin_id,op,updated_at,rev,operation_id,baseline,frame,reposition) VALUES (?,?,?,?,?,?,?,?,?)',
          key,
          row.pinId,
          row.op,
          now,
          row.rev,
          row.operationId ?? randomId('op', 32),
          row.before === undefined ? null : JSON.stringify(row.before),
          row.frame ?? null,
          row.reposition ? 1 : 0,
        );
      }
      if (change.remaining.length) {
        await tx.runAsync(
          "INSERT INTO pending_sync(space_id,kind,updated_at,rev) VALUES (?,'pins',?,?)",
          key,
          now,
          seq,
        );
      }
    } else {
      const pin = change.pin;
      if (pin) {
        // The opening baseline survives multiple offline edits. An in-flight batch
        // retains the previous operation independently until its receipt arrives.
        await tx.runAsync(
          `INSERT INTO pin_changes(space_id,pin_id,op,updated_at,rev,operation_id,baseline,frame,reposition)
           VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(space_id,pin_id) DO UPDATE SET
           op=excluded.op,updated_at=excluded.updated_at,rev=excluded.rev,operation_id=excluded.operation_id,
           reposition=CASE WHEN excluded.op='delete' THEN 0 ELSE MAX(pin_changes.reposition, excluded.reposition) END,
           frame=excluded.frame,baseline=COALESCE(pin_changes.baseline,excluded.baseline)`,
          key,
          pin.id,
          pin.op,
          now,
          seq,
          randomId('op', 32),
          JSON.stringify(pin.before),
          pin.frame,
          pin.reposition ? 1 : 0,
        );
      }
      for (const rel of change.attachments ?? []) {
        await tx.runAsync('INSERT OR IGNORE INTO pending_attachments VALUES (?,?,?)', key, rel, now);
      }
      await tx.runAsync(
        'INSERT OR REPLACE INTO pending_sync(space_id,kind,updated_at,rev) VALUES (?,?,?,?)',
        key,
        change.kind,
        now,
        seq,
      );
    }
    await tx.runAsync('INSERT OR REPLACE INTO manifest_journal VALUES (?,?,?)', key, document, seq);
    return seq;
  });
  staged.set(key, { document, rev });
}

export async function finishDocument(id: string, rev: number): Promise<void> {
  await (await getDb()).runAsync('DELETE FROM manifest_journal WHERE space_id=? AND rev=?', id, rev);
  if (staged.get(id)?.rev === rev) staged.delete(id);
}

export async function confirmOldDeletes(id: string, remote: MemoryPin[], keepDeletion: boolean): Promise<void> {
  const db = await getDb();
  await withWriteTx(db, async (tx) => {
    const rows = await tx.getAllAsync<{ pin_id: string }>(
      "SELECT pin_id FROM pin_changes WHERE space_id=? AND op='delete' AND baseline IS NULL",
      id,
    );
    for (const row of rows) {
      const old = remote.find((pin) => pin.id === row.pin_id);
      if (keepDeletion && old) {
        await tx.runAsync(
          'UPDATE pin_changes SET baseline=?,operation_id=? WHERE space_id=? AND pin_id=?',
          JSON.stringify(old),
          randomId('op', 32),
          id,
          row.pin_id,
        );
      } else {
        await tx.runAsync('DELETE FROM pin_changes WHERE space_id=? AND pin_id=?', id, row.pin_id);
      }
    }
    await tx.runAsync(
      `DELETE FROM pending_sync WHERE space_id=? AND kind='pins'
        AND NOT EXISTS(SELECT 1 FROM pin_changes WHERE space_id=?)`,
      id,
      id,
    );
  });
}

export async function oldDeletionSpaces(): Promise<string[]> {
  const rows = await (
    await getDb()
  ).getAllAsync<{ space_id: string }>(
    "SELECT DISTINCT space_id FROM pin_changes WHERE op='delete' AND baseline IS NULL",
  );
  return rows.map((r) => r.space_id);
}

export type CachePolicy = { space_id: string; manual: number; snapshot: string | null; checked: number };
export async function manualCacheOnly(spaceId: string): Promise<boolean> {
  const row = await (
    await getDb()
  ).getFirstAsync<{ manual: number }>('SELECT manual FROM cache_policy WHERE space_id=?', spaceId);
  return row?.manual === 1;
}

export async function cachePolicies(): Promise<Map<string, CachePolicy>> {
  const rows = await (await getDb()).getAllAsync<CachePolicy>('SELECT * FROM cache_policy');
  return new Map(rows.map((r) => [r.space_id, r]));
}

export async function setCacheManual(spaceId: string, manual: boolean): Promise<void> {
  await (
    await getDb()
  ).runAsync(
    `INSERT INTO cache_policy(space_id,manual) VALUES (?,?) ON CONFLICT(space_id)
     DO UPDATE SET manual=excluded.manual,snapshot=NULL,checked=0`,
    spaceId,
    manual ? 1 : 0,
  );
}

export async function noteCacheChecked(spaceId: string, snapshot: string | undefined): Promise<void> {
  await (
    await getDb()
  ).runAsync(
    `INSERT INTO cache_policy(space_id,snapshot,checked) VALUES (?,?,?) ON CONFLICT(space_id)
     DO UPDATE SET snapshot=excluded.snapshot,checked=excluded.checked`,
    spaceId,
    snapshot ?? null,
    Date.now(),
  );
}
