'use strict';

/**
 * Multi-factor authentication (TOTP) state for the DAR API (BRD §7, CISO).
 *
 * One row per user who has started or completed enrolment. It is kept apart from
 * the generic `users` table so the secret (stored ENCRYPTED, never in clear),
 * the replay counter, the lockout state and the recovery-code hashes live in one
 * place that only the MFA service touches.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable(
      'dar_user_mfa',
      {
        id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
        user_id: {
          type: Sequelize.UUID,
          allowNull: false,
          unique: true,
          references: { model: 'users', key: 'id' },
          onDelete: 'CASCADE',
          onUpdate: 'CASCADE',
        },
        // AES-256-GCM envelope of the TOTP secret ("v1.<iv>.<tag>.<ciphertext>").
        secret_encrypted: { type: Sequelize.TEXT, allowNull: false },
        // NULL while enrolment is pending (secret issued, first code not yet
        // proven). MFA is only in force once this is set.
        confirmed_at: { type: Sequelize.DATE },
        // The last TOTP time-step accepted; a code for that step or earlier is
        // rejected, so an intercepted code cannot be replayed.
        last_used_step: { type: Sequelize.BIGINT },
        failed_attempts: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 },
        locked_until: { type: Sequelize.DATE },
        // JSON array of HMAC-SHA256 hashes of the unused recovery codes.
        recovery_codes: { type: Sequelize.JSON },
        created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
        updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW },
      },
      { charset: 'utf8mb4', collate: 'utf8mb4_unicode_ci' }
    );
  },

  async down(queryInterface) {
    await queryInterface.dropTable('dar_user_mfa');
  },
};
