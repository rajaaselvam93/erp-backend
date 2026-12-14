/**
 * The signed-in user's own notifications (low stock, stock requests and their decisions, attendance).
 * Raw SQL on purpose: the legacy `Notification` model expects an `updated_at` column the table does not have
 * (see support.js). Always scoped to the caller; nobody can read or change another user's rows.
 */
const { ok, httpError } = require('./helpers');
const { sequelize } = require('../models');

const SELECT = (sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });

const list = async (req, res) => {
  const rows = await SELECT(
    'SELECT id, type, title, message, module, resource_id, is_read, created_at FROM notifications WHERE user_id = :u ORDER BY created_at DESC, id DESC LIMIT 50',
    { u: req.userId }
  );
  const [{ n }] = await SELECT('SELECT COUNT(*) n FROM notifications WHERE user_id = :u AND is_read = 0', { u: req.userId });
  return ok(res, {
    unread_count: Number(n),
    items: rows.map((r) => ({ id: r.id, type: r.type, title: r.title, message: r.message, module: r.module, resource_id: r.resource_id, is_read: Boolean(r.is_read), created_at: r.created_at })),
  }, 'OK');
};

const markRead = async (req, res) => {
  const [, meta] = await sequelize.query('UPDATE notifications SET is_read = 1 WHERE id = :id AND user_id = :u', { replacements: { id: req.params.id, u: req.userId } });
  if (!meta || meta.affectedRows === 0) throw httpError(404, 'Notification not found');
  return ok(res, { id: req.params.id }, 'Marked as read');
};

const markAllRead = async (req, res) => {
  await sequelize.query('UPDATE notifications SET is_read = 1 WHERE user_id = :u AND is_read = 0', { replacements: { u: req.userId } });
  return ok(res, null, 'All marked as read');
};

module.exports = { list, markRead, markAllRead };
