/**
 * DAR auth + user endpoints. Password change and logout reuse the ERP auth
 * service. Login and refresh are DAR's own because they must take multi-factor
 * authentication into account (see ../mfa/service.js); the request/response
 * shapes are the mobile contract's.
 */
const { Op } = require('sequelize');
const { User, Role, AuditLog, RefreshToken } = require('../../models');
const authService = require('../../services/auth.service');
const userRepo = require('../../repositories/user.repository');
const { verifyRefreshToken } = require('../../utils/jwt.util');
const mfa = require('../mfa/service');
const rotation = require('../refreshRotation');
const serialize = require('../serializers');
const schemas = require('../validation');
const { PERMISSIONS_BY_ROLE } = require('../constants');
const { ok, okList, fail, httpError, paging, iso, audit } = require('../helpers');

// Users and audit entries are never shared across companies (unlike master data,
// which may be platform-wide), so these lists use a strict company match.
const strictScope = (req) => (req.companyId ? { companyId: req.companyId } : {});

const deviceOf = (req) => ({
  userAgent: req.headers['user-agent'],
  platform: req.headers['x-platform'] || 'mobile',
});

/**
 * Step one of signing in. A correct password gives a session straight away —
 * unless the account uses multi-factor authentication, in which case it returns
 * a short-lived `mfa_token` instead and the session only follows a valid code
 * (POST /auth/mfa/verify). If the account's role MUST use MFA but has not set it
 * up, it returns an enrolment token so it can do so first.
 */
const login = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.login, req.body);
  if (errors.length) return fail(res, 422, 'username and password are required', errors);

  // `username` is the account email, or an employee id.
  const user = await mfa.verifyCredentials((value.username || value.email).trim(), value.password);
  const { tokenTtlSeconds } = mfa.settings();

  if (mfa.isEnabled(await mfa.findRecord(user.id))) {
    return ok(
      res,
      {
        mfa_required: true,
        mfa_token: mfa.signMfaToken(user, 'verify'),
        mfa_methods: ['totp', 'recovery_code'],
        expires_in: tokenTtlSeconds,
      },
      'Multi-factor verification required'
    );
  }
  if (mfa.isRequiredFor(serialize.darRoleOf(user))) {
    return ok(
      res,
      {
        mfa_enrollment_required: true,
        mfa_token: mfa.signMfaToken(user, 'enroll'),
        expires_in: tokenTtlSeconds,
      },
      'Multi-factor enrolment required'
    );
  }

  const tokens = await mfa.issueTokens(user, { mfa: false, device: deviceOf(req), ipAddress: req.ip });
  await userRepo.updateLastLogin(user.id, req.ip);
  return ok(
    res,
    { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: serialize.user(user) },
    'Login successful'
  );
};

/**
 * Rotates a refresh token. The new session keeps the old one's multi-factor
 * status: a refresh token from a password-only login cannot be exchanged for an
 * MFA-verified session.
 */
const refresh = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.refresh, req.body);
  if (errors.length) return fail(res, 422, 'refreshToken is required', errors);

  // Rotation V2 (atomic, replay-safe). Off until the migration is applied and the key ring is set.
  if (rotation.isEnabled()) {
    const tokens = await rotation.refresh(value.refreshToken, { ip: req.ip, userAgent: req.headers['user-agent'] });
    return ok(res, tokens, 'Token refreshed');
  }

  let decoded;
  try {
    decoded = verifyRefreshToken(value.refreshToken);
  } catch {
    throw httpError(401, 'Invalid or expired refresh token');
  }
  const stored = await RefreshToken.findOne({
    where: { token: value.refreshToken, userId: decoded.id, isRevoked: false },
  });
  if (!stored || mfa.toMillis(stored.expiresAt) < Date.now()) {
    throw httpError(401, 'Refresh token expired or revoked');
  }
  const user = await userRepo.findByIdWithRelations(decoded.id);
  if (!user || user.status !== 'active') throw httpError(401, 'User not found or inactive');

  const hadMfa = Boolean(stored.deviceInfo && stored.deviceInfo.mfa === true);
  if (mfa.isEnabled(await mfa.findRecord(user.id)) && !hadMfa) {
    throw httpError(401, 'Multi-factor verification required — please sign in again', null, 'mfa_required');
  }

  await stored.update({ isRevoked: true });
  const tokens = await mfa.issueTokens(user, {
    mfa: hadMfa,
    device: { ...(stored.deviceInfo || {}) },
    ipAddress: req.ip,
  });
  return ok(res, tokens, 'Token refreshed');
};

const logout = async (req, res) => {
  await authService.logout(req.userId, req.body && req.body.refreshToken);
  return ok(res, null, 'Logged out successfully');
};

const profile = async (req, res) => ok(res, serialize.user(req.user), 'Profile fetched');

const changePassword = async (req, res) => {
  const { value, errors } = schemas.validate(schemas.changePassword, req.body);
  if (errors.length) return fail(res, 422, errors[0].message, errors);
  // With the session's refresh token in the body (and rotation V2 on) the other sessions are revoked and
  // this one continues on a fresh token pair. Otherwise every session is revoked, as before.
  const tokens = await authService.changePassword(req.userId, value.currentPassword, value.newPassword, {
    keepSession: () => rotation.keepSession(req.userId, value.refreshToken, { ip: req.ip, userAgent: req.headers['user-agent'] }),
  });
  await audit(req, {
    action: 'update',
    resourceType: 'user_password',
    resourceId: req.userId,
    description: tokens ? 'Password changed (current session kept, others revoked)' : 'Password changed',
  });
  return ok(res, tokens, 'Password changed successfully');
};

// ─── Users (read-only for now) ───────────────────────────────────────────────

const listUsers = async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const where = { ...strictScope(req) };
  if (req.query.search) {
    const like = `%${req.query.search}%`;
    where[Op.or] = [
      { firstName: { [Op.like]: like } },
      { lastName: { [Op.like]: like } },
      { email: { [Op.like]: like } },
    ];
  }
  const { count, rows } = await User.findAndCountAll({
    where,
    include: [{ model: Role, as: 'role' }],
    order: [['createdAt', 'DESC']],
    limit,
    offset,
    distinct: true,
  });
  return okList(res, rows.map(serialize.user), { page, limit, total: count });
};

const listRoles = async (req, res) =>
  ok(res, Object.keys(PERMISSIONS_BY_ROLE).map(serialize.role), 'Roles fetched');

const listAuditLogs = async (req, res) => {
  const { limit, offset, page } = paging(req.query);
  const { count, rows } = await AuditLog.findAndCountAll({
    where: { ...strictScope(req) },
    order: [['createdAt', 'DESC']],
    limit,
    offset,
  });

  // The audit table has no user association, so resolve names in one query.
  const userIds = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
  const users = userIds.length
    ? await User.findAll({ where: { id: userIds }, attributes: ['id', 'firstName', 'lastName', 'email'] })
    : [];
  const names = new Map(
    users.map((u) => [u.id, `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email])
  );

  const data = rows.map((r) => ({
    id: r.id,
    action: r.action,
    user_id: r.userId || '',
    user_name: names.get(r.userId) || '—',
    resource: r.resourceType || r.module || '',
    resource_id: r.resourceId || '',
    timestamp: iso(r.createdAt),
    detail: r.description,
  }));
  return okList(res, data, { page, limit, total: count });
};

module.exports = { login, refresh, logout, profile, changePassword, listUsers, listRoles, listAuditLogs };
