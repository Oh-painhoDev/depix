import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';

export const sha256 = (v: string) => createHash('sha256').update(v).digest();
export const newToken = () => randomBytes(32).toString('base64url');
// Hash first so that length never leaks and timingSafeEqual never throws.
export const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

export function verifyEd25519(publicKeyHex: string, message: string, signatureHex: string): boolean {
  try {
    const key = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
    return verify(null, Buffer.from(message), createPublicKey({ key, format: 'der', type: 'spki' }), Buffer.from(signatureHex, 'hex'));
  } catch { return false; }
}

export class Crypto {
  constructor(private dataKey: string, private hmacKey: string) {}

  encrypt(text: string): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', Buffer.from(this.dataKey, 'hex'), iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }

  decrypt(data: Buffer): string {
    const d = createDecipheriv('aes-256-gcm', Buffer.from(this.dataKey, 'hex'), data.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString('utf8');
  }

  hmac(text: string): Buffer {
    return createHmac('sha256', Buffer.from(this.hmacKey, 'hex')).update(text).digest();
  }
}
