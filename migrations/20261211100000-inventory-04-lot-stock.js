'use strict';

/**
 * Inventory 4/4 — stock held at a LOT, and requests for more.
 *
 *  - `dar_inv_lot_stock`     one row per lot + item. `CHECK (quantity >= 0)`: a lot can never go negative.
 *  - `dar_inv_lot_movements` ledger for lot stock: receipt, allocation (from a warehouse, on an approved request),
 *                            usage (a field worker's "stock used") and return (defective / expired only).
 *                            Idempotent per user: UNIQUE (company_id, created_by, client_txn_id).
 *  - `dar_inv_stock_requests` a supervisor asks for stock for a lot; a manager approves all of it, part of it
 *                            (with a note) or none. Approval takes the stock out of a warehouse and puts it on the lot
 *                            in ONE transaction.
 *
 * Only new tables: no existing table, column or index is touched. NOT RUN ANYWHERE except the rehearsal database
 * when explicitly approved. Needs 20261207103000..103200 first.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };
    const q = (sql) => queryInterface.sequelize.query(sql);

    const tables = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || Object.values(t)[0]));
    for (const t of ['dar_inv_lot_stock', 'dar_inv_lot_movements', 'dar_inv_stock_requests']) {
      if (tables.includes(t)) throw new Error(`${t} already exists; refusing to continue`);
    }

    await queryInterface.createTable('dar_inv_lot_stock', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      lot_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dar_lots', key: 'id' }, onDelete: 'RESTRICT' },
      item_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' },
      quantity: { type: Sequelize.DECIMAL(18, 4), allowNull: false, defaultValue: 0 },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await queryInterface.addIndex('dar_inv_lot_stock', ['lot_id', 'item_id'], { unique: true, name: 'uq_dar_inv_lot_stock_slot' });
    await q('ALTER TABLE dar_inv_lot_stock ADD CONSTRAINT ck_dar_inv_lot_stock_nonneg CHECK (quantity >= 0)');

    await queryInterface.createTable('dar_inv_stock_requests', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      lot_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dar_lots', key: 'id' }, onDelete: 'RESTRICT' },
      item_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' },
      requested_quantity: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      approved_quantity: { type: Sequelize.DECIMAL(18, 4), allowNull: true },
      status: { type: Sequelize.ENUM('pending', 'approved', 'partial', 'rejected'), allowNull: false, defaultValue: 'pending' },
      request_note: { type: Sequelize.TEXT },
      decision_note: { type: Sequelize.TEXT },
      source_warehouse_id: { type: Sequelize.UUID, allowNull: true, references: { model: 'warehouses', key: 'id' }, onDelete: 'RESTRICT' },
      requested_by: { type: Sequelize.UUID, allowNull: false },
      decided_by: { type: Sequelize.UUID, allowNull: true },
      decided_at: { type: Sequelize.DATE, allowNull: true },
      client_txn_id: { type: Sequelize.STRING(64), allowNull: true },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_stock_requests ADD CONSTRAINT ck_dar_inv_stock_requests_qty CHECK (requested_quantity > 0)');
    await queryInterface.addIndex('dar_inv_stock_requests', ['company_id', 'requested_by', 'client_txn_id'], { unique: true, name: 'uq_dar_inv_stock_requests_idem' });
    await queryInterface.addIndex('dar_inv_stock_requests', ['company_id', 'status', 'id'], { name: 'ix_dar_inv_stock_requests_status' });

    await queryInterface.createTable('dar_inv_lot_movements', {
      id: { type: Sequelize.BIGINT, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      lot_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dar_lots', key: 'id' }, onDelete: 'RESTRICT' },
      item_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' },
      movement_type: { type: Sequelize.ENUM('receipt', 'allocation', 'usage', 'return'), allowNull: false },
      quantity_delta: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      balance_after: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      reason_code: { type: Sequelize.STRING(50) },
      notes: { type: Sequelize.TEXT },
      request_id: { type: Sequelize.INTEGER, allowNull: true },
      reference_type: { type: Sequelize.STRING(50) },
      reference_id: { type: Sequelize.STRING(64) },
      client_txn_id: { type: Sequelize.STRING(64), allowNull: true },
      occurred_at: { type: Sequelize.DATE, allowNull: false },
      created_by: { type: Sequelize.UUID, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_lot_movements ADD CONSTRAINT ck_dar_inv_lot_movements_nonzero CHECK (quantity_delta <> 0)');
    await queryInterface.addIndex('dar_inv_lot_movements', ['company_id', 'created_by', 'client_txn_id'], { unique: true, name: 'uq_dar_inv_lot_movements_idem' });
    await queryInterface.addIndex('dar_inv_lot_movements', ['lot_id', 'item_id', 'id'], { name: 'ix_dar_inv_lot_movements_slot' });
    await queryInterface.addIndex('dar_inv_lot_movements', ['request_id'], { name: 'ix_dar_inv_lot_movements_request' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('dar_inv_lot_movements');
    await queryInterface.dropTable('dar_inv_stock_requests');
    await queryInterface.dropTable('dar_inv_lot_stock');
  },
};
