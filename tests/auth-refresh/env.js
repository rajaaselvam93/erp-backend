/**
 * Must be required BEFORE anything from src/. Points the application at a rehearsal database and
 * refuses to run against anything else, sets random test secrets and the refresh-rotation settings.
 *
 *   AUTHTEST_DB=evvo_erp_rehearsal npx jest tests/auth-refresh --runInBand --coverage=false
 *
 * The rehearsal database must already have migration 20261204160000-refresh-token-rotation applied
 * (the suite checks and says so).
 */
const crypto = require('crypto');

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const target = process.env.AUTHTEST_DB;
if (target) {
  if (!/^[A-Za-z0-9_]+_rehearsal$/.test(target)) {
    throw new Error(`AUTHTEST_DB must be a *_rehearsal database, got "${target}".`);
  }
  process.env.DB_NAME = target;
  process.env.NODE_ENV = 'test';
  // Random secrets for this run: tokens minted here can never authenticate against another server.
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.REFRESH_V2_ENABLED = 'true';
  process.env.REFRESH_SUCCESSOR_KEYS = `k1:${crypto.randomBytes(32).toString('hex')},k2:${crypto.randomBytes(32).toString('hex')}`;
  process.env.REFRESH_SUCCESSOR_ACTIVE_KID = 'k1';
  process.env.REFRESH_RATE_LIMIT_USER_MAX = '100000';
  process.env.RATE_LIMIT_MAX = '1000000';
  process.env.AUTH_RATE_LIMIT_MAX = '1000000';
  process.env.DAR_RATE_LIMIT_MAX = '1000000';
}

module.exports = { enabled: Boolean(target), db: target };
