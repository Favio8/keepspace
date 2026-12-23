import * as Crypto from 'expo-crypto';

/** Short random hex id, e.g. `pin_3fa91c0d`. Uses the native CSPRNG. */
export function randomId(prefix: string, hexLength = 8): string {
  const bytes = Crypto.getRandomBytes(Math.ceil(hexLength / 2));
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return `${prefix}_${hex.slice(0, hexLength)}`;
}

export function uuid(): string {
  return Crypto.randomUUID();
}
