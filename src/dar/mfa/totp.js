/**
 * Time-based one-time passwords (RFC 6238, built on HOTP / RFC 4226) using only
 * Node's crypto — no third-party dependency in the authentication path.
 *
 * Parameters are the ones every authenticator app (Google Authenticator,
 * Microsoft Authenticator, Authy, …) supports: HMAC-SHA1, 6 digits, 30-second
 * steps. The secret is 160 bits, the size RFC 4226 recommends.
 */
const crypto = require('crypto');

const DIGITS = 6;
const PERIOD_SECONDS = 30;
const SECRET_BYTES = 20;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// ─── Base32 (RFC 4648) — the encoding authenticator apps expect ──────────────

const base32Encode = (buffer) => {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
};

/** Accepts upper/lower case, spaces and '=' padding; throws on anything else. */
const base32Decode = (text) => {
  const clean = String(text).toUpperCase().replace(/[\s=]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const index = BASE32.indexOf(ch);
    if (index < 0) throw new Error('Invalid base32 character');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
};

// ─── HOTP / TOTP ─────────────────────────────────────────────────────────────

/** RFC 4226 §5.3 dynamic truncation. */
const hotp = (secret, counter, digits = DIGITS) => {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', secret).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
};

/** The time-step (counter) a moment falls in. */
const stepAt = (ms = Date.now(), period = PERIOD_SECONDS) => Math.floor(ms / 1000 / period);

const totp = (secret, ms = Date.now()) => hotp(secret, stepAt(ms));

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/**
 * Checks [code] against the steps within ±[window] of now (one step either side
 * absorbs normal clock drift between phone and server).
 *
 * `afterStep` is the last step already accepted: any step at or before it is
 * ignored, so a code that was used once can never be used again.
 *
 * @returns {number|null} the matched step, or null if the code is wrong/stale.
 */
const verifyTotp = (secret, code, { ms = Date.now(), window = 1, afterStep = -1 } = {}) => {
  const candidate = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(candidate)) return null;

  const current = stepAt(ms);
  let matched = null;
  // Every step is compared (no early exit) so timing does not reveal which, if
  // any, step matched.
  for (let step = current - window; step <= current + window; step += 1) {
    const ok = safeEqual(hotp(secret, step), candidate);
    if (ok && step > afterStep) matched = step;
  }
  return matched;
};

const generateSecret = () => crypto.randomBytes(SECRET_BYTES);

/**
 * The provisioning URI an authenticator app reads (usually from a QR code).
 * @see https://github.com/google/google-authenticator/wiki/Key-Uri-Format
 */
const otpauthUri = ({ secret, account, issuer }) => {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, '%20')}`;
};

module.exports = {
  DIGITS,
  PERIOD_SECONDS,
  base32Encode,
  base32Decode,
  hotp,
  totp,
  stepAt,
  verifyTotp,
  generateSecret,
  otpauthUri,
  safeEqual,
};
