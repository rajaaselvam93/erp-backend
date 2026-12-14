'use strict';

/**
 * DAR governance tables (BRD 4.1.2 / 4.4 / Annex B §7, §11):
 *
 *  - dar_approvals          immutable ledger of every approve / reject decision
 *  - dar_lot_area_changes   lot-area change requests: requested → approved|rejected
 *
 * Both are append-only (no soft delete, no updated_at on the ledger) so the
 * audit trail cannot be rewritten.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };

    await queryInterface.createTable(
      'dar_approvals',
      {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
        company_id: { type: Sequelize.UUID },
        resource_type: { type: Sequelize.ENUM('activity', 'harvest'), allowNull: false },
        resource_id: { type: Sequelize.INTEGER, allowNull: false },
        approver_id: { type: Sequelize.UUID, allowNull: false },
        level: { type: Sequelize.INTEGER, allowNull: false },
        level_name: { type: Sequelize.STRING(30), allowNull: false },
        status: { type: Sequelize.ENUM('approved', 'rejected'), allowNull: false },
        remarks: { type: Sequelize.TEXT },
        actioned_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
        created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_approvals', ['resource_type', 'resource_id'], {
      name: 'ix_dar_approvals_resource',
    });

    await queryInterface.createTable(
      'dar_lot_area_changes',
      {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
        uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
        company_id: { type: Sequelize.UUID },
        lot_id: {
          type: Sequelize.INTEGER,
          allowNull: false,
          references: { model: 'dar_lots', key: 'id' },
          onDelete: 'RESTRICT',
          onUpdate: 'CASCADE',
        },
        old_area_hectares: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        new_area_hectares: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        change_reason: { type: Sequelize.TEXT, allowNull: false },
        status: {
          type: Sequelize.ENUM('pending', 'approved', 'rejected'),
          allowNull: false,
          defaultValue: 'pending',
        },
        // The lot version the request was raised against; an approval is only
        // valid while the lot is still on that version.
        version_before: { type: Sequelize.INTEGER, allowNull: false },
        version_after: { type: Sequelize.INTEGER },
        requested_by: { type: Sequelize.UUID, allowNull: false },
        decided_by: { type: Sequelize.UUID },
        decided_at: { type: Sequelize.DATE },
        decision_remarks: { type: Sequelize.TEXT },
        created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
        updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_lot_area_changes', ['lot_id', 'status'], {
      name: 'ix_dar_lot_area_changes_lot',
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('dar_lot_area_changes');
    await queryInterface.dropTable('dar_approvals');
  },
};
