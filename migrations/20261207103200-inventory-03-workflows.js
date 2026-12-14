'use strict';

/**
 * Inventory 3/3 — adjustment requests and approvals, transfers, and alert rules.
 *
 *  - Adjustments are REQUESTS first; stock changes only when a level-2 approver decides (every
 *    adjustment needs level 2 until thresholds are approved, INV-A5). Requests expire after 7 days.
 *  - Transfers move stock out of the source at dispatch, hold it in transit, and add it to the
 *    destination as the receiver counts it. Short receipts become discrepancies, never silent loss.
 *  - Alert rules are DATA (reorder levels and lead days are pending INV-F13); alerts themselves are
 *    computed when read, so they are always exact.
 *
 * NOT RUN ANYWHERE. Needs 20261207103100 first.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };
    const q = (sql) => queryInterface.sequelize.query(sql);
    const tables = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || Object.values(t)[0]));
    for (const t of ['dar_inv_adjustments', 'dar_inv_adjustment_decisions', 'dar_inv_transfers', 'dar_inv_transfer_lines', 'dar_inv_alert_rules']) {
      if (tables.includes(t)) throw new Error(`${t} already exists; refusing to continue`);
    }
    const itemFk = { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' };
    const whFk = (allowNull = false) => ({ type: Sequelize.UUID, allowNull, references: { model: 'warehouses', key: 'id' }, onDelete: 'RESTRICT' });
    const batchFk = { type: Sequelize.INTEGER, allowNull: true, references: { model: 'dar_inv_batches', key: 'id' }, onDelete: 'RESTRICT' };

    await queryInterface.createTable('dar_inv_adjustments', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      item_id: itemFk,
      warehouse_id: whFk(),
      batch_id: batchFk,
      stock_status: { type: Sequelize.ENUM('available', 'quarantine'), allowNull: false, defaultValue: 'available' },
      direction: { type: Sequelize.ENUM('increase', 'decrease'), allowNull: false },
      quantity: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      reason_code: { type: Sequelize.STRING(50), allowNull: false },
      notes: { type: Sequelize.TEXT },
      required_level: { type: Sequelize.TINYINT, allowNull: false },
      status: { type: Sequelize.ENUM('pending', 'approved', 'rejected', 'expired', 'cancelled'), allowNull: false, defaultValue: 'pending' },
      requested_by: { type: Sequelize.UUID, allowNull: false },
      requested_at: { type: Sequelize.DATE, allowNull: false },
      expires_on: { type: Sequelize.DATEONLY, allowNull: false },
      decided_by: { type: Sequelize.UUID },
      decided_at: { type: Sequelize.DATE },
      decision_note: { type: Sequelize.TEXT },
      movement_id: { type: Sequelize.BIGINT },
      client_txn_id: { type: Sequelize.STRING(64) },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_adjustments ADD CONSTRAINT ck_dar_inv_adj_qty CHECK (quantity > 0)');
    await q('ALTER TABLE dar_inv_adjustments ADD CONSTRAINT ck_dar_inv_adj_level CHECK (required_level IN (1, 2))');
    await queryInterface.addIndex('dar_inv_adjustments', ['company_id', 'requested_by', 'client_txn_id'], { unique: true, name: 'uq_dar_inv_adj_idem' });
    await queryInterface.addIndex('dar_inv_adjustments', ['company_id', 'status', 'expires_on'], { name: 'ix_dar_inv_adj_queue' });

    await queryInterface.createTable('dar_inv_adjustment_decisions', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      adjustment_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dar_inv_adjustments', key: 'id' }, onDelete: 'RESTRICT' },
      approver_id: { type: Sequelize.UUID, allowNull: false },
      approver_level: { type: Sequelize.TINYINT, allowNull: false },
      decision: { type: Sequelize.ENUM('approve', 'reject'), allowNull: false },
      note: { type: Sequelize.TEXT },
      step_up_verified: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);

    await queryInterface.createTable('dar_inv_transfers', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      from_warehouse_id: whFk(),
      to_warehouse_id: whFk(),
      status: {
        type: Sequelize.ENUM('dispatched', 'partially_received', 'received', 'received_with_discrepancy', 'cancelled'),
        allowNull: false, defaultValue: 'dispatched',
      },
      dispatched_by: { type: Sequelize.UUID, allowNull: false },
      dispatched_at: { type: Sequelize.DATE, allowNull: false },
      closed_at: { type: Sequelize.DATE },
      notes: { type: Sequelize.TEXT },
      client_txn_id: { type: Sequelize.STRING(64) },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_transfers ADD CONSTRAINT ck_dar_inv_transfer_wh CHECK (from_warehouse_id <> to_warehouse_id)');
    await queryInterface.addIndex('dar_inv_transfers', ['company_id', 'dispatched_by', 'client_txn_id'], { unique: true, name: 'uq_dar_inv_transfer_idem' });
    await queryInterface.addIndex('dar_inv_transfers', ['company_id', 'status'], { name: 'ix_dar_inv_transfer_status' });

    await queryInterface.createTable('dar_inv_transfer_lines', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      transfer_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dar_inv_transfers', key: 'id' }, onDelete: 'RESTRICT' },
      item_id: itemFk,
      batch_id: batchFk,
      dispatched: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      received: { type: Sequelize.DECIMAL(18, 4), allowNull: false, defaultValue: 0 },
      discrepancy: { type: Sequelize.DECIMAL(18, 4), allowNull: false, defaultValue: 0 },
      closed: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_transfer_lines ADD CONSTRAINT ck_dar_inv_tl_qty CHECK (dispatched > 0 AND received >= 0 AND discrepancy >= 0 AND received + discrepancy <= dispatched)');

    await queryInterface.createTable('dar_inv_alert_rules', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      kind: { type: Sequelize.ENUM('low_stock', 'expiry_soon'), allowNull: false },
      item_id: { type: Sequelize.UUID, allowNull: true, references: { model: 'inventory_items', key: 'id' }, onDelete: 'CASCADE' },
      warehouse_id: whFk(true),
      threshold: { type: Sequelize.DECIMAL(18, 4) },
      lead_days: { type: Sequelize.INTEGER },
      is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      created_by: { type: Sequelize.UUID },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_alert_rules ADD CONSTRAINT ck_dar_inv_alert_value CHECK ((kind = \'low_stock\' AND threshold IS NOT NULL AND threshold >= 0) OR (kind = \'expiry_soon\' AND lead_days IS NOT NULL AND lead_days >= 0))');
  },

  async down(queryInterface) {
    await queryInterface.dropTable('dar_inv_alert_rules');
    await queryInterface.dropTable('dar_inv_transfer_lines');
    await queryInterface.dropTable('dar_inv_transfers');
    await queryInterface.dropTable('dar_inv_adjustment_decisions');
    await queryInterface.dropTable('dar_inv_adjustments');
  },
};
