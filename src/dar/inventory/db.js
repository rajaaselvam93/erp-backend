/**
 * Transaction helper for inventory writes: one transaction, a bounded lock wait, one retry on a
 * deadlock (two people posting to the same item at once is normal, and InnoDB resolves it by
 * killing one of them). Raw SQL on purpose: stock arithmetic must happen in the database row
 * that is locked, not in a model instance that may be stale.
 */
const { sequelize } = require('../../models');

const LOCK_WAIT_SECONDS = 5;

const run = (fn) =>
  sequelize.transaction(async (t) => {
    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t, type: sequelize.QueryTypes.SELECT });
    const x = (sql, replacements) => sequelize.query(sql, { replacements, transaction: t });
    await x('SET SESSION innodb_lock_wait_timeout = :s', { s: LOCK_WAIT_SECONDS });
    try {
      return await fn({ q, x, t });
    } finally {
      await x('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {});
    }
  });

const isDeadlock = (e) => e && (e.original?.code === 'ER_LOCK_DEADLOCK' || e.parent?.code === 'ER_LOCK_DEADLOCK');
const isLockTimeout = (e) => e && (e.original?.code === 'ER_LOCK_WAIT_TIMEOUT' || e.parent?.code === 'ER_LOCK_WAIT_TIMEOUT');
const isDuplicate = (e) => e && (e.original?.code === 'ER_DUP_ENTRY' || e.parent?.code === 'ER_DUP_ENTRY');

const inTransaction = async (fn) => {
  try {
    return await run(fn);
  } catch (e) {
    if (isDeadlock(e)) return run(fn);
    throw e;
  }
};

module.exports = { inTransaction, isDeadlock, isLockTimeout, isDuplicate, sequelize };
