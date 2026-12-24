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

import type { CapturePreset, EndpointKind, EngineName, NodeEndpoint, SpaceLocation } from '../types/contracts';
import type {
  NodeCredentials,
  PendingAttachmentRow,
  PendingSyncKind,
  PendingSyncRow,
  UploadTask,
  UploadTaskStatus,
} from '../types/local';

const DB_NAME = 'keepspace.db';
const SCHEMA_VERSION = 2;

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await migrate(db);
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
  await db.execAsync('PRAGMA journal_mode = WAL;');
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  const current = row?.user_version ?? 0;
  if (current >= SCHEMA_VERSION) return;
  if (current < 1) await migrateV1(db);
  if (current < 2) {
    // v2: per-task reconstruction engine override + per-pin change log for merge-on-push.
    const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(upload_tasks);');
    if (!cols.some((c) => c.name === 'engine')) {
      await db.execAsync('ALTER TABLE upload_tasks ADD COLUMN engine TEXT;');
    }
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS pin_changes (
        space_id TEXT NOT NULL,
        pin_id TEXT NOT NULL,
        op TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (space_id, pin_id)
      );
    `);
  }
  await db.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION};`);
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
  const [baseUrl, token, nodeName, endpointsJson] = await Promise.all([
    getSetting('node_url'),
    getSetting('node_token'),
    getSetting('node_name'),
    getSetting('node_endpoints'),
  ]);
  if (!baseUrl || !token) return null;
  const endpoints = parseEndpoints(endpointsJson);
  return endpoints ? { baseUrl, token, nodeName, endpoints } : { baseUrl, token, nodeName };
}

export async function saveCredentials(creds: NodeCredentials): Promise<void> {
  await setSetting('node_url', creds.baseUrl);
  await setSetting('node_token', creds.token);
  if (creds.nodeName) await setSetting('node_name', creds.nodeName);
  else await deleteSetting('node_name');
  if (creds.endpoints && creds.endpoints.length > 0) {
    await setSetting('node_endpoints', JSON.stringify(creds.endpoints));
  } else {
    await deleteSetting('node_endpoints');
  }
}

export async function clearCredentials(): Promise<void> {
  await Promise.all([
    deleteSetting('node_url'),
    deleteSetting('node_token'),
    deleteSetting('node_name'),
    deleteSetting('node_endpoints'),
  ]);
}

// ---------------------------------------------------------------------------
// upload_tasks
// ---------------------------------------------------------------------------

interface UploadTaskRow {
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
    id: row.id,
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
    `INSERT INTO upload_tasks (id, file_uri, filename, total_size, chunk_size, sha256, title, captured_at,
      location_json, extract_audio, preset, engine, duration_sec, upload_id, total_chunks, received_chunks_json,
      hashed_bytes, status, job_id, space_id, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    task.id,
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
    task.status,
    task.jobId,
    task.spaceId,
    task.error,
    task.createdAt,
    task.updatedAt,
  );
}

export type UploadTaskPatch = Partial<
  Pick<
    UploadTask,
    | 'sha256'
    | 'uploadId'
    | 'chunkSize'
    | 'totalChunks'
    | 'receivedChunks'
    | 'hashedBytes'
    | 'status'
    | 'jobId'
    | 'spaceId'
    | 'error'
  >
>;

const PATCH_COLUMNS: Record<keyof UploadTaskPatch, string> = {
  sha256: 'sha256',
  uploadId: 'upload_id',
  chunkSize: 'chunk_size',
  totalChunks: 'total_chunks',
  receivedChunks: 'received_chunks_json',
  hashedBytes: 'hashed_bytes',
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
    values.push(Array.isArray(value) ? JSON.stringify(value) : value);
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
  await db.runAsync(
    `INSERT INTO pending_sync (space_id, kind, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(space_id, kind) DO UPDATE SET updated_at = excluded.updated_at`,
    spaceId,
    kind,
    new Date().toISOString(),
  );
}

export async function listPendingSync(): Promise<PendingSyncRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ space_id: string; kind: PendingSyncKind; updated_at: string }>(
    'SELECT space_id, kind, updated_at FROM pending_sync ORDER BY updated_at ASC',
  );
  return rows.map((r) => ({ spaceId: r.space_id, kind: r.kind, updatedAt: r.updated_at }));
}

/** Clears a dirty flag only if it was not re-dirtied after `since` (edits made during a push survive). */
export async function clearDirty(spaceId: string, kind: PendingSyncKind, since: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    'DELETE FROM pending_sync WHERE space_id = ? AND kind = ? AND updated_at <= ?',
    spaceId,
    kind,
    since,
  );
}

export async function clearAllForSpace(spaceId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM pending_sync WHERE space_id = ?', spaceId);
  await db.runAsync('DELETE FROM pending_attachments WHERE space_id = ?', spaceId);
  await db.runAsync('DELETE FROM pin_changes WHERE space_id = ?', spaceId);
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
}

export async function recordPinChange(spaceId: string, pinId: string, op: PinChangeOp): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO pin_changes (space_id, pin_id, op, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(space_id, pin_id) DO UPDATE SET op = excluded.op, updated_at = excluded.updated_at`,
    spaceId,
    pinId,
    op,
    new Date().toISOString(),
  );
}

export async function listPinChanges(spaceId: string): Promise<PinChangeRow[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ pin_id: string; op: string; updated_at: string }>(
    'SELECT pin_id, op, updated_at FROM pin_changes WHERE space_id = ? ORDER BY updated_at ASC',
    spaceId,
  );
  return rows.map((r) => ({ pinId: r.pin_id, op: r.op === 'delete' ? 'delete' : 'upsert', updatedAt: r.updated_at }));
}

/** Drops change entries pushed successfully; entries recorded after `since` survive. */
export async function clearPinChanges(spaceId: string, since: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM pin_changes WHERE space_id = ? AND updated_at <= ?', spaceId, since);
}
