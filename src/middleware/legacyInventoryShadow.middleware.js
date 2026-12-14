/**
 * SHADOW MODE for the legacy /api/v1/inventory routes (INV-B7, INV-19).
 *
 * The approved plan tightens who may use the legacy screens. Before that is enforced, management wants
 * 14 days of evidence of who would be affected. This middleware ONLY OBSERVES: it never blocks, never
 * changes a response, never touches the database. It writes one structured log line for every request the
 * proposed matrix would have refused.
 *
 * Proposed matrix (only the two changes decision INV-F7 names; both still need your confirmation, INV-F2):
 *   - employees become read-only (any POST, PUT, PATCH or DELETE would be refused)
 *   - managers lose item DELETE
 *
 * Enforcement is deliberately NOT implemented here and must stay off until F2 and F7 are confirmed.
 */
const logger = require('../utils/logger.util');

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Pure: what would the proposed matrix say about this request? */
const evaluate = ({ method, path, roleSlug }) => {
  const m = String(method || '').toUpperCase();
  const role = String(roleSlug || '');
  if (role === 'employee' && WRITE.has(m)) return { wouldDeny: true, rule: 'employee_read_only' };
  if (role === 'manager' && m === 'DELETE' && /^\/items\/[^/]+\/?$/.test(path || '')) return { wouldDeny: true, rule: 'manager_no_item_delete' };
  return { wouldDeny: false, rule: null };
};

const shadow = (req, res, next) => {
  try {
    const verdict = evaluate({ method: req.method, path: req.path, roleSlug: req.user && req.user.role && req.user.role.slug });
    if (verdict.wouldDeny) {
      logger.warn('legacy-inventory shadow: this request WOULD be refused under the proposed matrix', {
        event: 'legacy_inventory_shadow_deny',
        rule: verdict.rule,
        method: req.method,
        path: req.originalUrl,
        userId: req.user && req.user.id,
        role: req.user && req.user.role && req.user.role.slug,
        enforced: false,
      });
    }
  } catch (e) {
    // Observing must never break a request.
    logger.error('legacy-inventory shadow failed', { message: e.message });
  }
  return next();
};

module.exports = { shadow, evaluate };
