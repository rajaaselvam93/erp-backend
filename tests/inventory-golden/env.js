/**
 * Must be required BEFORE anything from src/. It points the application at the
 * rehearsal database and refuses to run against anything else.
 *
 * Golden tests create and delete their own rows, and a few of them pin behaviour
 * that is deliberately destructive-looking (negative stock, overwritten stock).
 * They must never touch the live database, so the guard is code, not convention.
 */
// Credentials come from .env; only DB_NAME (and the rate limits) are overridden.
require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const target = process.env.GOLDEN_DB;

if (target) {
  if (!/^[A-Za-z0-9_]+_rehearsal$/.test(target)) {
    throw new Error(`GOLDEN_DB must be a *_rehearsal database, got "${target}".`);
  }
  process.env.DB_NAME = target;
  // The app's generic limiter allows 100 requests / 15 min per IP; the golden
  // suite makes more than that from a single address.
  process.env.RATE_LIMIT_MAX = '1000000';
  process.env.AUTH_RATE_LIMIT_MAX = '1000000';
  process.env.DAR_RATE_LIMIT_MAX = '1000000';
}

module.exports = { enabled: Boolean(target), db: target };
