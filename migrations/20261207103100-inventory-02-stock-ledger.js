'use strict';

/**
 * Inventory 2/3 — batches, stock balances and the movement ledger.
 *
 *  - `dar_inv_stock` holds one row per item + warehouse + batch + status. `CHECK (quantity >= 0)`
 *    makes a negative balance impossible even if application code were wrong.
 *  - `dar_inv_movements` is the ledger: signed quantity, balance after, who and why. It is append-only
 *    by convention here; the immutability trigger is a separate, later migration (INV-21).
 *  - Idempotency: `UNIQUE (company_id, created_by, client_txn_id)`. A retried offline movement
 *    cannot post twice, and one user's key can never collide with another's.
 *  - No money columns: costing and valuation wait for the finance decisions (INV-F1..F3).
 *
 * NOT RUN ANYWHERE. Needs 20261207103000 first.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };
    const q = (sql) => queryInterface.sequelize.query(sql);

    const tables = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || Object.values(t)[0]));
    for (const t of ['dar_inv_batches', 'dar_inv_stock', 'dar_inv_movements']) {
      if (tables.includes(t)) throw new Error(`${t} already exists; refusing to continue`);
    }

    await queryInterface.createTable('dar_inv_batches', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      item_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' },
      batch_number: { type: Sequelize.STRING(100), allowNull: false },
      expiry_date: { type: Sequelize.DATEONLY, allowNull: true },
      received_on: { type: Sequelize.DATEONLY, allowNull: true },
      is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      created_by: { type: Sequelize.UUID },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await queryInterface.addIndex('dar_inv_batches', ['item_id', 'batch_number'], { unique: true, name: 'uq_dar_inv_batches_item_number' });
    await queryInterface.addIndex('dar_inv_batches', ['company_id', 'expiry_date'], { name: 'ix_dar_inv_batches_expiry' });

    await queryInterface.createTable('dar_inv_stock', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      item_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' },
      warehouse_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'warehouses', key: 'id' }, onDelete: 'RESTRICT' },
      batch_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'dar_inv_batches', key: 'id' }, onDelete: 'RESTRICT' },
      status: { type: Sequelize.ENUM('available', 'quarantine'), allowNull: false, defaultValue: 'available' },
      quantity: { type: Sequelize.DECIMAL(18, 4), allowNull: false, defaultValue: 0 },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    // NULL batch ids are all "distinct" to a unique index, so key on a generated column that maps NULL to 0.
    await q('ALTER TABLE dar_inv_stock ADD COLUMN batch_key INT GENERATED ALWAYS AS (IFNULL(batch_id, 0)) STORED');
    await q('ALTER TABLE dar_inv_stock ADD UNIQUE KEY uq_dar_inv_stock_slot (item_id, warehouse_id, batch_key, status)');
    await q('ALTER TABLE dar_inv_stock ADD CONSTRAINT ck_dar_inv_stock_nonneg CHECK (quantity >= 0)');
    await queryInterface.addIndex('dar_inv_stock', ['company_id', 'warehouse_id'], { name: 'ix_dar_inv_stock_company_wh' });

    await queryInterface.createTable('dar_inv_movements', {
      id: { type: Sequelize.BIGINT, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      item_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'inventory_items', key: 'id' }, onDelete: 'RESTRICT' },
      warehouse_id: { type: Sequelize.UUID, allowNull: false, references: { model: 'warehouses', key: 'id' }, onDelete: 'RESTRICT' },
      batch_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'dar_inv_batches', key: 'id' }, onDelete: 'RESTRICT' },
      status: { type: Sequelize.ENUM('available', 'quarantine'), allowNull: false, defaultValue: 'available' },
      movement_type: {
        type: Sequelize.ENUM('receipt', 'issue', 'return', 'transfer_out', 'transfer_in', 'transfer_cancel', 'adjustment'),
        allowNull: false,
      },
      quantity_delta: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      balance_after: { type: Sequelize.DECIMAL(18, 4), allowNull: false },
      reason_code: { type: Sequelize.STRING(50) },
      fefo_deviation: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      fefo_reason: { type: Sequelize.TEXT },
      notes: { type: Sequelize.TEXT },
      reference_type: { type: Sequelize.STRING(50) },
      reference_id: { type: Sequelize.STRING(64) },
      transfer_id: { type: Sequelize.INTEGER },
      adjustment_id: { type: Sequelize.INTEGER },
      client_txn_id: { type: Sequelize.STRING(64), allowNull: true },
      occurred_at: { type: Sequelize.DATE, allowNull: false },
      created_by: { type: Sequelize.UUID, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await q('ALTER TABLE dar_inv_movements ADD CONSTRAINT ck_dar_inv_movements_nonzero CHECK (quantity_delta <> 0)');
    await queryInterface.addIndex('dar_inv_movements', ['company_id', 'created_by', 'client_txn_id'], { unique: true, name: 'uq_dar_inv_movements_idem' });
    await queryInterface.addIndex('dar_inv_movements', ['item_id', 'warehouse_id', 'id'], { name: 'ix_dar_inv_movements_slot' });
    await queryInterface.addIndex('dar_inv_movements', ['company_id', 'occurred_at'], { name: 'ix_dar_inv_movements_time' });
    await queryInterface.addIndex('dar_inv_movements', ['transfer_id'], { name: 'ix_dar_inv_movements_transfer' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('dar_inv_movements');
    await queryInterface.dropTable('dar_inv_stock');
    await queryInterface.dropTable('dar_inv_batches');
  },
};
