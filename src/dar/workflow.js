/**
 * Approval chain: Field Worker → Supervisor → Manager (BRD Annex B §7).
 *
 *   submitted            --supervisor approves--> supervisor_approved
 *   submitted | supervisor_approved --manager approves--> manager_approved
 *   submitted | supervisor_approved --reject (with reason)--> rejected
 *
 * `decide` is a pure function so the rules are unit-testable and shared by
 * activities and harvests.
 */

const MANAGER_LEVEL = ['manager', 'super_admin'];
const PENDING = ['submitted', 'supervisor_approved'];

/**
 * @returns {{status?: string, unchanged?: boolean, error?: string, statusCode?: number}}
 */
const decide = ({ status, role, action, remarks, isAuthor }) => {
  const deny = (statusCode, error) => ({ error, statusCode });

  if (!['supervisor', ...MANAGER_LEVEL].includes(role)) {
    return deny(403, 'Your role cannot approve or reject records');
  }
  // Segregation of duties: nobody signs off their own entry.
  if (isAuthor && role !== 'super_admin') {
    return deny(403, 'You cannot approve or reject your own record');
  }

  if (action === 'reject') {
    if (!remarks || !remarks.trim()) return deny(422, 'Rejection reason is required');
    if (status === 'rejected') return { unchanged: true };
    // A supervisor can only reject what is waiting at their level.
    const allowed = role === 'supervisor' ? status === 'submitted' : PENDING.includes(status);
    if (!allowed) return deny(422, `This record is not awaiting your decision (status: ${status})`);
    return { status: 'rejected' };
  }

  // approve
  if (role === 'supervisor') {
    if (status === 'supervisor_approved') return { unchanged: true };
    if (status !== 'submitted') return deny(422, `This record is not awaiting your approval (status: ${status})`);
    return { status: 'supervisor_approved' };
  }
  if (status === 'manager_approved') return { unchanged: true };
  if (!PENDING.includes(status)) return deny(422, `This record is not awaiting your approval (status: ${status})`);
  return { status: 'manager_approved' };
};

module.exports = { decide };
