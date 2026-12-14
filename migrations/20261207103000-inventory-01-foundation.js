'use strict';

/**
 * Inventory 1/3 — foundation: categories, units, and ADDITIVE columns on the legacy
 * `inventory_items` and `warehouses`. No legacy column is changed or removed.
 *
 * NOT RUN ANYWHERE. Rehearse on `evvo_erp_rehearsal` first (needs explicit approval + a verified
 * backup), never on production without separate approval. Undo with
 *   npx sequelize-cli db:migrate:undo --name 20261207103000-inventory-01-foundation.js
 * and never `npm run migrate:undo` (that is undo:all).
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };
    const stamps = () => ({
      created_by: { type: Sequelize.UUID },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    });

    // Pre-checks: refuse to run over a half-applied state.
    const tables = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || Object.values(t)[0]));
    for (const t of ['dar_inv_categories', 'dar_inv_units']) {
      if (tables.includes(t)) throw new Error(`${t} already exists; refusing to continue`);
    }
    const itemCols = await queryInterface.describeTable('inventory_items');
    const whCols = await queryInterface.describeTable('warehouses');
    for (const c of ['category_id', 'tracks_batches', 'tracks_expiry']) if (itemCols[c]) throw new Error(`inventory_items.${c} already exists`);
    for (const c of ['plantation_id', 'is_central']) if (whCols[c]) throw new Error(`warehouses.${c} already exists`);

    await queryInterface.createTable('dar_inv_categories', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      code: { type: Sequelize.STRING(50), allowNull: false },
      name: { type: Sequelize.STRING(150), allowNull: false },
      is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      ...stamps(),
    }, tableOptions);
    await queryInterface.addIndex('dar_inv_categories', ['company_id', 'code'], { unique: true, name: 'uq_dar_inv_categories_company_code' });

    await queryInterface.createTable('dar_inv_units', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      code: { type: Sequelize.STRING(20), allowNull: false },
      name: { type: Sequelize.STRING(100), allowNull: false },
      is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      ...stamps(),
    }, tableOptions);
    await queryInterface.addIndex('dar_inv_units', ['company_id', 'code'], { unique: true, name: 'uq_dar_inv_units_company_code' });

    await queryInterface.addColumn('inventory_items', 'category_id', {
      type: Sequelize.INTEGER, allowNull: true, references: { model: 'dar_inv_categories', key: 'id' }, onDelete: 'SET NULL',
    });
    await queryInterface.addColumn('inventory_items', 'tracks_batches', { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false });
    await queryInterface.addColumn('inventory_items', 'tracks_expiry', { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false });
    await queryInterface.addColumn('warehouses', 'plantation_id', {
      type: Sequelize.INTEGER, allowNull: true, references: { model: 'dar_plantations', key: 'id' }, onDelete: 'SET NULL',
    });
    await queryInterface.addColumn('warehouses', 'is_central', { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false });
  },

  async down(queryInterface) {
    // Removes ONLY what `up` added, and tolerates a half-applied `up` (a failure part-way, since MySQL DDL cannot be
    // rolled back as one unit): each column is removed only if it is there, and dropTable is IF EXISTS.
    // The legacy columns and the data in them are never touched. Values typed into the three new item columns and
    // the two new warehouse columns, and the rows of the two new tables, are lost by design.
    const present = async (table) => Object.keys(await queryInterface.describeTable(table));
    const wh = await present('warehouses');
    for (const c of ['is_central', 'plantation_id']) if (wh.includes(c)) await queryInterface.removeColumn('warehouses', c);
    const items = await present('inventory_items');
    for (const c of ['tracks_expiry', 'tracks_batches', 'category_id']) if (items.includes(c)) await queryInterface.removeColumn('inventory_items', c);
    await queryInterface.dropTable('dar_inv_units');
    await queryInterface.dropTable('dar_inv_categories');
  },
};
