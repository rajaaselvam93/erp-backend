/**
 * HTTP handlers for multi-factor authentication. The rules live in ./service.js;
 * these only validate input, call it, audit, and shape the response.
 */
const { User } = require('../../models');
const userRepo = require('../../repositories/user.repository');
const serialize = require('../serializers');
const schemas = require('../validation');
const { ok, fail, httpError, strictCompanyScope, audit } = require('../helpers');
const service = require('./service');

const deviceOf = (req) => ({
  userAgent: req.headers['user-agent'],
  platform: req.headers['x-platform'] || 'mobile',
});

const validated = (schema, body) => {
  const { value, errors } = schemas.validate(schema, body);
  if (errors.length) throw httpError(422, errors[0].message, errors);
  return value;
};

/** Where the app should send the user after a successful sign-in. */
const sessionBody = (user, tokens, extra = {}) => ({
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken,
  user: serialize.user(user),
  ...extra,
});

// ─── Finishing a sign-in ─────────────────────────────────────────────────────

/** Second step of sign-in: the mfa_token from login plus a code or recovery code. */
const verify = async (req, res) => {
  const body = validated(schemas.mfaVerify, req.body);
  const { id } = service.readMfaToken(body.mfa_token, 'verify');

  const user = await userRepo.findByIdWithRelations(id);
  if (!user || user.status !== 'active') {
    throw httpError(401, 'Your sign-in session expired — please sign in again', null, 'mfa_token_invalid');
  }
  // Lets the audit helper attribute this request (there is no session yet).
  req.userId = user.id;
  req.companyId = user.companyId;

  const result = await service.attempt(user.id, {
    code: body.code,
    recoveryCode: body.recovery_code,
  });
  if (!result.ok) {
    if (result.justLocked) {
      await audit(req, {
        action: 'custom',
        resourceType: 'dar_mfa',
        resourceId: user.id,
        description: 'MFA locked after repeated incorrect codes',
      });
    }
    service.expectOk(result); // throws the right 401 / 429
  }

  const tokens = await service.issueTokens(user, {
    mfa: true,
    device: deviceOf(req),
    ipAddress: req.ip,
  });
  await userRepo.updateLastLogin(user.id, req.ip);
  await audit(req, {
    action: 'login',
    resourceType: 'dar_mfa',
    resourceId: user.id,
    description:
      result.method === 'recovery'
        ? `Signed in with a recovery code (${result.recoveryRemaining} left)`
        : 'Signed in with multi-factor authentication',
  });

  return ok(
    res,
    sessionBody(user, tokens, {
      mfa_method: result.method,
      recovery_codes_remaining: result.recoveryRemaining,
    }),
    'Login successful'
  );
};

// ─── Enrolment ───────────────────────────────────────────────────────────────

/** Issues a secret + provisioning URI for the authenticator app. Not in force until confirmed. */
const setup = async (req, res) => {
  const data = await service.beginEnrollment(req.user);
  await audit(req, {
    action: 'custom',
    resourceType: 'dar_mfa',
    resourceId: req.userId,
    description: 'MFA setup started',
  });
  return ok(res, data, 'Add this key to your authenticator app, then confirm with a code');
};

/** Proves the authenticator works, enables MFA, and returns the one-time recovery codes. */
const confirm = async (req, res) => {
  const { code } = validated(schemas.mfaConfirm, req.body);
  const { recoveryCodes, tokens } = await service.confirmEnrollment(req.user, {
    code,
    device: deviceOf(req),
    ipAddress: req.ip,
  });
  await audit(req, {
    action: 'custom',
    resourceType: 'dar_mfa',
    resourceId: req.userId,
    description: 'MFA enabled',
  });
  const fresh = await userRepo.findByIdWithRelations(req.userId);
  return ok(
    res,
    sessionBody(fresh, tokens, {
      recovery_codes: recoveryCodes,
      recovery_codes_note: 'Store these somewhere safe. Each can be used once and they are not shown again.',
    }),
    'Multi-factor authentication enabled'
  );
};

const status = async (req, res) =>
  ok(res, await service.status(req.userId, req.darRole), 'MFA status');

const disable = async (req, res) => {
  const body = validated(schemas.mfaDisable, req.body);
  await service.disable(req.user, {
    password: body.password,
    code: body.code,
    recoveryCode: body.recovery_code,
    darRole: req.darRole,
  });
  await audit(req, {
    action: 'custom',
    resourceType: 'dar_mfa',
    resourceId: req.userId,
    description: 'MFA disabled',
  });
  return ok(res, null, 'Multi-factor authentication disabled — please sign in again');
};

const regenerateRecoveryCodes = async (req, res) => {
  const { code } = validated(schemas.mfaConfirm, req.body);
  const codes = await service.regenerateRecoveryCodes(req.user, { code });
  await audit(req, {
    action: 'custom',
    resourceType: 'dar_mfa',
    resourceId: req.userId,
    description: 'MFA recovery codes regenerated',
  });
  return ok(res, { recovery_codes: codes }, 'New recovery codes issued; the old ones no longer work');
};

/** An administrator clears another user's MFA (e.g. a lost phone) and ends their sessions. */
const adminReset = async (req, res) => {
  if (req.params.id === req.userId) {
    return fail(res, 400, 'Use "disable" to turn off your own multi-factor authentication');
  }
  const target = await User.findOne({ where: { id: req.params.id, ...strictCompanyScope(req) } });
  if (!target) throw httpError(404, 'User not found');

  const hadMfa = await service.adminReset(target.id);
  await audit(req, {
    action: 'custom',
    resourceType: 'dar_mfa',
    resourceId: target.id,
    description: `MFA reset for ${target.email}${hadMfa ? '' : ' (it was not enabled)'}`,
  });
  return ok(res, { reset: hadMfa }, hadMfa ? 'MFA reset; the user must enrol again' : 'MFA was not enabled for this user');
};

module.exports = { verify, setup, confirm, status, disable, regenerateRecoveryCodes, adminReset };
