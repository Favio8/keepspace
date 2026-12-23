/**
 * Paired Worker node: credentials, live connection status and heartbeat.
 * Offline is a normal state here: failures only flip `connection` to 'offline'.
 */
import { AppState, type AppStateStatus } from 'react-native';

import { createStore } from '../state/store';
import { clearCredentials, getSetting, loadCredentials, saveCredentials, setSetting } from '../storage/database';
import type { HealthResponse, PairingInfo } from '../types/contracts';
import type { NodeConnection, NodeCredentials } from '../types/local';
import { normalizeBaseUrl } from '../utils/pairing';
import { ApiClient, PAIRING_TIMEOUT_MS, toApiError } from './apiClient';

export interface NodeState {
  ready: boolean;
  creds: NodeCredentials | null;
  connection: NodeConnection;
  health: HealthResponse | null;
  pairing: PairingInfo | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  /** Bumped on every successful pairing (QR, deep link, manual), even when the creds are unchanged. */
  pairedAt: number | null;
}

export interface PrefsState {
  gyroParallax: boolean;
}

export const nodeStore = createStore<NodeState>({
  ready: false,
  creds: null,
  connection: 'unpaired',
  health: null,
  pairing: null,
  lastCheckedAt: null,
  lastError: null,
  pairedAt: null,
});

export const prefsStore = createStore<PrefsState>({ gyroParallax: true });

type OnlineListener = () => void;
const onlineListeners = new Set<OnlineListener>();

/** Fires whenever the node transitions offline/unknown -> online (used to resume uploads & sync). */
export function onNodeOnline(listener: OnlineListener): () => void {
  onlineListeners.add(listener);
  return () => {
    onlineListeners.delete(listener);
  };
}

export function getClient(): ApiClient | null {
  const { creds } = nodeStore.get();
  return creds ? new ApiClient(creds) : null;
}

export function isOnline(): boolean {
  return nodeStore.get().connection === 'online';
}

let checking: Promise<void> | null = null;

/** True while the Node & Settings screen is visible: only then is the heavier /api/pairing/info polled. */
let detailWanted = false;
/** True while a video is being recorded: background heartbeat / job polling pause to keep CPU for the camera. */
let captureActive = false;

export function setNodeDetailActive(active: boolean): void {
  detailWanted = active;
}

export function setCaptureActive(active: boolean): void {
  captureActive = active;
}

export function isCaptureActive(): boolean {
  return captureActive;
}

export interface CheckOptions {
  /** Also refresh CPU / RAM / disk stats (`GET /api/pairing/info`). */
  detail?: boolean;
}

export function checkNode(opts: CheckOptions = {}): Promise<void> {
  if (checking) return checking;
  checking = (async () => {
    const client = getClient();
    if (!client) {
      nodeStore.set({ connection: 'unpaired', health: null, pairing: null });
      return;
    }
    const wasOnline = isOnline();
    try {
      const health = await client.health(PAIRING_TIMEOUT_MS);
      let pairing: PairingInfo | null = nodeStore.get().pairing;
      // Health alone proves reachability; the stats call is only worth it when someone looks at
      // it (or once, to learn the node name / engines after pairing).
      if (opts.detail || detailWanted || !pairing) {
        try {
          pairing = await client.pairingInfo(PAIRING_TIMEOUT_MS);
        } catch {
          // Stats are best-effort.
        }
      }
      nodeStore.set({ connection: 'online', health, pairing, lastCheckedAt: Date.now(), lastError: null });
      if (!wasOnline) onlineListeners.forEach((l) => l());
    } catch (e) {
      nodeStore.set({ connection: 'offline', lastCheckedAt: Date.now(), lastError: toApiError(e).message });
    } finally {
      checking = null;
    }
  })();
  return checking;
}

/** Calls `GET /api/pairing/info` with the token (3s timeout) and persists on success. */
export async function testAndSaveConnection(rawUrl: string, token: string): Promise<PairingInfo> {
  const baseUrl = normalizeBaseUrl(rawUrl);
  const client = new ApiClient({ baseUrl, token: token.trim() });
  const info = await client.pairingInfo(PAIRING_TIMEOUT_MS);
  const creds: NodeCredentials = { baseUrl, token: token.trim(), nodeName: info.node_name };
  await saveCredentials(creds);
  let health: HealthResponse | null = null;
  try {
    health = await client.health(PAIRING_TIMEOUT_MS);
  } catch {
    health = { status: 'ok', version: info.version, engine: info.engine, mock_mode: info.mock_mode };
  }
  const now = Date.now();
  nodeStore.set({ creds, connection: 'online', pairing: info, health, lastCheckedAt: now, lastError: null, pairedAt: now });
  onlineListeners.forEach((l) => l());
  return info;
}

export async function unpair(): Promise<void> {
  await clearCredentials();
  nodeStore.set({ creds: null, connection: 'unpaired', health: null, pairing: null });
}

export async function setGyroParallax(enabled: boolean): Promise<void> {
  prefsStore.set({ gyroParallax: enabled });
  await setSetting('pref_gyro_parallax', enabled ? '1' : '0');
}

const HEARTBEAT_MS = 10000;
let heartbeat: ReturnType<typeof setInterval> | null = null;

function startHeartbeat(): void {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    if (captureActive) return;
    void checkNode();
  }, HEARTBEAT_MS);
}

function stopHeartbeat(): void {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
}

let initialized = false;

export async function initNodeService(): Promise<void> {
  if (initialized) return;
  initialized = true;
  try {
    const [creds, gyro] = await Promise.all([loadCredentials(), getSetting('pref_gyro_parallax')]);
    prefsStore.set({ gyroParallax: gyro !== '0' });
    nodeStore.set({ creds, connection: creds ? 'checking' : 'unpaired', ready: true });
  } catch {
    nodeStore.set({ ready: true });
  }
  void checkNode();
  startHeartbeat();
  AppState.addEventListener('change', (s: AppStateStatus) => {
    if (s === 'active') {
      void checkNode();
      startHeartbeat();
    } else {
      stopHeartbeat();
    }
  });
}
