/**
 * Parses pairing QR codes. Accepted formats (docs/CONTRACTS.md §2.2):
 *  1. The worker's `qr_payload` JSON: {"type":"keepspace_pair","version":1,"url":...,"token":...,"node_name":...}
 *  2. Deep link: keepspace://pair?url=http%3A%2F%2F192.168.1.42%3A8787&token=ks_xxx
 */
import type { PairQrPayload } from '../types/contracts';

export interface ParsedPairing {
  url: string;
  token: string;
  nodeName: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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
  return /^https?:\/\/[A-Za-z0-9.\-_[\]:]+(:\d{1,5})?(\/.*)?$/i.test(normalizeBaseUrl(raw));
}

export function parsePairingCode(data: string): ParsedPairing | null {
  const text = data.trim();
  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isPairQrPayload(parsed)) {
        return {
          url: normalizeBaseUrl(parsed.url),
          token: parsed.token,
          nodeName: typeof parsed.node_name === 'string' ? parsed.node_name : null,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  const match = /^keepspace:\/\/pair\/?\?(.*)$/i.exec(text);
  if (match) {
    const q = parseQuery(match[1]);
    if (q.url && q.token) {
      return { url: normalizeBaseUrl(q.url), token: q.token, nodeName: q.node_name ?? q.name ?? null };
    }
  }
  return null;
}
