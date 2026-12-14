/**
 * Refresh-token rotation, version 2 (Stage 1 authentication fix).
 *
 * What it fixes (all reproduced on the real application during Gate 0):
 *  - Two simultaneous refreshes of one token both succeeded and left two live tokens.
 *  - A refresh whose response was lost could not be repeated: the old token was already
 *    revoked, so the app was signed out.
 *
 * How it works
 *  - One transaction, with a single-record lock on the presented token. The token is found
 *    by the SHA-256 hash that refresh_tokens.token_hash (a generated column) holds, through
 *    a unique index, so concurrent refreshes of different tokens never contend.
 *  - The successor of a refresh token is DERIVED, not random: its `jti` is
 *    HMAC(derivation key, "rot|" + the old token's jti) and its `iat` is the database clock at
 *    the moment of rotation (stored on the old row). The server can therefore regenerate the
 *    identical token string for a repeated request without storing the token readable.
 *  - A repeated request (lost response) inside the replay window returns that same token, with
 *    a fresh access token. A token whose replacement has already been used, or that is presented
 *    after the window, is treated as reuse: its whole chain is revoked, forward.
 *  - Every comparison of time uses the database clock, so several instances agree.
 *  - Failures that are not proof of theft (unknown or missing derivation key, regeneration
 *    mismatch) answer 401 WITHOUT revoking anything.
 *
 * Needs migration 20261204160000-refresh-token-rotation (columns revoked_at, replaced_by_id,
 * rotated_at_sec, rotation_kid, token_hash). It is deliberately written with raw SQL and does
 * not add attributes to the RefreshToken model, so code can be deployed (flag off) before the
 * migration is applied.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const config = require('../config');
const { sequelize, AuditLog } = require('../models');
const userRepo = require('../repositories/user.repository');
const { generateToken, verifyRefreshToken } = require('../utils/jwt.util');
const logger = require('../utils/logger.util');
const mfa = require('./mfa/service');
const { httpError } = require('./helpers');

const GENERIC = 'Refresh token expired or revoked';
const MAX_CHAIN = 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest('hex');
const isEnabled = () => Boolean(config.refresh && config.refresh.v2Enabled);

// ─── Derived successor ───────────────────────────────────────────────────────

const seedOf = (decoded, presented) => decoded.jti || sha256(presented);

/** The deterministic successor token. Same inputs always give the same string. */
const successorToken = ({ userId, seed, kid, iat }) => {
  const key = config.refresh.successorKeys[kid];
  return jwt.sign({ id: userId, jti: hmac(key, `rot|${seed}`), iat }, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshExpiresIn,
    issuer: 'evvo-erp',
    audience: 'evvo-erp-client',
  });
};

const accessTokenFor = (user, hadMfa) =>
  generateToken({
    id: user.id,
    email: user.email,
    roleId: user.roleId,
    companyId: user.companyId,
    role: user.role?.slug,
    ...(hadMfa ? { mfa: true } : {}),
  });

// ─── Per-user rate limit (in memory, per instance; see the shared-store decision) ─────────────

const userHits = new Map();
const limitUser = (userId) => {
  const { rateLimitWindowMs: windowMs, rateLimitUserMax: max } = config.refresh;
  const now = Date.now();
  const hits = (userHits.get(userId) || []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    const err = httpError(429, 'Too many refresh requests. Please wait a moment and try again.', null, 'rate_limited');
    err.retryAfter = Math.max(1, Math.ceil((windowMs - (now - hits[0])) / 1000));
    userHits.set(userId, hits);
    throw err;
  }
  hits.push(now);
  userHits.set(userId, hits);
  if (userHits.size > 5000) for (const [k, v] of userHits) if (!v.some((t) => now - t < windowMs)) userHits.delete(k);
};

// ─── Evidence ────────────────────────────────────────────────────────────────

const SECURITY_EVENTS = new Set(['replayed', 'reuse_detected', 'window_expired', 'key_unknown', 'key_mismatch']);
/** Structured log line (never the token) and, for security-relevant events, an audit row. */
const record = async (event, { user, userId, rowId, ip, userAgent, extra = {} }) => {
  const warn = event !== 'rotated' && event !== 'replayed';
  (warn ? logger.warn : logger.info)(`refresh ${event}`, { event, userId: userId || (user && user.id), rowId, ...extra });
  if (!SECURITY_EVENTS.has(event)) return;
  try {
    await AuditLog.create({
      userId: userId || (user && user.id) || null,
      companyId: (user && user.companyId) || null,
      action: 'custom',
      module: 'dar',
      resourceType: 'refresh_token',
      resourceId: rowId ? String(rowId) : null,
      description: `Refresh token ${event.replace('_', ' ')}`,
      ipAddress: ip,
      userAgent: userAgent ? String(userAgent).slice(0, 500) : null,
      status: event === 'replayed' ? 'success' : 'warning',
      metadata: { event, ...extra },
    });
  } catch (err) {
    logger.error('refresh audit entry failed:', err);
  }
};

const isDeadlock = (e) => /deadlock/i.test(String((e && e.message) || '')) || (e && e.parent && e.parent.code === 'ER_LOCK_DEADLOCK');
const isLockTimeout = (e) => (e && e.parent && e.parent.code === 'ER_LOCK_WAIT_TIMEOUT') || /lock wait timeout/i.test(String((e && e.message) || ''));

// ─── Transaction body ────────────────────────────────────────────────────────

const deviceInfoOf = (row) => {
  try {
    return typeof row.device_info === 'string' ? JSON.parse(row.device_info || '{}') : row.device_info || {};
  } catch {
    return {};
  }
};

/** Runs fn(query, exec) inside a transaction with a short lock wait. */
const inTransaction = (fn) =>
  sequelize.transaction(async (t) => {
    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t, type: sequelize.QueryTypes.SELECT });
    const x = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t });
    await x('SET SESSION innodb_lock_wait_timeout = :s', { s: config.refresh.lockWaitSeconds });
    try {
      return await fn(q, x);
    } finally {
      await x('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {});
    }
  });

/** Inserts the successor row and marks the old one rotated. Returns the new token string. */
const rotateRow = async (x, { row, userId, seed, nowSec, ip }) => {
  const kid = config.refresh.successorActiveKid;
  const newToken = successorToken({ userId, seed, kid, iat: Number(nowSec) });
  const newId = crypto.randomUUID();
  await x(
    'INSERT INTO refresh_tokens (id, user_id, token, device_info, ip_address, is_revoked, expires_at, created_at) ' +
      'VALUES (:id, :u, :tk, :di, :ip, 0, DATE_ADD(NOW(), INTERVAL 7 DAY), NOW())',
    { id: newId, u: userId, tk: newToken, di: JSON.stringify(deviceInfoOf(row)), ip: String(ip || '').slice(0, 50) }
  );
  await x('UPDATE refresh_tokens SET is_revoked = 1, revoked_at = NOW(), replaced_by_id = :nid, rotated_at_sec = :n, rotation_kid = :k WHERE id = :id', {
    nid: newId,
    n: nowSec,
    k: kid,
    id: row.id,
  });
  return newToken;
};

/** Revokes every unrevoked descendant of a token, walking forward through replaced_by_id. */
const revokeChainFrom = async (q, x, startId) => {
  let id = startId;
  let revoked = 0;
  for (let i = 0; id && i < MAX_CHAIN; i += 1) {
    const [r] = await q('SELECT id, is_revoked, replaced_by_id FROM refresh_tokens WHERE id = :id FOR UPDATE', { id });
    if (!r) break;
    if (!r.is_revoked) {
      await x('UPDATE refresh_tokens SET is_revoked = 1, revoked_at = NOW() WHERE id = :id', { id: r.id });
      revoked += 1;
    }
    id = r.replaced_by_id;
  }
  return revoked;
};

// ─── Public: refresh ─────────────────────────────────────────────────────────

/**
 * Exchanges a refresh token for a new pair. Throws httpError (401, 429, 503) for refusals.
 * @returns {{accessToken: string, refreshToken: string}}
 */
const refresh = async (presented, { ip, userAgent } = {}) => {
  let decoded;
  try {
    decoded = verifyRefreshToken(presented);
  } catch {
    throw httpError(401, 'Invalid or expired refresh token');
  }
  limitUser(decoded.id);

  const user = await userRepo.findByIdWithRelations(decoded.id);
  if (!user || user.status !== 'active') {
    await record('inactive_user', { userId: decoded.id, ip, userAgent });
    throw httpError(401, 'User not found or inactive');
  }
  const mfaEnabled = mfa.isEnabled(await mfa.findRecord(user.id));
  const hash = sha256(presented);
  const seed = seedOf(decoded, presented);
  const ctx = { user, ip, userAgent };

  const attempt = () =>
    inTransaction(async (q, x) => {
      const [row] = await q(
        'SELECT *, (expires_at < NOW()) AS is_expired FROM refresh_tokens WHERE user_id = :u AND token_hash = :h FOR UPDATE',
        { u: decoded.id, h: hash }
      );
      if (!row || row.is_expired) return { error: httpError(401, GENERIC), event: ['unknown_token', null] };
      const [{ n: nowSec }] = await q('SELECT UNIX_TIMESTAMP() AS n', {});
      const hadMfa = deviceInfoOf(row).mfa === true;

      if (!row.is_revoked) {
        if (mfaEnabled && !hadMfa) {
          return { error: httpError(401, 'Multi-factor verification required — please sign in again', null, 'mfa_required'), event: ['mfa_required', row.id] };
        }
        const refreshToken = await rotateRow(x, { row, userId: decoded.id, seed, nowSec, ip });
        return { tokens: { accessToken: accessTokenFor(user, hadMfa), refreshToken }, event: ['rotated', row.id] };
      }

      // The presented token was already rotated or revoked.
      if (!row.replaced_by_id) return { error: httpError(401, GENERIC), event: ['revoked_no_replacement', row.id] };
      const [rep] = await q('SELECT * FROM refresh_tokens WHERE id = :id FOR UPDATE', { id: row.replaced_by_id });
      const age = Number(nowSec) - Number(row.rotated_at_sec);
      if (age > config.refresh.replayWindowSeconds || !rep || rep.is_revoked) {
        const revoked = await revokeChainFrom(q, x, row.replaced_by_id);
        return {
          error: httpError(401, GENERIC),
          event: [age > config.refresh.replayWindowSeconds ? 'window_expired' : 'reuse_detected', row.id, { revokedDescendants: revoked }],
        };
      }
      if (!config.refresh.successorKeys[row.rotation_kid]) return { error: httpError(401, GENERIC), event: ['key_unknown', row.id, { kid: row.rotation_kid }] };
      const regenerated = successorToken({ userId: decoded.id, seed, kid: row.rotation_kid, iat: Number(row.rotated_at_sec) });
      if (sha256(regenerated) !== rep.token_hash) return { error: httpError(401, GENERIC), event: ['key_mismatch', row.id] };
      return { tokens: { accessToken: accessTokenFor(user, hadMfa), refreshToken: regenerated }, event: ['replayed', row.id] };
    });

  let outcome;
  try {
    outcome = await attempt();
  } catch (e) {
    if (isDeadlock(e)) {
      logger.warn('refresh deadlock, retrying once');
      try {
        outcome = await attempt();
      } catch (e2) {
        if (isLockTimeout(e2) || isDeadlock(e2)) throw busy();
        throw e2;
      }
    } else if (isLockTimeout(e)) {
      throw busy();
    } else {
      throw e;
    }
  }
  // Evidence and revocations were committed by the transaction; only now report the refusal.
  const [name, rowId, extra] = outcome.event;
  await record(name, { ...ctx, userId: decoded.id, rowId, extra });
  if (outcome.error) throw outcome.error;
  return outcome.tokens;
};

const busy = () => {
  const err = httpError(503, 'The service is busy. Please try again.', null, 'refresh_busy');
  err.retryAfter = 1;
  return err;
};

// ─── Public: password change keeps the current session ───────────────────────

/**
 * Called after a password change. Revokes every OTHER refresh token of the user and rotates the
 * presented one, returning a fresh pair so the current session continues. Returns null when it
 * cannot (feature off, no/invalid token, wrong owner): the caller then revokes all sessions, which
 * is the previous behaviour.
 */
const keepSession = async (userId, presented, { ip, userAgent } = {}) => {
  if (!isEnabled() || !presented) return null;
  let decoded;
  try {
    decoded = verifyRefreshToken(presented);
  } catch {
    return null;
  }
  if (decoded.id !== userId) return null;
  const user = await userRepo.findByIdWithRelations(userId);
  if (!user || user.status !== 'active') return null;
  const hash = sha256(presented);
  const seed = seedOf(decoded, presented);
  let outcome;
  try {
    outcome = await inTransaction(async (q, x) => {
      const [row] = await q('SELECT *, (expires_at < NOW()) AS is_expired FROM refresh_tokens WHERE user_id = :u AND token_hash = :h FOR UPDATE', { u: userId, h: hash });
      if (!row || row.is_expired || row.is_revoked) return null;
      const [{ n: nowSec }] = await q('SELECT UNIX_TIMESTAMP() AS n', {});
      await x('UPDATE refresh_tokens SET is_revoked = 1, revoked_at = NOW() WHERE user_id = :u AND id <> :id AND is_revoked = 0', { u: userId, id: row.id });
      const refreshToken = await rotateRow(x, { row, userId, seed, nowSec, ip });
      return { accessToken: accessTokenFor(user, deviceInfoOf(row).mfa === true), refreshToken, rowId: row.id };
    });
  } catch (e) {
    logger.warn('keepSession failed, falling back to revoking all sessions', { message: e.message });
    return null;
  }
  if (!outcome) return null;
  await record('session_kept_after_password_change', { user, userId, rowId: outcome.rowId, ip, userAgent });
  return { accessToken: outcome.accessToken, refreshToken: outcome.refreshToken };
};

module.exports = { isEnabled, refresh, keepSession, successorToken, sha256, seedOf };
