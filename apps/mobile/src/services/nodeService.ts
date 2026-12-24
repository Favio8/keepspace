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

export interface NodeHealthEvent {
  becameOnline: boolean;
  endpointChanged: boolean;
}
type HealthListener = (event: NodeHealthEvent) => void;
const healthListeners = new Set<HealthListener>();

type UnpairListener = () => void;
const unpairListeners = new Set<UnpairListener>();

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

/** Fires on every successful `checkNode()` (including while already online, e.g. to wake paused uploads). */
export function onNodeHealthy(listener: HealthListener): () => void {
  healthListeners.add(listener);
  return () => {
    healthListeners.delete(listener);
  };
}

/** Fires when `unpair()` clears credentials so dependent stores (e.g. syncStore) reset cleanly. */
export function onNodeUnpair(listener: UnpairListener): () => void {
  unpairListeners.add(listener);
  return () => {
    unpairListeners.delete(listener);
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

let checking: { promise: Promise<void>; epoch: number } | null = null;
/** Monotonically incremented on `testAndSaveConnection()` and `unpair()` to discard stale `checkNode()` runs. */
let credsEpoch = 0;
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

function isAuthOrRateError(e: unknown): boolean {
  const err = toApiError(e);
  return err.status === 401 || err.code === 'ERR_UNAUTHORIZED' || err.status === 429 || err.code === 'ERR_RATE_LIMITED';
}

function authErrorMessage(e: unknown): string | null {
  const err = toApiError(e);
  if (err.status === 401 || err.code === 'ERR_UNAUTHORIZED') return '配对码已失效，请重新扫码配对';
  if (err.status === 429 || err.code === 'ERR_RATE_LIMITED') return '尝试过于频繁，请稍后再试';
  return null;
}

/**
 * Races all probes in a tier concurrently, resolving as soon as the FIRST endpoint succeeds.
 * If every probe fails, returns `{ winner: null, error }` (preferring 401/429 over network errors).
 */
function raceProbeTier<T>(
  endpoints: NodeEndpoint[],
  probe: (ep: NodeEndpoint) => Promise<T>,
): Promise<{ winner: NodeEndpoint; value: T } | { winner: null; error: unknown }> {
  if (endpoints.length === 0) return Promise.resolve({ winner: null, error: null });
  if (endpoints.length === 1) {
    const ep = endpoints[0];
    return probe(ep).then(
      (value) => ({ winner: ep, value }),
      (error: unknown) => ({ winner: null, error }),
    );
  }
  return new Promise((resolve) => {
    let settled = false;
    let remaining = endpoints.length;
    let chosenErr: unknown = null;
    for (const ep of endpoints) {
      probe(ep).then(
        (value) => {
          if (settled) return;
          settled = true;
          resolve({ winner: ep, value });
        },
        (err: unknown) => {
          if (settled) return;
          if (!chosenErr || isAuthOrRateError(err)) chosenErr = err;
          remaining -= 1;
          if (remaining === 0) {
            settled = true;
            resolve({ winner: null, error: chosenErr });
          }
        },
      );
    }
  });
}

function buildProbeTiers(
  creds: NodeCredentials,
  wasOnline: boolean,
  prevKind: EndpointKind | null,
  opts: CheckOptions,
): NodeEndpoint[][] {
  const baseList =
    creds.endpoints && creds.endpoints.length > 0
      ? creds.endpoints
      : [{ kind: inferEndpointKind(creds.baseUrl), url: creds.baseUrl }];
  const prioritized = mergeEndpoints([], baseList, creds.baseUrl);
  const currentUrl = normalizeBaseUrl(creds.baseUrl);
  const currentEp = prioritized.find((e) => e.url === currentUrl) ?? null;
  const home = prioritized.filter((e) => isHomeEndpointKind(e.kind));
  const remote = prioritized.filter((e) => !isHomeEndpointKind(e.kind));

  if (!wasOnline) {
    lastHomeProbeAt = Date.now();
    return [home, remote].filter((t) => t.length > 0);
  }

  if (isHomeEndpointKind(prevKind)) {
    if (!currentEp) return [home, remote].filter((t) => t.length > 0);
    const otherHome = home.filter((e) => e.url !== currentEp.url);
    return [[currentEp], otherHome, remote].filter((t) => t.length > 0);
  }

  // Currently online on a remote route:
  // - On explicit `preferHome` (e.g. app resume), probe home tier first (in parallel, <=900 ms) so
  //   returning home snaps back to LAN immediately.
  // - Otherwise, when due for a home re-probe, race home endpoints IN PARALLEL with `currentEp`
  //   so active remote pull-to-refresh is never blocked by dead home-LAN timeouts.
  const now = Date.now();
  const otherRemote = currentEp ? remote.filter((e) => e.url !== currentEp.url) : remote;
  if (opts.preferHome && home.length > 0) {
    lastHomeProbeAt = now;
    const remoteTier = currentEp ? [currentEp, ...otherRemote] : otherRemote;
    return [home, remoteTier].filter((t) => t.length > 0);
  }
  const shouldProbeHome = Boolean(opts.detail || now - lastHomeProbeAt >= HOME_REPROBE_MS);
  if (shouldProbeHome && home.length > 0) {
    lastHomeProbeAt = now;
    const tier1 = currentEp ? [...home, currentEp] : home;
    return [tier1, otherRemote].filter((t) => t.length > 0);
  }
  if (currentEp) {
    const rest = prioritized.filter((e) => e.url !== currentEp.url);
    return [[currentEp], rest].filter((t) => t.length > 0);
  }
  return [home, remote].filter((t) => t.length > 0);
}

export function checkNode(opts: CheckOptions = {}): Promise<void> {
  const epoch = credsEpoch;
  if (checking && checking.epoch === epoch) return checking.promise;
  const run = (async () => {
    const state = nodeStore.get();
    const creds = state.creds;
    if (!creds) {
      if (epoch === credsEpoch) {
        nodeStore.set({ connection: 'unpaired', activeKind: null, health: null, pairing: null });
      }
      return;
    }
    const wasOnline = state.connection === 'online';
    const prevKind = state.activeKind;
    const tiers = buildProbeTiers(creds, wasOnline, prevKind, opts);

    let winner: NodeEndpoint | null = null;
    let health: HealthResponse | null = null;
    let lastError = '无法连接节点';

    for (const tier of tiers) {
      if (epoch !== credsEpoch) return;
      const res = await raceProbeTier(tier, (ep) => {
        const probeClient = new ApiClient({ baseUrl: ep.url, token: creds.token });
        return probeClient.health(ENDPOINT_TIMEOUT_MS[ep.kind]);
      });
      if (epoch !== credsEpoch) return;
      if (res.winner) {
        winner = res.winner;
        health = res.value;
        break;
      }
      if (res.error) lastError = toApiError(res.error).message;
    }

    if (epoch !== credsEpoch) return;
    if (!winner || !health) {
      nodeStore.set({ connection: 'offline', activeKind: null, lastCheckedAt: Date.now(), lastError });
      return;
    }

    const winnerEp = winner;
    const winnerClient = new ApiClient({ baseUrl: winnerEp.url, token: creds.token });
    let pairing: PairingInfo | null = nodeStore.get().pairing;
    let refreshedPairing = false;
    const now = Date.now();
    // Refresh /api/pairing/info on initial connect, reconnect, detail view, or every 60 s so
    // auth status is verified and remote routes stay current without re-scanning.
    if (opts.detail || detailWanted || !wasOnline || !pairing || now - lastPairingRefreshAt >= PAIRING_REFRESH_MS) {
      try {
        const timeoutMs = Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[winnerEp.kind]);
        pairing = await winnerClient.pairingInfo(timeoutMs);
        if (epoch !== credsEpoch) return;
        lastPairingRefreshAt = Date.now();
        refreshedPairing = true;
      } catch (e) {
        if (epoch !== credsEpoch) return;
        const authMsg = authErrorMessage(e);
        if (authMsg) {
          nodeStore.set({
            connection: 'offline',
            activeKind: null,
            lastCheckedAt: Date.now(),
            lastError: authMsg,
          });
          return;
        }
        // Other errors: stats and route discovery are best-effort once /api/health already succeeded.
      }
    }

    if (epoch !== credsEpoch) return;

    let nextEndpoints: NodeEndpoint[];
    if (refreshedPairing && pairing) {
      const hasAuthoritativeList = Array.isArray(pairing.endpoints) && pairing.endpoints.length > 0;
      const incoming = hasAuthoritativeList
        ? pairing.endpoints!
        : pairing.base_url
          ? [{ kind: inferEndpointKind(pairing.base_url), url: pairing.base_url }]
          : [];
      nextEndpoints = mergeEndpoints(creds.endpoints ?? [], incoming, winnerEp.url, {
        authoritativeServerKinds: hasAuthoritativeList,
      });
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

    const endpointChanged = nextCreds.baseUrl !== creds.baseUrl;
    if (
      endpointChanged ||
      nextCreds.nodeName !== creds.nodeName ||
      !sameEndpoints(nextCreds.endpoints, creds.endpoints)
    ) {
      if (epoch !== credsEpoch) return;
      await saveCredentials(nextCreds).catch(() => undefined);
    }

    if (epoch !== credsEpoch) return;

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
    healthListeners.forEach((l) => l({ becameOnline: !wasOnline || upgradedToHome, endpointChanged }));
  })().finally(() => {
    if (checking?.epoch === epoch) checking = null;
  });
  checking = { promise: run, epoch };
  return run;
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
  const homeTier = candidates.filter((e) => isHomeEndpointKind(e.kind));
  const remoteTier = candidates.filter((e) => !isHomeEndpointKind(e.kind));
  const tiers = [homeTier, remoteTier].filter((t) => t.length > 0);

  let winner: NodeEndpoint | null = null;
  let info: PairingInfo | null = null;
  let lastErr: unknown = null;

  for (const tier of tiers) {
    const res = await raceProbeTier(tier, (ep) => {
      const client = new ApiClient({ baseUrl: ep.url, token: cleanToken });
      const timeoutMs =
        candidates.length > 1
          ? Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[ep.kind])
          : Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[ep.kind]);
      return client.pairingInfo(timeoutMs);
    });
    if (res.winner) {
      winner = res.winner;
      info = res.value;
      break;
    }
    if (res.error) {
      if (isAuthOrRateError(res.error)) throw toApiError(res.error);
      lastErr = res.error;
    }
  }

  if (!winner || !info) {
    throw toApiError(lastErr ?? new Error('无法连接节点'));
  }

  const winnerEp = winner;
  const seeded = mergeEndpoints([], extraEndpoints ?? [], winnerEp.url);
  const hasAuthoritativeList = Array.isArray(info.endpoints) && info.endpoints.length > 0;
  const serverEndpoints = hasAuthoritativeList
    ? info.endpoints!
    : info.base_url
      ? [{ kind: inferEndpointKind(info.base_url), url: info.base_url }]
      : [];
  const endpoints = mergeEndpoints(seeded, serverEndpoints, winnerEp.url, {
    authoritativeServerKinds: hasAuthoritativeList,
  });
  const activeKind = endpoints.find((e) => e.url === winnerEp.url)?.kind ?? winnerEp.kind;

  const creds: NodeCredentials = {
    baseUrl: winnerEp.url,
    token: cleanToken,
    nodeName: info.node_name,
    endpoints,
  };
  // Invalidate any in-flight checkNode() from before this pairing.
  credsEpoch += 1;
  checking = null;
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
  healthListeners.forEach((l) => l({ becameOnline: true, endpointChanged: true }));
  return info;
}

export async function unpair(): Promise<void> {
  credsEpoch += 1;
  checking = null;
  lastHomeProbeAt = 0;
  lastPairingRefreshAt = 0;
  await clearCredentials();
  nodeStore.set({ creds: null, connection: 'unpaired', activeKind: null, health: null, pairing: null, lastError: null });
  unpairListeners.forEach((l) => l());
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
