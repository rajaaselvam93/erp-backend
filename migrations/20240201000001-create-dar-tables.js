'use strict';

/**
 * DAR (Daily Accomplishment Report) domain tables.
 *
 * Plantation → District → Block → Lot hierarchy, worker / equipment registries,
 * and the activity + harvest transaction tables. All tables are prefixed `dar_`
 * so they never collide with the generic ERP tables.
 *
 * Primary keys are INTEGER auto-increment (the mobile contract uses numeric
 * ids); every row also carries a `uuid` for stable external references.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };

    const base = () => ({
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID },
    });
    const stamps = () => ({
      created_by: { type: Sequelize.UUID },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      deleted_at: { type: Sequelize.DATE },
    });
    const fk = (table, onDelete = 'RESTRICT') => ({
      type: Sequelize.INTEGER,
      references: { model: table, key: 'id' },
      onDelete,
      onUpdate: 'CASCADE',
    });
    const approvalStatus = () =>
      Sequelize.ENUM('draft', 'submitted', 'supervisor_approved', 'manager_approved', 'rejected');

    // ─── Hierarchy ────────────────────────────────────────────────────────────

    await queryInterface.createTable(
      'dar_plantations',
      {
        ...base(),
        plantation_code: { type: Sequelize.STRING(50), allowNull: false },
        plantation_name: { type: Sequelize.STRING(255), allowNull: false },
        region: { type: Sequelize.STRING(100) },
        province: { type: Sequelize.STRING(100) },
        municipality: { type: Sequelize.STRING(100) },
        total_area_ha: { type: Sequelize.DECIMAL(12, 2) },
        gps_latitude: { type: Sequelize.DECIMAL(10, 7) },
        gps_longitude: { type: Sequelize.DECIMAL(10, 7) },
        is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_plantations', ['company_id', 'plantation_code'], {
      unique: true,
      name: 'uq_dar_plantations_code',
    });

    await queryInterface.createTable(
      'dar_districts',
      {
        ...base(),
        district_code: { type: Sequelize.STRING(50), allowNull: false },
        district_name: { type: Sequelize.STRING(255), allowNull: false },
        plantation_id: { ...fk('dar_plantations'), allowNull: false },
        total_area_ha: { type: Sequelize.DECIMAL(12, 2) },
        is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_districts', ['company_id', 'district_code'], {
      unique: true,
      name: 'uq_dar_districts_code',
    });
    await queryInterface.addIndex('dar_districts', ['plantation_id'], { name: 'ix_dar_districts_plantation' });

    await queryInterface.createTable(
      'dar_blocks',
      {
        ...base(),
        block_code: { type: Sequelize.STRING(50), allowNull: false },
        block_name: { type: Sequelize.STRING(255), allowNull: false },
        district_id: { ...fk('dar_districts'), allowNull: false },
        total_area_ha: { type: Sequelize.DECIMAL(12, 2) },
        is_active: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_blocks', ['company_id', 'block_code'], {
      unique: true,
      name: 'uq_dar_blocks_code',
    });
    await queryInterface.addIndex('dar_blocks', ['district_id'], { name: 'ix_dar_blocks_district' });

    await queryInterface.createTable(
      'dar_lots',
      {
        ...base(),
        lot_code: { type: Sequelize.STRING(50), allowNull: false },
        lot_name: { type: Sequelize.STRING(255), allowNull: false },
        block_id: { ...fk('dar_blocks'), allowNull: false },
        // Lot area is the baseline for every productivity metric (BRD 4.1).
        total_area_hectares: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        crop_variety: { type: Sequelize.STRING(100) },
        planting_date: { type: Sequelize.DATEONLY },
        expected_harvest_date: { type: Sequelize.DATEONLY },
        status: { type: Sequelize.ENUM('active', 'inactive'), allowNull: false, defaultValue: 'active' },
        gps_latitude: { type: Sequelize.DECIMAL(10, 7) },
        gps_longitude: { type: Sequelize.DECIMAL(10, 7) },
        version: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 1 },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_lots', ['company_id', 'lot_code'], {
      unique: true,
      name: 'uq_dar_lots_code',
    });
    await queryInterface.addIndex('dar_lots', ['block_id'], { name: 'ix_dar_lots_block' });

    // ─── Registries ───────────────────────────────────────────────────────────

    await queryInterface.createTable(
      'dar_workers',
      {
        ...base(),
        worker_code: { type: Sequelize.STRING(50), allowNull: false },
        full_name: { type: Sequelize.STRING(255), allowNull: false },
        role: {
          type: Sequelize.ENUM('field_worker', 'supervisor', 'manager'),
          allowNull: false,
          defaultValue: 'field_worker',
        },
        assigned_block_id: fk('dar_blocks', 'SET NULL'),
        user_id: { type: Sequelize.UUID },
        phone_number: { type: Sequelize.STRING(30) },
        employment_date: { type: Sequelize.DATEONLY },
        status: { type: Sequelize.ENUM('active', 'inactive'), allowNull: false, defaultValue: 'active' },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_workers', ['company_id', 'worker_code'], {
      unique: true,
      name: 'uq_dar_workers_code',
    });

    await queryInterface.createTable(
      'dar_equipment',
      {
        ...base(),
        equipment_code: { type: Sequelize.STRING(50), allowNull: false },
        name: { type: Sequelize.STRING(255), allowNull: false },
        type: { type: Sequelize.STRING(100), allowNull: false },
        brand: { type: Sequelize.STRING(100) },
        model: { type: Sequelize.STRING(100) },
        serial_number: { type: Sequelize.STRING(100) },
        assigned_block_id: fk('dar_blocks', 'SET NULL'),
        status: {
          type: Sequelize.ENUM('available', 'in_use', 'maintenance', 'retired'),
          allowNull: false,
          defaultValue: 'available',
        },
        purchase_date: { type: Sequelize.DATEONLY },
        last_service_date: { type: Sequelize.DATEONLY },
        notes: { type: Sequelize.TEXT },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_equipment', ['company_id', 'equipment_code'], {
      unique: true,
      name: 'uq_dar_equipment_code',
    });

    // ─── Transactions ─────────────────────────────────────────────────────────

    await queryInterface.createTable(
      'dar_activities',
      {
        ...base(),
        activity_code: { type: Sequelize.STRING(30), unique: true },
        lot_id: { ...fk('dar_lots'), allowNull: false },
        activity_type: { type: Sequelize.STRING(50), allowNull: false },
        activity_category: { type: Sequelize.STRING(30), allowNull: false },
        date_time: { type: Sequelize.DATE, allowNull: false },
        area_covered: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        quantity: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
        labor_count: { type: Sequelize.INTEGER, allowNull: false },
        duration_hours: { type: Sequelize.DECIMAL(5, 2), allowNull: false },
        gps_latitude: { type: Sequelize.DECIMAL(10, 7), allowNull: false },
        gps_longitude: { type: Sequelize.DECIMAL(10, 7), allowNull: false },
        photo_path: { type: Sequelize.STRING(500), allowNull: false },
        remarks: { type: Sequelize.TEXT },
        equipment_used: { type: Sequelize.STRING(255) },
        approval_status: { type: approvalStatus(), allowNull: false, defaultValue: 'draft' },
        rejection_reason: { type: Sequelize.TEXT },
        submitted_at: { type: Sequelize.DATE },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_activities', ['lot_id', 'activity_type', 'date_time'], {
      name: 'ix_dar_activities_dup',
    });
    await queryInterface.addIndex('dar_activities', ['approval_status'], { name: 'ix_dar_activities_status' });
    await queryInterface.addIndex('dar_activities', ['created_by'], { name: 'ix_dar_activities_creator' });
    await queryInterface.addIndex('dar_activities', ['company_id', 'date_time'], { name: 'ix_dar_activities_company' });

    await queryInterface.createTable(
      'dar_harvests',
      {
        ...base(),
        harvest_code: { type: Sequelize.STRING(30), unique: true },
        lot_id: { ...fk('dar_lots'), allowNull: false },
        harvest_date: { type: Sequelize.DATEONLY, allowNull: false },
        number_of_bunches: { type: Sequelize.INTEGER, allowNull: false },
        total_weight: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        // System-calculated (BRD: no manual override of computed metrics).
        avg_weight: { type: Sequelize.DECIMAL(10, 2), allowNull: false },
        rejection_rate: { type: Sequelize.DECIMAL(5, 2), allowNull: false, defaultValue: 0 },
        rejected_weight: { type: Sequelize.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
        harvest_team_size: { type: Sequelize.INTEGER },
        supervisor_id: { type: Sequelize.UUID },
        photo_path: { type: Sequelize.STRING(500) },
        remarks: { type: Sequelize.TEXT },
        approval_status: { type: approvalStatus(), allowNull: false, defaultValue: 'submitted' },
        rejection_reason: { type: Sequelize.TEXT },
        ...stamps(),
      },
      tableOptions
    );
    await queryInterface.addIndex('dar_harvests', ['lot_id', 'harvest_date'], { name: 'ix_dar_harvests_lot_date' });
    await queryInterface.addIndex('dar_harvests', ['approval_status'], { name: 'ix_dar_harvests_status' });
    await queryInterface.addIndex('dar_harvests', ['company_id', 'harvest_date'], { name: 'ix_dar_harvests_company' });
  },

  async down(queryInterface) {
    for (const table of [
      'dar_harvests',
      'dar_activities',
      'dar_equipment',
      'dar_workers',
      'dar_lots',
      'dar_blocks',
      'dar_districts',
      'dar_plantations',
    ]) {
      await queryInterface.dropTable(table);
    }
  },
};
