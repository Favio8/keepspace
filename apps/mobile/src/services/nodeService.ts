/**
 * Paired Worker node: credentials, multi-endpoint smart failover, live status and heartbeat.
 * Offline is a normal state here: failures only flip `connection` to 'offline'.
 *
 * Route preference: usb (800 ms) -> lan (900 ms) -> tailscale (2.5 s) -> tunnel / custom (3.5 s).
 * While on a remote route, home LAN/USB is re-probed every 30 s (and on app resume / Settings view)
 * so returning home snaps back to fast LAN automatically.
 */
import { Alert, AppState, type AppStateStatus } from 'react-native';
import { listLocalSpaceIds } from '../storage/localVault';

import { createStore } from '../state/store';
import { clearCredentials, getSetting, loadCredentials, saveCredentials, setSetting } from '../storage/database';
import type { EndpointKind, HealthResponse, NodeEndpoint, PairingInfo } from '../types/contracts';
import type { NodeConnection, NodeCredentials } from '../types/local';
import { inferEndpointKind, mergeEndpoints, normalizeBaseUrl } from '../utils/pairing';
import { ApiClient, PAIRING_TIMEOUT_MS, setUnauthorizedHandler, toApiError } from './apiClient';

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
  const epoch = credsEpoch;
  return creds ? new ApiClient(creds, {live: () => epoch === credsEpoch}) : null;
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

/**
 * Immediately marks the paired node offline with an auth-invalid error so UI, sync, and uploads
 * react right away on any HTTP 401 instead of waiting for the next 60 s pairing refresh.
 */
export function reportUnauthorized(): void {
  const st = nodeStore.get();
  if (!st.creds) return;
  lastPairingRefreshAt = 0;
  const msg = '配对码已失效，请重新扫码配对';
  if (st.connection === 'offline' && st.activeKind === null && st.lastError === msg) return;
  nodeStore.set({
    connection: 'offline',
    activeKind: null,
    lastCheckedAt: Date.now(),
    lastError: msg,
  });
}

setUnauthorizedHandler(reportUnauthorized);

let checking: { promise: Promise<void>; epoch: number; opts: CheckOptions } | null = null;
let pendingCheck: { opts: CheckOptions; epoch: number; promise: Promise<void> } | null = null;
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

interface ProbeTierSpec {
  endpoints: NodeEndpoint[];
  /** When true, prefer any succeeding home endpoint (lan/usb) over a faster remote endpoint in the same tier. */
  preferHomeWinner?: boolean;
}

/**
 * Races all probes in a tier concurrently, aborting losing probes immediately once a winner is chosen.
 * When `preferHomeWinner` is true, any succeeding home endpoint wins immediately (aborting remote),
 * whereas a faster remote success waits for the home probes' 800-900 ms window to settle first.
 */
function raceProbeTier<T>(
  endpoints: NodeEndpoint[],
  probe: (ep: NodeEndpoint, signal: AbortSignal) => Promise<T>,
  preferHomeWinner = false,
): Promise<{ winner: NodeEndpoint; value: T } | { winner: null; error: unknown }> {
  if (endpoints.length === 0) return Promise.resolve({ winner: null, error: null });
  if (endpoints.length === 1) {
    const ep = endpoints[0];
    const ctrl = new AbortController();
    return probe(ep, ctrl.signal).then(
      (value) => ({ winner: ep, value }),
      (error: unknown) => ({ winner: null, error }),
    );
  }
  const hasHome = preferHomeWinner && endpoints.some((e) => isHomeEndpointKind(e.kind));
  return new Promise((resolve) => {
    const controllers = endpoints.map(() => new AbortController());
    const abortAllExcept = (winnerIdx: number): void => {
      for (let i = 0; i < controllers.length; i += 1) {
        if (i !== winnerIdx) controllers[i].abort();
      }
    };
    let settled = false;
    let remaining = endpoints.length;
    let homeRemaining = hasHome ? endpoints.filter((e) => isHomeEndpointKind(e.kind)).length : 0;
    let remoteFallback: { winner: NodeEndpoint; value: T; idx: number } | null = null;
    let chosenErr: unknown = null;

    const finishWith = (winner: NodeEndpoint, value: T, idx: number): void => {
      if (settled) return;
      settled = true;
      abortAllExcept(idx);
      resolve({ winner, value });
    };

    endpoints.forEach((ep, idx) => {
      const isHome = isHomeEndpointKind(ep.kind);
      probe(ep, controllers[idx].signal).then(
        (value) => {
          if (settled) return;
          if (!hasHome || isHome) {
            finishWith(ep, value, idx);
            return;
          }
          // Remote succeeded while home probes are still in flight: hold as fallback until home settles.
          if (!remoteFallback) remoteFallback = { winner: ep, value, idx };
          remaining -= 1;
          if (homeRemaining === 0) {
            finishWith(remoteFallback.winner, remoteFallback.value, remoteFallback.idx);
          }
        },
        (err: unknown) => {
          if (settled) return;
          if (!chosenErr || isAuthOrRateError(err)) chosenErr = err;
          if (hasHome && isHome) homeRemaining -= 1;
          remaining -= 1;
          if (hasHome && homeRemaining === 0 && remoteFallback) {
            finishWith(remoteFallback.winner, remoteFallback.value, remoteFallback.idx);
            return;
          }
          if (remaining === 0) {
            settled = true;
            resolve({ winner: null, error: chosenErr });
          }
        },
      );
    });
  });
}

function buildProbeTiers(
  creds: NodeCredentials,
  wasOnline: boolean,
  prevKind: EndpointKind | null,
  opts: CheckOptions,
): ProbeTierSpec[] {
  const baseList =
    creds.endpoints && creds.endpoints.length > 0
      ? creds.endpoints
      : [{ kind: inferEndpointKind(creds.baseUrl), url: creds.baseUrl }];
  const prioritized = mergeEndpoints([], baseList, creds.baseUrl);
  const currentUrl = normalizeBaseUrl(creds.baseUrl);
  const currentEp = prioritized.find((e) => e.url === currentUrl) ?? null;
  const home = prioritized.filter((e) => isHomeEndpointKind(e.kind));
  const remote = prioritized.filter((e) => !isHomeEndpointKind(e.kind));

  const wrap = (list: NodeEndpoint[][]): ProbeTierSpec[] =>
    list.filter((t) => t.length > 0).map((endpoints) => ({ endpoints }));

  if (!wasOnline) {
    lastHomeProbeAt = Date.now();
    return wrap([home, remote]);
  }

  if (isHomeEndpointKind(prevKind)) {
    if (!currentEp) return wrap([home, remote]);
    const otherHome = home.filter((e) => e.url !== currentEp.url);
    return wrap([[currentEp], otherHome, remote]);
  }

  // Currently online on a remote route:
  // - On explicit `preferHome` (e.g. app resume) or due home re-probe, race `home` and `currentEp`
  //   concurrently with `preferHomeWinner: true` so any winning home LAN/USB endpoint always beats
  //   a faster remote route within its 800-900 ms window, while staying non-blocking when away.
  const now = Date.now();
  const otherRemote = currentEp ? remote.filter((e) => e.url !== currentEp.url) : remote;
  const shouldProbeHome = Boolean(opts.preferHome || opts.detail || now - lastHomeProbeAt >= HOME_REPROBE_MS);
  if (shouldProbeHome && home.length > 0) {
    lastHomeProbeAt = now;
    const tier1: ProbeTierSpec = {
      endpoints: currentEp ? [...home, currentEp] : home,
      preferHomeWinner: Boolean(currentEp),
    };
    return otherRemote.length > 0 ? [tier1, { endpoints: otherRemote }] : [tier1];
  }
  if (currentEp) {
    const rest = prioritized.filter((e) => e.url !== currentEp.url);
    return wrap([[currentEp], rest]);
  }
  return wrap([home, remote]);
}

export function checkNode(opts: CheckOptions = {}): Promise<void> {
  const epoch = credsEpoch;
  if (checking && checking.epoch === epoch) {
    const needsDetail = Boolean(opts.detail && !checking.opts.detail);
    const needsHome = Boolean(opts.preferHome && !checking.opts.preferHome);
    if (!needsDetail && !needsHome) return checking.promise;
    if (pendingCheck && pendingCheck.epoch === epoch) {
      pendingCheck.opts = {
        detail: Boolean(pendingCheck.opts.detail || opts.detail),
        preferHome: Boolean(pendingCheck.opts.preferHome || opts.preferHome),
      };
      return pendingCheck.promise;
    }
    const mergedOpts: CheckOptions = {
      detail: Boolean(opts.detail),
      preferHome: Boolean(opts.preferHome),
    };
    const queuedPromise = checking.promise.then(() => {
      if (epoch !== credsEpoch) return;
      const next = pendingCheck && pendingCheck.epoch === epoch ? pendingCheck.opts : mergedOpts;
      if (pendingCheck?.epoch === epoch) pendingCheck = null;
      return checkNode(next);
    });
    pendingCheck = { opts: mergedOpts, epoch, promise: queuedPromise };
    return queuedPromise;
  }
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
      const res = await raceProbeTier(
        tier.endpoints,
        (ep, signal) => {
          const probeClient = new ApiClient({ baseUrl: ep.url, token: creds.token });
          return probeClient.health(ENDPOINT_TIMEOUT_MS[ep.kind], signal).then(h => {
            if (!h.node_id || (creds.nodeId && h.node_id !== creds.nodeId)) throw new Error('节点已变更，请重新配对');
            return h;
          });
        },
        Boolean(tier.preferHomeWinner),
      );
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
    if (
      opts.detail ||
      detailWanted ||
      !wasOnline ||
      nodeStore.get().connection !== 'online' ||
      !pairing ||
      now - lastPairingRefreshAt >= PAIRING_REFRESH_MS
    ) {
      try {
        const timeoutMs = Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[winnerEp.kind]);
        pairing = await winnerClient.pairingInfo(timeoutMs);
        if (epoch !== credsEpoch) return;
        if (!pairing.node_id || pairing.node_id !== health.node_id) {
          nodeStore.set({ connection: 'offline', lastError: '节点已变更，请重新配对' });
          return;
        }
        lastPairingRefreshAt = Date.now();
        refreshedPairing = true;
      } catch (e) {
        if (epoch !== credsEpoch) return;
        if (!creds.nodeId) {
          nodeStore.set({ connection: 'offline', lastError: '请在电脑上更新 KeepSpace 并重新配对' });
          return;
        }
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
      nodeId: health.node_id,
      legacy: creds.legacy ?? false,
      baseUrl: winnerEp.url,
      token: creds.token,
      nodeName: pairing?.node_name ?? creds.nodeName,
      endpoints: nextEndpoints,
    };

    const endpointChanged = nextCreds.baseUrl !== creds.baseUrl;
    if (
      !creds.nodeId || endpointChanged ||
      nextCreds.nodeName !== creds.nodeName ||
      !sameEndpoints(nextCreds.endpoints, creds.endpoints)
    ) {
      if (epoch !== credsEpoch) return;
      if (!creds.nodeId) nextCreds.legacy = !(await getSetting('legacy_owner'));
      if (epoch !== credsEpoch) return;
      try { await saveCredentials(nextCreds); } catch {
        nodeStore.set({ connection: 'offline', lastError: '无法保存节点信息' });
        return;
      }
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
  checking = { promise: run, epoch, opts };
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
  const startingEpoch = credsEpoch;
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
    const res = await raceProbeTier(tier, (ep, signal) => {
      const client = new ApiClient({ baseUrl: ep.url, token: cleanToken }, { notifyAuthError: false });
      const timeoutMs = Math.max(PAIRING_TIMEOUT_MS, ENDPOINT_TIMEOUT_MS[ep.kind]);
      return client.pairingInfo(timeoutMs, signal);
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

  if (!info.node_id || !/^[0-9a-f]{32}$/.test(info.node_id)) throw new Error('请先更新电脑节点');
  const owner = await getSetting('legacy_owner');
  let legacy = owner === info.node_id;
  if (!owner) {
    // A legacy album has no node prefix. Never send its edits to whichever
    // computer happens to be scanned first after an upgrade.
    const local = await listLocalSpaceIds();
    const old = local.filter(id => !id.includes('~'));
    if (old.length && !local.some(id => id.startsWith(info!.node_id + '~'))) {
      legacy = await new Promise<boolean>(resolve => Alert.alert('确认旧相册的来源',
        `本机有 ${old.length} 个旧版空间。它们来自「${info!.node_name}」吗？确认后才会把离线修改同步到这台电脑。`, [
          { text: '保留在手机', style: 'cancel', onPress: () => resolve(false) },
          { text: '来自这台电脑', onPress: () => resolve(true) },
        ], { cancelable: false }));
    }
  }
  if (startingEpoch !== credsEpoch) throw new Error('配对请求已失效');
  const creds: NodeCredentials = {
    nodeId: info.node_id,
    legacy,
    baseUrl: winnerEp.url,
    token: cleanToken,
    nodeName: info.node_name,
    endpoints,
  };
  // Invalidate any in-flight checkNode() from before this pairing.
  credsEpoch += 1;
  checking = null;
  pendingCheck = null;
  const epoch = credsEpoch;
  if (nodeStore.get().creds?.nodeId !== creds.nodeId) {
    nodeStore.set({ connection: 'checking', creds: null, pairing: null, health: null });
    unpairListeners.forEach(l => l());
  }
  await saveCredentials(creds);

  const client = new ApiClient({ baseUrl: winnerEp.url, token: cleanToken });
  let health: HealthResponse | null = null;
  try {
    health = await client.health(ENDPOINT_TIMEOUT_MS[activeKind]);
  } catch {
    health = { status: 'ok', version: info.version, engine: info.engine, mock_mode: info.mock_mode };
  }
  if (epoch !== credsEpoch) throw new Error('配对请求已失效');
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
  pendingCheck = null;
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
