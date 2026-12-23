/**
 * Dependency-free Base64 <-> Uint8Array conversion.
 * Used to turn `FileSystem.readAsStringAsync(..., { encoding: Base64, position, length })`
 * byte ranges into raw bytes for chunk hashing and octet-stream uploads.
 *
 * Decoding is single-pass and allocation-free apart from the output buffer: characters outside
 * the Base64 alphabet (CR/LF/space from wrapped encoders) are skipped inline instead of building
 * a cleaned copy of the whole input with a regex.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const INVALID = 255;
const PAD = 254;
const LOOKUP = new Uint8Array(256).fill(INVALID);
for (let i = 0; i < ALPHABET.length; i += 1) {
  LOOKUP[ALPHABET.charCodeAt(i)] = i;
}
LOOKUP['='.charCodeAt(0)] = PAD;

function code(input: string, i: number): number {
  const c = input.charCodeAt(i);
  return c < 256 ? LOOKUP[c] : INVALID;
}

/** Exact number of bytes `input` decodes to (counts alphabet chars, ignores whitespace/padding). */
export function base64DecodedLength(input: string): number {
  let n = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (code(input, i) < 64) n += 1;
  }
  return Math.floor((n * 3) / 4);
}

/**
 * Decodes `input` into `out` starting at `offset` and returns the number of bytes written.
 * Lets callers assemble a large upload chunk from several smaller Base64 reads without an
 * intermediate per-slice Uint8Array.
 */
export function decodeBase64Into(input: string, out: Uint8Array, offset = 0): number {
  let p = offset;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i += 1) {
    const v = code(input, i);
    if (v === PAD) break;
    if (v === INVALID) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (p >= out.length) return p - offset;
      out[p++] = (acc >> bits) & 0xff;
    }
    acc &= 0xffff; // keep at most 16 pending bits so the accumulator never overflows
  }
  return p - offset;
}

export function base64ToBytes(input: string): Uint8Array {
  const out = new Uint8Array(base64DecodedLength(input));
  decodeBase64Into(input, out, 0);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}
