/**
 * Applies an approval decision and writes its ledger row in ONE transaction, so
 * a record can never change status without the matching history entry (BRD
 * Annex B §11: every approval must be traceable to a user and a timestamp).
 */
const { sequelize, Approval } = require('./models');

// Supervisors decide at level 1; managers (and super admins) at level 2.
const levelFor = (role) =>
  role === 'supervisor' ? { level: 1, levelName: 'supervisor' } : { level: 2, levelName: 'manager' };

/**
 * @param {object} p
 * @param {object} p.row            the activity / harvest instance
 * @param {'activity'|'harvest'} p.resourceType
 * @param {string} p.newStatus
 * @param {'approve'|'reject'} p.action
 * @param {string} p.remarks
 * @param {object} p.req            for the approver id, role and tenant
 */
const applyDecision = async ({ row, resourceType, newStatus, action, remarks, req }) => {
  const { level, levelName } = levelFor(req.darRole);
  const trimmed = (remarks || '').trim();

  await sequelize.transaction(async (transaction) => {
    await row.update(
      {
        approvalStatus: newStatus,
        rejectionReason: action === 'reject' ? trimmed : null,
      },
      { transaction }
    );
    await Approval.create(
      {
        companyId: req.companyId || null,
        resourceType,
        resourceId: row.id,
        approverId: req.userId,
        level,
        levelName,
        status: action === 'reject' ? 'rejected' : 'approved',
        remarks: trimmed || null,
        actionedAt: new Date(),
      },
      { transaction }
    );
  });
};

module.exports = { applyDecision, levelFor };
