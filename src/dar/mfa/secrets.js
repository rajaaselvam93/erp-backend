/**
 * Protecting MFA material at rest.
 *
 *  - The TOTP secret is encrypted with AES-256-GCM (authenticated: a tampered or
 *    truncated value fails to decrypt instead of yielding a wrong secret).
 *  - Recovery codes are never stored; only an HMAC-SHA256 of each, keyed by a key
 *    derived from the server's ENCRYPTION_KEY. A database leak alone therefore
 *    gives an attacker nothing they can brute-force offline.
 *
 * Both keys derive from ENCRYPTION_KEY, so rotating or losing it invalidates
 * every enrolment — keep it stable and backed up.
 */
const crypto = require('crypto');
const config = require('../../config');
const { httpError } = require('../helpers');

const INSECURE_DEFAULT = 'default_encryption_key_32chars!!';
const VERSION = 'v1';
const AAD = Buffer.from('dar-mfa-secret');

const b64 = (buffer) => buffer.toString('base64url');

/** Refuses to run production MFA on the shipped placeholder key. */
const masterKey = () => {
  const raw = String(config.encryption.key || '');
  if (config.app.isProduction && (raw === INSECURE_DEFAULT || raw.length < 32)) {
    throw httpError(500, 'MFA is unavailable: the server ENCRYPTION_KEY is not configured securely');
  }
  return raw;
};

const derive = (purpose) =>
  crypto.createHmac('sha256', masterKey()).update(`dar-mfa:${purpose}`).digest();

/** @returns {string} "v1.<iv>.<tag>.<ciphertext>" */
const encryptSecret = (secret) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', derive('secret'), iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [VERSION, b64(iv), b64(cipher.getAuthTag()), b64(ciphertext)].join('.');
};

/** @throws if the value was tampered with, truncated or encrypted with another key. */
const decryptSecret = (envelope) => {
  const [version, iv, tag, ciphertext] = String(envelope).split('.');
  if (version !== VERSION || !iv || !tag || !ciphertext) {
    throw new Error('Unrecognised MFA secret format');
  }
  const ivBytes = Buffer.from(iv, 'base64url');
  const tagBytes = Buffer.from(tag, 'base64url');
  // Node's GCM would otherwise accept a SHORTENED tag (4–16 bytes), which an
  // attacker could use to weaken the integrity check. Only the full 16-byte tag
  // we always write is valid.
  if (ivBytes.length !== 12 || tagBytes.length !== 16) {
    throw new Error('Malformed MFA secret');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', derive('secret'), ivBytes, {
    authTagLength: 16,
  });
  decipher.setAAD(AAD);
  decipher.setAuthTag(tagBytes);
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]);
};

// ─── Recovery codes ──────────────────────────────────────────────────────────

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I — easy to read aloud
const CODE_LENGTH = 16; // ~80 bits of entropy
const CODE_COUNT = 10;

/** Upper-cases and strips spaces/dashes so "abcd-efgh …" matches however typed. */
const normalizeRecoveryCode = (input) => String(input ?? '').toUpperCase().replace(/[\s-]/g, '');

const hashRecoveryCode = (code) =>
  crypto.createHmac('sha256', derive('recovery')).update(normalizeRecoveryCode(code)).digest('hex');

/** @returns {{ plain: string[], hashes: string[] }} plain codes are shown ONCE. */
const generateRecoveryCodes = (count = CODE_COUNT) => {
  const plain = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(CODE_LENGTH);
    // 32 symbols divide 256 evenly, so a plain modulo introduces no bias.
    const raw = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
    plain.push(raw.match(/.{4}/g).join('-'));
  }
  return { plain, hashes: plain.map(hashRecoveryCode) };
};

module.exports = {
  encryptSecret,
  decryptSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  generateRecoveryCodes,
  CODE_COUNT,
};
