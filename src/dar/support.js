/**
 * Writers shared by the Inventory and Attendance features for two legacy tables whose real shape differs
 * from what a feature would naturally want. Found by the first run against a real database (the DB-free
 * tests could not see either problem):
 *
 *  - `audit_logs.action` is a fixed ENUM (create, read, update, delete, login, logout, export, import,
 *    approve, reject, custom). A feature event name such as "attendance_check_in" is rejected with
 *    "Data truncated". The event name is kept in `metadata.event`; `action` is the closest enum value.
 *  - `notifications` has `created_at` only, but the `Notification` model also expects `updated_at`, so
 *    `Notification.create` fails ("Unknown column 'updated_at'"). The shared model is legacy and is not
 *    changed here; rows are inserted with the table's real columns.
 *
 * Both run inside the caller's transaction, so an audit or notification failure rolls the change back
 * (fail closed), exactly as before.
 */
const crypto = require('crypto');
const { AuditLog, sequelize } = require('../models');

/** The closest value of the legacy `audit_logs.action` enum for a feature event name. */
const actionFor = (event) => {
  if (/reject/.test(event)) return 'reject';
  if (/approve/.test(event)) return 'approve';
  return 'custom';
};

const writeAudit = (t, { userId, companyId, module, event, resourceType, resourceId, description, newValues, ipAddress }) =>
  AuditLog.create(
    {
      userId, companyId, module, action: actionFor(event), resourceType,
      resourceId: resourceId === undefined || resourceId === null ? null : String(resourceId),
      description, newValues: newValues || null, ipAddress: ipAddress || null, status: 'success', metadata: { event },
    },
    { transaction: t }
  );

const NOTIFICATION_TYPES = ['info', 'success', 'warning', 'error', 'approval', 'mention', 'system', 'reminder'];

const writeNotification = (t, { userId, companyId, type, title, message, module, resourceId, link, metadata }) => {
  if (!NOTIFICATION_TYPES.includes(type)) throw new Error(`unknown notification type: ${type}`);
  return sequelize.query(
    `INSERT INTO notifications (id, user_id, company_id, type, title, message, link, module, resource_id, is_read, metadata, created_at)
     VALUES (:id, :userId, :companyId, :type, :title, :message, :link, :module, :resourceId, 0, :metadata, NOW())`,
    {
      transaction: t,
      replacements: {
        id: crypto.randomUUID(), userId, companyId: companyId || null, type, title, message: message || null, link: link || null,
        module: module || null, resourceId: resourceId === undefined || resourceId === null ? null : String(resourceId),
        metadata: JSON.stringify(metadata || {}),
      },
    }
  );
};

module.exports = { writeAudit, writeNotification, actionFor };
