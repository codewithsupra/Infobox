import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

// AES-256-GCM token encryption. Stored form: v1:<iv>:<tag>:<ciphertext>, each part base64.
const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export type TokenKind = 'access' | 'refresh';

/** Binds a ciphertext to one user and one token kind, so blobs cannot be swapped between rows or columns. */
export function tokenAad(googleId: string, kind: TokenKind): string {
  return `${googleId}:${kind}`;
}

function loadKey(rawKey: string | undefined): Buffer {
  const encoded = (rawKey ?? process.env.ENCRYPTION_KEY ?? '').trim();
  if (!encoded) {
    throw new Error('ENCRYPTION_KEY is not set');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== encoded) {
    throw new Error(`ENCRYPTION_KEY must be base64 of exactly ${KEY_BYTES} bytes`);
  }
  return key;
}

/** Encrypts `plaintext`. `key` overrides ENCRYPTION_KEY (used by tests). */
export function encryptToken(plaintext: string, aad: string, key?: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, loadKey(key), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join(':');
}

/** Decrypts a value from encryptToken. Throws on tampering, a wrong key, or a wrong `aad`. */
export function decryptToken(blob: string, aad: string, key?: string): string {
  const parts = blob.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Unrecognized encrypted token format');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Unrecognized encrypted token format');
  }
  const decipher = createDecipheriv(ALGORITHM, loadKey(key), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
