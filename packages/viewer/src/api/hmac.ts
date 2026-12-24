/**
 * Cross-origin `/vault/*` HMAC-SHA256 URL signing.
 * Matches `apps/worker/app/pairing.py` (`verify_vault_signature`):
 *   message = `${space_id}/${relative_path}:${exp}` (UTF-8)
 *   sig     = lower-hex HMAC-SHA256(token_utf8, message)
 *   query   = `?exp=<unix_int>&sig=<hex>`
 *
 * Expiry is quantized to 15-minute buckets (`ttl = 3600 s`, always valid for 45–60 min)
 * and memoized so repeated renders produce identical URLs for browser `<img>` / `<audio>` cache.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const VAULT_SIGN_TTL_SEC = 3600;
export const VAULT_SIGN_BUCKET_SEC = 900;

const encoder = new TextEncoder();
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]!]!;
  return out;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Quantizes `exp` to a 15-minute boundary 45–60 min in the future. */
export function quantizedVaultExpiry(nowSec = Math.floor(Date.now() / 1000)): number {
  return Math.floor(nowSec / VAULT_SIGN_BUCKET_SEC) * VAULT_SIGN_BUCKET_SEC + VAULT_SIGN_TTL_SEC;
}

const sigCache = new Map<string, string>();
const MAX_CACHE = 512;

/**
 * Computes `{ exp, sig }` matching Worker `verify_vault_signature(space_id, file_path)`.
 */
export function signVaultPath(
  spaceId: string,
  relativePath: string,
  token: string,
  exp = quantizedVaultExpiry(),
): { exp: number; sig: string } {
  const relative = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const cacheKey = `${token}\0${spaceId}/${relative}:${exp}`;
  let sig = sigCache.get(cacheKey);
  if (!sig) {
    const message = `${spaceId}/${relative}:${exp}`;
    sig = bytesToHex(hmac(sha256, encoder.encode(token), encoder.encode(message)));
    if (sigCache.size >= MAX_CACHE) sigCache.clear();
    sigCache.set(cacheKey, sig);
  }
  return { exp, sig };
}

/**
 * Signs a Worker-relative `/vault/{space_id}/{relative_path}` path if `token` is present.
 * Leaves non-vault paths untouched. Preserves existing query parameters and hash fragments.
 */
export function signVaultRelativePath(path: string, token: string | null, exp?: number): string {
  if (!token) return path;
  const hashIdx = path.indexOf("#");
  const withoutHash = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const hash = hashIdx >= 0 ? path.slice(hashIdx) : "";
  const queryIdx = withoutHash.indexOf("?");
  const pathname = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const query = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : "";

  const m = /^\/vault\/([^/]+)\/(.+)$/.exec(pathname);
  if (!m) return path;
  const spaceId = safeDecode(m[1]!);
  const relative = m[2]!.split("/").map(safeDecode).join("/");
  if (!spaceId || !relative) return path;

  const signed = signVaultPath(spaceId, relative, token, exp);
  const params = new URLSearchParams(query);
  params.set("exp", String(signed.exp));
  params.set("sig", signed.sig);
  return `${pathname}?${params.toString()}${hash}`;
}

/**
 * Strips ONLY the volatile HMAC `exp` and `sig` query parameters from a URL (relative or
 * absolute), preserving paths, hash fragments, and cache-busting parameters like `v=`.
 * Used for asset identity comparisons so 15-minute signature rotations never trigger reloads.
 */
export function stripVaultSig(url: string | null | undefined): string {
  if (!url) return "";
  const hashIdx = url.indexOf("#");
  const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx < 0) return url;
  const base = withoutHash.slice(0, queryIdx);
  const query = withoutHash.slice(queryIdx + 1);
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const kept = query.split("&").filter((part) => {
    if (!part) return false;
    const eqIdx = part.indexOf("=");
    const key = safeDecode(eqIdx >= 0 ? part.slice(0, eqIdx) : part);
    return key !== "exp" && key !== "sig";
  });
  return kept.length > 0 ? `${base}?${kept.join("&")}${hash}` : `${base}${hash}`;
}
