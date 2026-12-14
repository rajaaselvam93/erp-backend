'use strict';

/**
 * Refresh-token rotation V2 (Stage 1 authentication fix). Additive, one statement.
 *
 * Adds to `refresh_tokens`:
 *   revoked_at       when the token was revoked or rotated
 *   replaced_by_id   the row that replaced it (rotation chain, walked forward on reuse detection)
 *   rotated_at_sec   database clock (epoch seconds) at rotation: becomes the `iat` of the derived successor
 *   rotation_kid     id of the derivation key that produced the successor
 *   token_hash       SHA2(token, 256), a STORED GENERATED column, with a UNIQUE index
 *
 * Why a generated column: every row, old or new, written by any code path (DAR login, legacy ERP
 * login and refresh, rotation) gets its hash automatically, so no backfill and no code that must
 * remember to write it. The unique index gives the rotation transaction a single-record lock.
 *
 * Verified in Gate 0 (docs/FOSS_DAR_Gate0_Results.md): MySQL accepts it, ALGORITHM=COPY only
 * (the table is rebuilt and writes are blocked while it runs: about 150 s per million rows), a
 * duplicate token makes it fail atomically, and the reverse restores the table exactly.
 *
 * Safety:
 *  - Aborts BEFORE changing anything if duplicate token strings exist (the unique index would
 *    reject them) or if any of the new columns already exists.
 *  - The existing clear-text `token` column is untouched, so the previous handler keeps working.
 *  - `down` removes only what `up` added.
 */
const COLUMNS = ['revoked_at', 'replaced_by_id', 'rotated_at_sec', 'rotation_kid', 'token_hash'];

module.exports = {
  async up(queryInterface) {
    const sequelize = queryInterface.sequelize;

    const [existing] = await sequelize.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'refresh_tokens' AND COLUMN_NAME IN (${COLUMNS.map((c) => `'${c}'`).join(',')})`
    );
    if (existing.length) {
      throw new Error(`refresh_tokens already has: ${existing.map((r) => r.c).join(', ')}. Resolve this by hand; nothing was changed.`);
    }

    const [dups] = await sequelize.query(
      'SELECT COUNT(*) AS n FROM (SELECT SHA2(token, 256) AS h FROM refresh_tokens GROUP BY h HAVING COUNT(*) > 1) d'
    );
    if (Number(dups[0].n) > 0) {
      throw new Error(
        `${dups[0].n} refresh-token string(s) occur more than once in refresh_tokens (the legacy login path could mint identical tokens). ` +
          'The unique index would fail. Review them with: SELECT id, user_id, is_revoked, created_at FROM refresh_tokens WHERE SHA2(token,256) IN ' +
          '(SELECT SHA2(token,256) FROM refresh_tokens GROUP BY SHA2(token,256) HAVING COUNT(*) > 1); then revoke or remove the extra rows (a data change that needs approval). Nothing was changed.'
      );
    }

    await sequelize.query(`
      ALTER TABLE refresh_tokens
        ADD COLUMN revoked_at DATETIME NULL,
        ADD COLUMN replaced_by_id CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
        ADD COLUMN rotated_at_sec BIGINT NULL,
        ADD COLUMN rotation_kid VARCHAR(16) NULL,
        ADD COLUMN token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin
          GENERATED ALWAYS AS (SHA2(token, 256)) STORED,
        ADD UNIQUE KEY ux_refresh_token_hash (token_hash),
        ADD KEY ix_refresh_replaced_by (replaced_by_id)
    `);
  },

  async down(queryInterface) {
    // Only the replay and chain metadata is lost; the tokens themselves are untouched.
    await queryInterface.sequelize.query(`
      ALTER TABLE refresh_tokens
        DROP INDEX ix_refresh_replaced_by,
        DROP INDEX ux_refresh_token_hash,
        DROP COLUMN token_hash,
        DROP COLUMN rotation_kid,
        DROP COLUMN rotated_at_sec,
        DROP COLUMN replaced_by_id,
        DROP COLUMN revoked_at
    `);
  },
};
