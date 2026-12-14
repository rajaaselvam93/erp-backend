/**
 * MFA business rules for the DAR API.
 *
 * How the pieces fit together
 * ---------------------------
 *  - A user is "MFA-enabled" once a `dar_user_mfa` row has `confirmed_at` set.
 *  - Signing in with the password alone is then NOT enough: login returns a
 *    short-lived `mfa_token` (a different JWT audience, so it can never be used
 *    as an access token) and the session tokens are only issued after a valid
 *    one-time code (or a recovery code).
 *  - Session tokens minted after MFA carry an `mfa: true` claim, and so do their
 *    refresh tokens (recorded in `refresh_tokens.device_info`). The DAR
 *    middleware refuses a token without the claim for an MFA-enabled user — which
 *    is what stops a password-only login through the generic ERP `/auth/login`
 *    from being used against the DAR API.
 *  - Roles listed in DAR_MFA_REQUIRED_ROLES must enrol before they get a session.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const config = require('../../config');
const { User, RefreshToken } = require('../../models');
const userRepo = require('../../repositories/user.repository');
const { generateToken, generateRefreshToken } = require('../../utils/jwt.util');
const { sequelize, UserMfa } = require('../models');
const { httpError, iso } = require('../helpers');
const totp = require('./totp');
const secrets = require('./secrets');

// ─── Settings ────────────────────────────────────────────────────────────────

const intFromEnv = (name, fallback) => {
  const parsed = parseInt(process.env[name], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const settings = () => ({
  issuer: process.env.DAR_MFA_ISSUER || 'SPC DAR',
  maxAttempts: intFromEnv('DAR_MFA_MAX_ATTEMPTS', 5),
  lockMinutes: intFromEnv('DAR_MFA_LOCK_MINUTES', 15),
  tokenTtlSeconds: intFromEnv('DAR_MFA_TOKEN_TTL_SECONDS', 300),
  // Read on every call so the policy can be changed without a code change.
  requiredRoles: (process.env.DAR_MFA_REQUIRED_ROLES || '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean),
});

const isRequiredFor = (darRole) => settings().requiredRoles.includes(darRole);

const isEnabled = (row) => Boolean(row && row.confirmedAt);

/**
 * A stored timestamp as epoch milliseconds. The database connection returns
 * timestamps as plain UTC strings ('2026-12-03 10:05:00'), which `new Date()`
 * would read as LOCAL time and shift by the server's UTC offset — making a lock
 * look expired the moment it was set. `iso` reads them as UTC.
 */
const toMillis = (value) => (value ? Date.parse(iso(value)) : null);

const findRecord = (userId, options = {}) => UserMfa.findOne({ where: { userId }, ...options });

// ─── Credentials ─────────────────────────────────────────────────────────────

let dummyHash;
/** Compared against when no account matches, so an unknown user costs as much as a wrong password. */
const dummyPasswordHash = () => {
  dummyHash = dummyHash || bcrypt.hashSync('not-a-real-password', 12);
  return dummyHash;
};

/**
 * Finds the account for a login identifier (an email, or an employee id) and
 * checks its password. The same error is returned for "no such user" and "wrong
 * password", and an inactive account is only disclosed after the password was
 * right, so the response never reveals which accounts exist.
 */
const verifyCredentials = async (identifier, password) => {
  const byEmployeeId = await User.findOne({ where: { employeeId: identifier }, attributes: ['email'] });
  const email = (byEmployeeId ? byEmployeeId.email : identifier).trim().toLowerCase();
  const user = await userRepo.findByEmail(email);

  let valid = false;
  if (user) {
    valid = await user.comparePassword(password);
  } else {
    // No such account: still spend the same time hashing, so response time does
    // not reveal whether the account exists.
    await bcrypt.compare(password, dummyPasswordHash());
  }
  if (!user || !valid) throw httpError(401, 'Invalid email or password');
  if (user.status !== 'active') throw httpError(403, 'Account is inactive or suspended');
  return user;
};

// ─── Tokens ──────────────────────────────────────────────────────────────────

const MFA_AUDIENCE = 'evvo-erp-mfa';
const ISSUER = 'evvo-erp';

/** purpose: 'verify' (enter a code to finish signing in) | 'enroll' (set MFA up). */
const signMfaToken = (user, purpose) =>
  jwt.sign({ id: user.id, purpose }, config.jwt.secret, {
    expiresIn: settings().tokenTtlSeconds,
    issuer: ISSUER,
    audience: MFA_AUDIENCE,
  });

const readMfaToken = (token, purpose) => {
  try {
    const payload = jwt.verify(token, config.jwt.secret, { issuer: ISSUER, audience: MFA_AUDIENCE });
    if (payload.purpose === purpose && payload.id) return payload;
  } catch {
    // fall through to the single, uniform error
  }
  throw httpError(401, 'Your sign-in session expired — please sign in again', null, 'mfa_token_invalid');
};

/**
 * Mints a session. `mfa` records whether a second factor was proven, both in the
 * access token (checked by the DAR middleware) and on the stored refresh token
 * (so a refresh cannot launder a non-MFA session into an MFA one).
 */
const issueTokens = async (user, { mfa, device = {}, ipAddress = '', transaction } = {}) => {
  const payload = {
    id: user.id,
    email: user.email,
    roleId: user.roleId,
    companyId: user.companyId,
    role: user.role?.slug,
    ...(mfa ? { mfa: true } : {}),
  };
  const accessToken = generateToken(payload);
  // jti keeps two refresh tokens minted in the same second distinct.
  const refreshToken = generateRefreshToken({ id: user.id, jti: crypto.randomUUID() });

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);
  await RefreshToken.create(
    {
      userId: user.id,
      token: refreshToken,
      deviceInfo: { ...device, mfa: Boolean(mfa) },
      ipAddress,
      expiresAt,
    },
    { transaction }
  );
  return { accessToken, refreshToken };
};

const revokeSessions = (userId, transaction) =>
  RefreshToken.update({ isRevoked: true }, { where: { userId }, transaction });

// ─── Checking a code ─────────────────────────────────────────────────────────

/**
 * Checks a one-time code or recovery code for [userId] under a row lock.
 *
 * It RETURNS a result instead of throwing, because a failed attempt must still
 * commit its counter/lock update — a thrown error inside the transaction would
 * roll the counter back and make the lockout meaningless. `onSuccess` runs in
 * the same transaction, so "code accepted" and "what it authorises" commit
 * together or not at all.
 */
const attempt = async (userId, { code, recoveryCode }, { allowPending = false, onSuccess } = {}) => {
  const { maxAttempts, lockMinutes } = settings();

  return sequelize.transaction(async (transaction) => {
    const row = await findRecord(userId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row || (!row.confirmedAt && !allowPending)) return { ok: false, reason: 'not_enrolled' };

    const now = Date.now();
    const lockedUntil = toMillis(row.lockedUntil);
    if (lockedUntil !== null && lockedUntil > now) {
      return {
        ok: false,
        reason: 'locked',
        minutes: Math.max(1, Math.ceil((lockedUntil - now) / 60000)),
      };
    }

    let method = null;
    let step = null;
    let remaining = row.recoveryCodes || [];

    if (recoveryCode) {
      const hash = secrets.hashRecoveryCode(recoveryCode);
      const index = remaining.findIndex((h) => totp.safeEqual(h, hash));
      if (index >= 0) {
        method = 'recovery';
        remaining = remaining.filter((_, i) => i !== index); // single use
      }
    } else if (code) {
      step = totp.verifyTotp(secrets.decryptSecret(row.secretEncrypted), code, {
        afterStep: row.lastUsedStep == null ? -1 : Number(row.lastUsedStep),
      });
      if (step !== null) method = 'totp';
    }

    if (!method) {
      const failed = row.failedAttempts + 1;
      const lock = failed >= maxAttempts;
      await row.update(
        {
          failedAttempts: lock ? 0 : failed,
          lockedUntil: lock ? new Date(now + lockMinutes * 60000) : row.lockedUntil,
        },
        { transaction }
      );
      return lock ? { ok: false, reason: 'locked', minutes: lockMinutes, justLocked: true } : { ok: false, reason: 'invalid' };
    }

    await row.update(
      {
        failedAttempts: 0,
        lockedUntil: null,
        ...(method === 'totp' ? { lastUsedStep: step } : { recoveryCodes: remaining }),
      },
      { transaction }
    );
    const extra = onSuccess ? await onSuccess(row, transaction) : undefined;
    return { ok: true, method, row, recoveryRemaining: remaining.length, extra };
  });
};

/** Turns a failed `attempt` result into the HTTP error the client sees. */
const expectOk = (result) => {
  if (result.ok) return result;
  if (result.reason === 'locked') {
    throw httpError(
      429,
      `Too many incorrect codes. Try again in ${result.minutes} minute${result.minutes === 1 ? '' : 's'}.`,
      null,
      'mfa_locked'
    );
  }
  if (result.reason === 'not_enrolled') {
    throw httpError(401, 'Multi-factor authentication is not set up for this account', null, 'mfa_not_enrolled');
  }
  throw httpError(401, 'Invalid verification code', null, 'mfa_code_invalid');
};

// ─── Enrolment ───────────────────────────────────────────────────────────────

/** Starts (or restarts) enrolment: issues a fresh secret, not yet in force. */
const beginEnrollment = async (user) => {
  secrets.encryptSecret(Buffer.alloc(1)); // fail fast if the key is unusable
  const existing = await findRecord(user.id);
  if (isEnabled(existing)) {
    throw httpError(409, 'Multi-factor authentication is already enabled', null, 'mfa_already_enabled');
  }

  const secret = totp.generateSecret();
  const values = {
    secretEncrypted: secrets.encryptSecret(secret),
    confirmedAt: null,
    lastUsedStep: null,
    failedAttempts: 0,
    lockedUntil: null,
    recoveryCodes: null,
  };
  if (existing) await existing.update(values);
  else await UserMfa.create({ userId: user.id, ...values });

  const { issuer } = settings();
  return {
    secret: totp.base32Encode(secret),
    otpauth_uri: totp.otpauthUri({ secret, account: user.email, issuer }),
    issuer,
    account: user.email,
    digits: totp.DIGITS,
    period: totp.PERIOD_SECONDS,
    algorithm: 'SHA1',
  };
};

/**
 * Proves the user's authenticator works by checking its first code, then turns
 * MFA on, issues the recovery codes, ends every older (non-MFA) session and
 * returns a fresh MFA session so the user is not logged out.
 */
const confirmEnrollment = async (user, { code, device, ipAddress }) => {
  const existing = await findRecord(user.id);
  if (!existing) throw httpError(422, 'Start setup first', null, 'mfa_setup_required');
  if (isEnabled(existing)) {
    throw httpError(409, 'Multi-factor authentication is already enabled', null, 'mfa_already_enabled');
  }

  const codes = secrets.generateRecoveryCodes();
  expectOk(
    await attempt(user.id, { code }, {
      allowPending: true,
      onSuccess: async (row, transaction) => {
        await row.update({ confirmedAt: new Date(), recoveryCodes: codes.hashes }, { transaction });
        await User.update({ isTwoFactorEnabled: true }, { where: { id: user.id }, transaction });
        await revokeSessions(user.id, transaction);
      },
    })
  );

  const tokens = await issueTokens(user, { mfa: true, device, ipAddress });
  return { recoveryCodes: codes.plain, tokens };
};

/** Turns MFA off. Needs the password AND a current code, and ends all sessions. */
const disable = async (user, { password, code, recoveryCode, darRole }) => {
  if (isRequiredFor(darRole)) {
    throw httpError(403, 'Multi-factor authentication is mandatory for your role', null, 'mfa_required_by_policy');
  }
  const row = await findRecord(user.id);
  if (!isEnabled(row)) throw httpError(409, 'Multi-factor authentication is not enabled', null, 'mfa_not_enabled');
  if (!password || !(await user.comparePassword(password))) {
    throw httpError(401, 'Current password is incorrect');
  }

  expectOk(
    await attempt(user.id, { code, recoveryCode }, {
      onSuccess: async (locked, transaction) => {
        await locked.destroy({ transaction });
        await User.update({ isTwoFactorEnabled: false }, { where: { id: user.id }, transaction });
        await revokeSessions(user.id, transaction);
      },
    })
  );
};

/** Replaces the recovery codes (after proving possession of the authenticator). */
const regenerateRecoveryCodes = async (user, { code }) => {
  const fresh = secrets.generateRecoveryCodes();
  expectOk(
    await attempt(user.id, { code }, {
      onSuccess: (row, transaction) => row.update({ recoveryCodes: fresh.hashes }, { transaction }),
    })
  );
  return fresh.plain;
};

/** An administrator clears a user's MFA (e.g. a lost phone). Returns true if there was something to clear. */
const adminReset = async (targetUserId) =>
  sequelize.transaction(async (transaction) => {
    const row = await findRecord(targetUserId, { transaction, lock: transaction.LOCK.UPDATE });
    if (row) await row.destroy({ transaction });
    await User.update({ isTwoFactorEnabled: false }, { where: { id: targetUserId }, transaction });
    await revokeSessions(targetUserId, transaction);
    return Boolean(row);
  });

const status = async (userId, darRole) => {
  const row = await findRecord(userId);
  return {
    enabled: isEnabled(row),
    required: isRequiredFor(darRole),
    enrollment_pending: Boolean(row && !row.confirmedAt),
    recovery_codes_remaining: isEnabled(row) ? (row.recoveryCodes || []).length : 0,
    methods: ['totp', 'recovery_code'],
  };
};

module.exports = {
  toMillis,
  settings,
  isRequiredFor,
  isEnabled,
  findRecord,
  verifyCredentials,
  signMfaToken,
  readMfaToken,
  issueTokens,
  revokeSessions,
  attempt,
  expectOk,
  beginEnrollment,
  confirmEnrollment,
  disable,
  regenerateRecoveryCodes,
  adminReset,
  status,
};
