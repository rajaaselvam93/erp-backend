'use strict';

/**
 * GPS Attendance 1/1 (core): reporting periods, daily attendance, work reports, missed-check-out requests.
 *
 * NOT in this migration (blocked on unresolved decisions): leave (`leave_requests.user_id`, leave
 * rules), the calendar and rest days (`dar_calendar_entries`), location retention and privacy.
 * Geofence centres are NOT stored here: they reuse `dar_plantations.gps_latitude / gps_longitude`, which are
 * empty today, so check-in is refused until real coordinates are approved and entered.
 *
 * NOT RUN ANYWHERE. Rehearse on `evvo_erp_rehearsal` first (needs explicit approval + a verified backup).
 * Undo with: npx sequelize-cli db:migrate:undo --name 20261207110500-attendance-01-core.js
 * (never `npm run migrate:undo`, which is undo:all).
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const tableOptions = { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' };
    const tables = (await queryInterface.showAllTables()).map((t) => (typeof t === 'string' ? t : t.tableName || Object.values(t)[0]));
    for (const t of ['dar_team_members', 'dar_attendance', 'dar_work_reports', 'dar_missed_checkout_requests']) {
      if (tables.includes(t)) throw new Error(`${t} already exists; refusing to continue`);
    }
    const userFk = (allowNull = false) => ({ type: Sequelize.UUID, allowNull, references: { model: 'users', key: 'id' }, onDelete: 'RESTRICT' });
    const stamp = () => ({
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    });

    // Who reports to whom, as periods. effective_to is INCLUSIVE; NULL means current. A reassignment made on
    // day D closes the old period on D and opens the new one on D+1 (it takes effect from the next work date).
    await queryInterface.createTable('dar_team_members', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      user_id: userFk(),
      reports_to_user_id: userFk(true),
      effective_from: { type: Sequelize.DATEONLY, allowNull: false },
      effective_to: { type: Sequelize.DATEONLY, allowNull: true },
      created_by: { type: Sequelize.UUID },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await queryInterface.addIndex('dar_team_members', ['user_id', 'effective_from'], { unique: true, name: 'uq_dar_team_user_from' });
    await queryInterface.addIndex('dar_team_members', ['user_id', 'effective_to'], { name: 'ix_dar_team_user_to' });
    await queryInterface.addIndex('dar_team_members', ['reports_to_user_id', 'effective_from', 'effective_to'], { name: 'ix_dar_team_boss' });

    await queryInterface.createTable('dar_attendance', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      uuid: { type: Sequelize.UUID, allowNull: false, unique: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      user_id: userFk(),
      work_date: { type: Sequelize.DATEONLY, allowNull: false },
      plantation_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: 'dar_plantations', key: 'id' }, onDelete: 'RESTRICT' },
      check_in_at: { type: Sequelize.DATE, allowNull: false },
      check_in_received_at: { type: Sequelize.DATE, allowNull: false },
      check_in_lat: { type: Sequelize.DECIMAL(10, 7) },
      check_in_lng: { type: Sequelize.DECIMAL(10, 7) },
      check_in_accuracy_m: { type: Sequelize.DECIMAL(8, 2) },
      check_in_mocked: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      check_in_distance_m: { type: Sequelize.INTEGER },
      geo_status: { type: Sequelize.ENUM('inside', 'outside', 'unverified', 'unavailable'), allowNull: false },
      outside_reason: { type: Sequelize.TEXT },
      check_in_client_id: { type: Sequelize.STRING(64), allowNull: false },
      // Immutable attribution: who was responsible ON THE WORK DATE. Never rewritten by a later reassignment.
      supervisor_id: userFk(true),
      manager_id: userFk(true),
      supervisor_notified_at: { type: Sequelize.DATE },
      check_out_at: { type: Sequelize.DATE },
      check_out_received_at: { type: Sequelize.DATE },
      check_out_lat: { type: Sequelize.DECIMAL(10, 7) },
      check_out_lng: { type: Sequelize.DECIMAL(10, 7) },
      check_out_accuracy_m: { type: Sequelize.DECIMAL(8, 2) },
      check_out_location_status: { type: Sequelize.ENUM('recorded', 'unavailable') },
      check_out_note: { type: Sequelize.TEXT },
      check_out_client_id: { type: Sequelize.STRING(64) },
      ...stamp(),
    }, tableOptions);
    await queryInterface.addIndex('dar_attendance', ['user_id', 'work_date'], { unique: true, name: 'uq_dar_att_user_date' });
    await queryInterface.addIndex('dar_attendance', ['user_id', 'check_in_client_id'], { unique: true, name: 'uq_dar_att_in_client' });
    await queryInterface.addIndex('dar_attendance', ['user_id', 'check_out_client_id'], { unique: true, name: 'uq_dar_att_out_client' });
    await queryInterface.addIndex('dar_attendance', ['company_id', 'work_date'], { name: 'ix_dar_att_company_date' });
    await queryInterface.addIndex('dar_attendance', ['supervisor_id', 'work_date'], { name: 'ix_dar_att_supervisor' });
    await queryInterface.addIndex('dar_attendance', ['manager_id', 'work_date'], { name: 'ix_dar_att_manager' });

    await queryInterface.createTable('dar_work_reports', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      user_id: userFk(),
      work_date: { type: Sequelize.DATEONLY, allowNull: false },
      work_completed: { type: Sequelize.TEXT, allowNull: false },
      remarks: { type: Sequelize.TEXT },
      client_id: { type: Sequelize.STRING(64), allowNull: false },
      submitted_at: { type: Sequelize.DATE, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await queryInterface.addIndex('dar_work_reports', ['user_id', 'work_date'], { unique: true, name: 'uq_dar_wr_user_date' });
    await queryInterface.addIndex('dar_work_reports', ['user_id', 'client_id'], { unique: true, name: 'uq_dar_wr_client' });

    await queryInterface.createTable('dar_missed_checkout_requests', {
      id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
      company_id: { type: Sequelize.UUID, allowNull: false },
      attendance_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: 'dar_attendance', key: 'id' }, onDelete: 'RESTRICT' },
      user_id: userFk(),
      explanation: { type: Sequelize.TEXT, allowNull: false },
      status: { type: Sequelize.ENUM('pending', 'approved', 'rejected'), allowNull: false, defaultValue: 'pending' },
      submitted_at: { type: Sequelize.DATE, allowNull: false },
      decided_by: { type: Sequelize.UUID },
      decided_at: { type: Sequelize.DATE },
      decision_remarks: { type: Sequelize.TEXT },
      client_id: { type: Sequelize.STRING(64) },
      created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
    }, tableOptions);
    await queryInterface.addIndex('dar_missed_checkout_requests', ['attendance_id', 'status'], { name: 'ix_dar_mco_att_status' });
    await queryInterface.addIndex('dar_missed_checkout_requests', ['status', 'submitted_at'], { name: 'ix_dar_mco_status' });
    await queryInterface.addIndex('dar_missed_checkout_requests', ['user_id', 'client_id'], { unique: true, name: 'uq_dar_mco_client' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('dar_missed_checkout_requests');
    await queryInterface.dropTable('dar_work_reports');
    await queryInterface.dropTable('dar_attendance');
    await queryInterface.dropTable('dar_team_members');
  },
};
