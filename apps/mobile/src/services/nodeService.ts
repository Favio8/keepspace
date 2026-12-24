/**
 * Paired Worker node: credentials, multi-endpoint smart failover, live status and heartbeat.
 * Offline is a normal state here: failures only flip `connection` to 'offline'.
 *
 * Route preference: usb (800 ms) -> lan (900 ms) -> tailscale (2.5 s) -> tunnel / custom (3.5 s).
 * While on a remote route, home LAN/USB is re-probed every 30 s (and on app resume / Settings view)
 * so returning home snaps back to fast LAN automatically.
 */
import { AppState, type AppStateStatus } from 'react-native';

import { createStore } from '../state/store';
import { clearCredentials, getSetting, loadCredentials, saveCredentials, setSetting } from '../storage/database';
import type { EndpointKind, HealthResponse, NodeEndpoint, PairingInfo } from '../types/contracts';
import type { NodeConnection, NodeCredentials } from '../types/local';
import { inferEndpointKind, mergeEndpoints, normalizeBaseUrl } from '../utils/pairing';
import { ApiClient, PAIRING_TIMEOUT_MS, toApiError } from './apiClient';

const ENDPOINT_TIMEOUT_MS: Record<EndpointKind, number> = {
  usb: 800,
  lan: 900,
  tailscale: 2500,
  tunnel: 3500,
  custom: 3500,
};

const HOME_REPROBE_MS = 30_000;
const PAIRING_REFRESH_MS = 60_000;

export interface NodeState {
  ready: boolean;
  creds: NodeCredentials | null;
  connection: NodeConnection;
  activeKind: EndpointKind | null;
  health: HealthResponse | null;
  pairing: PairingInfo | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  /** Bumped on every successful pairing (QR, deep link, manual), even when the creds are unchanged. */
  pairedAt: number | null;
}

export interface PrefsState {
  gyroParallax: boolean;
  wifiOnlyUpload: boolean;
}

export const nodeStore = createStore<NodeState>({
  ready: false,
  creds: null,
  connection: 'unpaired',
  activeKind: null,
  health: null,
  pairing: null,
  lastCheckedAt: null,
  lastError: null,
  pairedAt: null,
});

export const prefsStore = createStore<PrefsState>({ gyroParallax: true, wifiOnlyUpload: true });

type OnlineListener = () => void;
const onlineListeners = new Set<OnlineListener>();

/**
 * Fires whenever the node transitions offline/unknown -> online, OR upgrades from a remote route
 * (tailscale/tunnel/custom) back to a home route (lan/usb), waking held Wi-Fi-only uploads.
 */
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

export function isHomeEndpointKind(kind: EndpointKind | null | undefined): boolean {
  return kind === 'lan' || kind === 'usb';
}

export function isOnHomeNetwork(): boolean {
  const { activeKind } = nodeStore.get();
  return activeKind === 'lan' || activeKind === 'usb';
}

let checking: Promise<void> | null = null;
let lastHomeProbeAt = 0;
let lastPairingRefreshAt = 0;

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
  /** Probe home LAN/USB routes first even if recently probed while on a remote route. */
  preferHome?: boolean;
}

function sameEndpoints(a: NodeEndpoint[] | undefined, b: NodeEndpoint[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].kind !== b[i].kind || a[i].url !== b[i].url || (a[i].label ?? '') !== (b[i].label ?? '')) {
      return false;
    }
  }
  return true;
}

function buildProbeOrder(
  creds: NodeCredentials,
  wasOnline: boolean,
  prevKind: EndpointKind | null,
  opts: CheckOptions,
): NodeEndpoint[] {
  const baseList =
    creds.endpoints && creds.endpoints.length > 0
      ? creds.endpoints
      : [{ kind: inferEndpointKind(creds.baseUrl), url: creds.baseUrl }];
  const prioritized = mergeEndpoints([], baseList, creds.baseUrl);
  const currentUrl = normalizeBaseUrl(creds.baseUrl);
  const currentEp = prioritized.find((e) => e.url === currentUrl) ?? null;

  if (!wasOnline) {
    lastHomeProbeAt = Date.now();
    return prioritized;
  }

  if (isHomeEndpointKind(prevKind)) {
    if (!currentEp) return prioritized;
    return [currentEp, ...prioritized.filter((e) => e.url !== currentEp.url)];
  }

  // Currently online on a remote route: re-probe home LAN/USB every 30 s, on detail view, or on resume.
  const now = Date.now();
  const shouldProbeHome = Boolean(opts.detail || opts.preferHome || now - lastHomeProbeAt >= HOME_REPROBE_MS);
  if (shouldProbeHome) {
    lastHomeProbeAt = now;
    const home = prioritized.filter((e) => isHomeEndpointKind(e.kind));
    const rest = prioritized.filter((e) => !isHomeEndpointKind(e.kind));
    if (currentEp && !isHomeEndpointKind(currentEp.kind)) {
      return [...home, currentEp, ...rest.filter((e) => e.url !== currentEp.url)];
    }
    return [...home, ...rest];
  }

  if (currentEp) {
    return [currentEp, ...prioritized.filter((e) => e.url !== currentEp.url)];
  }
  return prioritized;
}

export function checkNode(opts: CheckOptions = {}): Promise<void> {
  if (checking) return checking;
  checking = (async () => {
    const state = nodeStore.get();
    const creds = state.creds;
    if (!creds) {
      nodeStore.set({ connection: 'unpaired', activeKind: null, health: null, pairing: null });
      return;
    }
    const wasOnline = state.connection === 'online';
    const prevKind = state.activeKind;
    const candidates = buildProbeOrder(creds, wasOnline, prevKind, opts);

    let winner: NodeEndpoint | null = null;
    let health: HealthResponse | null = null;
    let lastError = '无法连接节点';

    for (const ep of candidates) {
      const probeClient = new ApiClient({ baseUrl: ep.url, token: creds.token });
      try {
        health = await probeClient.health(ENDPOINT_TIMEOUT_MS[ep.kind]);
        winner = ep;
        break;
      } catch (e) {
        lastError = toApiError(e).message;
      }
    }

    if (!winner || !health) {
      nodeStore.set({ connection: 'offline', activeKind: null, lastCheckedAt: Date.now(), lastError });
      return;
    }

    const winnerEp = winner;
    const winnerClient = new ApiClient({ baseUrl: winnerEp.url, token: creds.token });
    let pairing: PairingInfo | null = nodeStore.get().pairing;
    let refreshedPairing = false;
    const now = Date.now();
    // Refresh /api/pairing/info on initial connect, detail view, or every 60 s so newly enabled
    // remote routes on the PC are learned automatically without re-scanning.
    if (opts.detail || detailWanted || !pairing || now - lastPairingRefreshAt >= PAIRING_REFRESH_MS) {
      try {
        const timeoutMs = Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[winnerEp.kind]);
        pairing = await winnerClient.pairingInfo(timeoutMs);
        lastPairingRefreshAt = Date.now();
        refreshedPairing = true;
      } catch {
        // Stats and route discovery are best-effort once /api/health already succeeded.
      }
    }

    let nextEndpoints: NodeEndpoint[];
    if (refreshedPairing && pairing) {
      const existing =
        pairing.remote && pairing.remote.tunnel_state === 'stopped' && !pairing.remote.tunnel_url
          ? (creds.endpoints ?? []).filter((e) => e.kind !== 'tunnel')
          : (creds.endpoints ?? []);
      const incoming =
        pairing.endpoints && pairing.endpoints.length > 0
          ? pairing.endpoints
          : pairing.base_url
            ? [{ kind: inferEndpointKind(pairing.base_url), url: pairing.base_url }]
            : [];
      nextEndpoints = mergeEndpoints(existing, incoming, winnerEp.url);
    } else {
      nextEndpoints = mergeEndpoints(creds.endpoints ?? [], [winnerEp], winnerEp.url);
    }

    const activeKind = nextEndpoints.find((e) => e.url === winnerEp.url)?.kind ?? winnerEp.kind;
    const nextCreds: NodeCredentials = {
      baseUrl: winnerEp.url,
      token: creds.token,
      nodeName: pairing?.node_name ?? creds.nodeName,
      endpoints: nextEndpoints,
    };

    if (
      nextCreds.baseUrl !== creds.baseUrl ||
      nextCreds.nodeName !== creds.nodeName ||
      !sameEndpoints(nextCreds.endpoints, creds.endpoints)
    ) {
      await saveCredentials(nextCreds).catch(() => undefined);
    }

    nodeStore.set({
      creds: nextCreds,
      connection: 'online',
      activeKind,
      health,
      pairing,
      lastCheckedAt: Date.now(),
      lastError: null,
    });

    const upgradedToHome = wasOnline && !isHomeEndpointKind(prevKind) && isHomeEndpointKind(activeKind);
    if (!wasOnline || upgradedToHome) {
      onlineListeners.forEach((l) => l());
    }
  })().finally(() => {
    checking = null;
  });
  return checking;
}

/**
 * Connects via `rawUrl` (falling back through `extraEndpoints` if present), merges all learned
 * endpoints from the Worker, persists credentials, and sets `activeKind`.
 */
export async function testAndSaveConnection(
  rawUrl: string,
  token: string,
  extraEndpoints?: NodeEndpoint[],
): Promise<PairingInfo> {
  const primaryUrl = normalizeBaseUrl(rawUrl);
  const cleanToken = token.trim();
  const candidates = mergeEndpoints([], extraEndpoints ?? [], primaryUrl);

  let winner: NodeEndpoint | null = null;
  let info: PairingInfo | null = null;
  let lastErr: unknown = null;

  for (const ep of candidates) {
    const client = new ApiClient({ baseUrl: ep.url, token: cleanToken });
    const timeoutMs =
      candidates.length > 1
        ? ENDPOINT_TIMEOUT_MS[ep.kind]
        : Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[ep.kind]);
    try {
      info = await client.pairingInfo(timeoutMs);
      winner = ep;
      break;
    } catch (e) {
      const err = toApiError(e);
      if (err.code === 'ERR_UNAUTHORIZED') throw err;
      lastErr = err;
    }
  }

  if (!winner || !info) {
    throw toApiError(lastErr ?? new Error('无法连接节点'));
  }

  const winnerEp = winner;
  const seeded = mergeEndpoints([], extraEndpoints ?? [], winnerEp.url);
  const serverEndpoints =
    info.endpoints && info.endpoints.length > 0
      ? info.endpoints
      : info.base_url
        ? [{ kind: inferEndpointKind(info.base_url), url: info.base_url }]
        : [];
  const endpoints = mergeEndpoints(seeded, serverEndpoints, winnerEp.url);
  const activeKind = endpoints.find((e) => e.url === winnerEp.url)?.kind ?? winnerEp.kind;

  const creds: NodeCredentials = {
    baseUrl: winnerEp.url,
    token: cleanToken,
    nodeName: info.node_name,
    endpoints,
  };
  await saveCredentials(creds);

  const client = new ApiClient({ baseUrl: winnerEp.url, token: cleanToken });
  let health: HealthResponse | null = null;
  try {
    health = await client.health(ENDPOINT_TIMEOUT_MS[activeKind]);
  } catch {
    health = { status: 'ok', version: info.version, engine: info.engine, mock_mode: info.mock_mode };
  }
  const now = Date.now();
  lastPairingRefreshAt = now;
  lastHomeProbeAt = now;
  nodeStore.set({
    creds,
    connection: 'online',
    activeKind,
    pairing: info,
    health,
    lastCheckedAt: now,
    lastError: null,
    pairedAt: now,
  });
  onlineListeners.forEach((l) => l());
  return info;
}

export async function unpair(): Promise<void> {
  lastHomeProbeAt = 0;
  lastPairingRefreshAt = 0;
  await clearCredentials();
  nodeStore.set({ creds: null, connection: 'unpaired', activeKind: null, health: null, pairing: null });
}

export async function setGyroParallax(enabled: boolean): Promise<void> {
  prefsStore.set({ gyroParallax: enabled });
  await setSetting('pref_gyro_parallax', enabled ? '1' : '0');
}

export async function setWifiOnlyUpload(enabled: boolean): Promise<void> {
  prefsStore.set({ wifiOnlyUpload: enabled });
  await setSetting('pref_wifi_only_upload', enabled ? '1' : '0');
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
    const [creds, gyro, wifiOnly] = await Promise.all([
      loadCredentials(),
      getSetting('pref_gyro_parallax'),
      getSetting('pref_wifi_only_upload'),
    ]);
    prefsStore.set({ gyroParallax: gyro !== '0', wifiOnlyUpload: wifiOnly !== '0' });
    nodeStore.set({ creds, connection: creds ? 'checking' : 'unpaired', activeKind: null, ready: true });
  } catch {
    nodeStore.set({ ready: true });
  }
  void checkNode();
  startHeartbeat();
  AppState.addEventListener('change', (s: AppStateStatus) => {
    if (s === 'active') {
      void checkNode({ preferHome: true });
      startHeartbeat();
    } else {
      stopHeartbeat();
    }
  });
}
