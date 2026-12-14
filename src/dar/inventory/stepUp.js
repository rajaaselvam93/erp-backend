/**
 * Step-up for sensitive inventory actions, built ONLY on the existing MFA capability: the caller sends
 * a current authenticator code (`stepUpCode`) and it is verified through the existing MFA service,
 * which already handles lockout and one-time use of a code.
 *
 * This is NOT the approved "5-minute step-up token" (SH-03). That needs a new auth endpoint, and
 * authentication changes are not approved, so it is not built. This module is the single seam to swap
 * when it is. It fails closed: a user without MFA, a missing code or a wrong code is refused.
 */
const mfaService = require('../mfa/service');
const { InventoryError } = require('./errors');

const verifyStepUp = async (userId, code) => {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
    throw new InventoryError('step_up_required', 'Enter your current authenticator code to confirm this action', { status: 403 });
  }
  const result = await mfaService.attempt(userId, { code: code.trim() });
  if (!result.ok) {
    const locked = result.reason === 'locked';
    throw new InventoryError(
      locked ? 'step_up_locked' : result.reason === 'not_enrolled' ? 'step_up_unavailable' : 'step_up_failed',
      locked ? 'Too many wrong codes. Try again later.' : result.reason === 'not_enrolled' ? 'Multi-factor authentication must be set up before approving' : 'That code was not accepted',
      { status: 403 }
    );
  }
  return true;
};

module.exports = { verifyStepUp };
