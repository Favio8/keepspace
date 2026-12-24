/**
 * SHA-256 helpers. `crypto.subtle` only exists in secure contexts (https / localhost), so a
 * plain-HTTP LAN page (http://192.168.x.x:8787) falls back to the pure-JS @noble/hashes
 * implementation. Whole-file hashing is always incremental (pure JS) to keep memory flat.
 * The embed bundle never imports this module.
 * WebCrypto 仅在安全上下文可用；局域网 HTTP 下自动降级为纯 JS 实现。
 */
import { sha256 } from "@noble/hashes/sha2.js";

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]!]!;
  return out;
}

export const webCryptoAvailable = (): boolean =>
  typeof crypto !== "undefined" && typeof crypto.subtle?.digest === "function" && typeof window !== "undefined" && window.isSecureContext;

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  if (webCryptoAvailable()) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", data);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      /* fall through to pure JS */
    }
  }
  return bytesToHex(sha256(new Uint8Array(data)));
}

export interface IncrementalHash {
  update(data: ArrayBuffer): void;
  hex(): string;
}

export async function createIncrementalSha256(): Promise<IncrementalHash> {
  const h = sha256.create();
  let finalized: string | null = null;
  return {
    update: (data) => {
      if (finalized !== null) throw new Error("Cannot update finalized IncrementalHash");
      h.update(new Uint8Array(data));
    },
    hex: () => {
      if (finalized === null) finalized = bytesToHex(h.digest());
      return finalized;
    },
  };
}
