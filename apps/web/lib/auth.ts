const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const enc = (s: string) => new TextEncoder().encode(s);

/** The login key comes from the seed but, through HKDF, reveals nothing about the spending keys. */
export async function deriveAuthKey(words: string) {
  const base = await crypto.subtle.importKey('raw', enc(words), 'HKDF', false, ['deriveBits']);
  const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc('depix-wallet'), info: enc('auth-v1') }, base, 256));
  const prefix = Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]);
  const pkcs8 = new Uint8Array(48);
  pkcs8.set(prefix); pkcs8.set(seed, 16);
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
  const { x } = await crypto.subtle.exportKey('jwk', key);
  const pub = Uint8Array.from(atob(x!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return {
    publicKey: hex(pub),
    sign: async (message: string) => hex(new Uint8Array(await crypto.subtle.sign('Ed25519', key, enc(message)))),
  };
}
