/**
 * Parses pairing QR codes and manages multi-endpoint node routes.
 * Accepted formats (docs/CONTRACTS.md §2.2):
 *  1. Worker `qr_payload` JSON v1 or v2:
 *     {"type":"keepspace_pair","version":2,"url":...,"endpoints":[...],"token":...,"node_name":...}
 *  2. Deep link:
 *     keepspace://pair?url=http%3A%2F%2F192.168.1.42%3A8787&token=ks_xxx[&remote=...][&remotes=...]
 */
import type { EndpointKind, NodeEndpoint, PairQrPayload } from '../types/contracts';

export interface ParsedPairing {
  url: string;
  token: string;
  nodeName: string | null;
  endpoints: NodeEndpoint[];
}

export const ENDPOINT_PRIORITY: Record<EndpointKind, number> = {
  usb: 0,
  lan: 1,
  tailscale: 2,
  tunnel: 3,
  custom: 4,
};

const VALID_KINDS: ReadonlySet<string> = new Set<EndpointKind>(['usb', 'lan', 'tailscale', 'tunnel', 'custom']);
const SERVER_MANAGED_KINDS: ReadonlySet<EndpointKind> = new Set<EndpointKind>(['lan', 'tailscale', 'tunnel']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isEndpointKind(value: unknown): value is EndpointKind {
  return typeof value === 'string' && VALID_KINDS.has(value);
}

function isPairQrPayload(value: unknown): value is PairQrPayload {
  return (
    isRecord(value) &&
    value.type === 'keepspace_pair' &&
    typeof value.url === 'string' &&
    typeof value.token === 'string'
  );
}

/** RN's URLSearchParams is incomplete on Hermes, so parse the query string by hand. */
function parseQuery(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = eq >= 0 ? part.slice(0, eq) : part;
    const value = eq >= 0 ? part.slice(eq + 1) : '';
    try {
      out[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function normalizeBaseUrl(raw: string): string {
  let url = raw.trim();
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, '');
}

export function isValidBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return false;
  const norm = normalizeBaseUrl(trimmed);
  return /^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9][A-Za-z0-9.\-_]*)(?::\d{1,5})?(\/[^\s]*)?$/i.test(norm);
}

function extractHost(rawUrl: string): string {
  const normalized = normalizeBaseUrl(rawUrl);
  const stripped = normalized.replace(/^https?:\/\//i, '');
  const authority = stripped.split(/[/?#]/)[0] ?? '';
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    return (end >= 0 ? hostPort.slice(1, end) : hostPort).toLowerCase();
  }
  return hostPort.split(':')[0].toLowerCase();
}

export function inferEndpointKind(url: string): EndpointKind {
  const host = extractHost(url);
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return 'usb';
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a <= 255 && b <= 255 && c <= 255 && d <= 255) {
      if (a === 127) return 'usb';
      if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
      if (a === 192 && b === 168) return 'lan';
      if (a === 10) return 'lan';
      if (a === 172 && b >= 16 && b <= 31) return 'lan';
    }
  }
  if (host.endsWith('.ts.net')) return 'tailscale';
  if (host.endsWith('.trycloudflare.com')) return 'tunnel';
  if (host.endsWith('.local')) return 'lan';
  return 'custom';
}

function sanitizeEndpoint(ep: { kind?: unknown; url?: unknown; label?: unknown }): NodeEndpoint | null {
  if (typeof ep.url !== 'string' || !ep.url.trim()) return null;
  if (!isValidBaseUrl(ep.url)) return null;
  const url = normalizeBaseUrl(ep.url);
  const kind = isEndpointKind(ep.kind) ? ep.kind : inferEndpointKind(url);
  const out: NodeEndpoint = { kind, url };
  if (typeof ep.label === 'string' && ep.label.trim()) out.label = ep.label.trim();
  return out;
}

export interface MergeEndpointsOptions {
  /**
   * When true (authoritative list from `GET /api/pairing/info`), drop ALL previously cached
   * server-managed kinds (`lan`, `tailscale`, `tunnel`) before inserting `incoming`, so disabled
   * Tailscale or stopped/errored Tunnel routes are pruned while preserving `usb` and `custom`.
   */
  authoritativeServerKinds?: boolean;
}

/**
 * Merges existing saved endpoints with fresh incoming endpoints and an optional primary URL:
 *  - Normalizes and deduplicates by URL
 *  - Preserves 'usb' and user-typed 'custom' entries unless replaced by an identical URL
 *  - Replaces 'lan' | 'tailscale' | 'tunnel' kinds present in `incoming` (or ALL server-managed
 *    kinds when `opts.authoritativeServerKinds` is true) with the fresh entries
 *  - Sorts strictly by priority: usb (0) -> lan (1) -> tailscale (2) -> tunnel (3) -> custom (4)
 */
export function mergeEndpoints(
  existing: NodeEndpoint[],
  incoming: NodeEndpoint[],
  primaryUrl?: string,
  opts?: MergeEndpointsOptions,
): NodeEndpoint[] {
  const cleanExisting = existing.map(sanitizeEndpoint).filter((e): e is NodeEndpoint => e !== null);
  const cleanIncoming = incoming.map(sanitizeEndpoint).filter((e): e is NodeEndpoint => e !== null);
  const authoritative = opts?.authoritativeServerKinds === true;

  const refreshedKinds = new Set<EndpointKind>();
  for (const ep of cleanIncoming) {
    if (SERVER_MANAGED_KINDS.has(ep.kind)) refreshedKinds.add(ep.kind);
  }

  const byUrl = new Map<string, NodeEndpoint>();
  for (const ep of cleanExisting) {
    // Drop stale server-managed routes when authoritative list arrives or fresh routes of the same kind arrive.
    if (SERVER_MANAGED_KINDS.has(ep.kind) && (authoritative || refreshedKinds.has(ep.kind))) continue;
    byUrl.set(ep.url, ep);
  }
  for (const ep of cleanIncoming) {
    const prev = byUrl.get(ep.url);
    byUrl.set(ep.url, {
      kind: ep.kind,
      url: ep.url,
      ...(ep.label ? { label: ep.label } : prev?.label ? { label: prev.label } : {}),
    });
  }
  if (primaryUrl && primaryUrl.trim() && isValidBaseUrl(primaryUrl)) {
    const normalized = normalizeBaseUrl(primaryUrl);
    if (!byUrl.has(normalized)) {
      byUrl.set(normalized, { kind: inferEndpointKind(normalized), url: normalized });
    }
  }

  return Array.from(byUrl.values()).sort((a, b) => {
    const diff = ENDPOINT_PRIORITY[a.kind] - ENDPOINT_PRIORITY[b.kind];
    return diff !== 0 ? diff : a.url.localeCompare(b.url);
  });
}

function parseRawEndpointList(raw: unknown): NodeEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const out: NodeEndpoint[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const ep = sanitizeEndpoint(item);
    if (ep) out.push(ep);
  }
  return out;
}

export function parsePairingCode(data: string): ParsedPairing | null {
  const text = data.trim();
  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isPairQrPayload(parsed)) {
        const rawUrl = parsed.url.trim();
        const token = parsed.token.trim();
        if (!rawUrl || !isValidBaseUrl(rawUrl) || !token) return null;
        const url = normalizeBaseUrl(rawUrl);
        const rawEndpoints = parseRawEndpointList((parsed as unknown as Record<string, unknown>).endpoints);
        const endpoints = mergeEndpoints([], rawEndpoints, url);
        return {
          url,
          token,
          nodeName: typeof parsed.node_name === 'string' ? parsed.node_name : null,
          endpoints,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  const match = /^keepspace:\/\/pair\/?\?(.*)$/i.exec(text);
  if (match) {
    const rawQuery = (match[1] ?? '').split('#')[0] ?? '';
    const q = parseQuery(rawQuery);
    const rawUrl = (q.url ?? '').trim();
    const token = (q.token ?? '').trim();
    if (rawUrl && isValidBaseUrl(rawUrl) && token) {
      const url = normalizeBaseUrl(rawUrl);
      const rawRemotes: string[] = [];
      if (q.remote) rawRemotes.push(...q.remote.split(','));
      if (q.remotes) rawRemotes.push(...q.remotes.split(','));
      const remoteEndpoints: NodeEndpoint[] = [];
      for (const item of rawRemotes) {
        const trimmed = item.trim();
        if (!trimmed || !isValidBaseUrl(trimmed)) continue;
        const normalized = normalizeBaseUrl(trimmed);
        remoteEndpoints.push({ kind: inferEndpointKind(normalized), url: normalized });
      }
      const endpoints = mergeEndpoints([], remoteEndpoints, url);
      return {
        url,
        token,
        nodeName: q.node_name ?? q.name ?? null,
        endpoints,
      };
    }
  }
  return null;
}
