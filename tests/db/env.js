/**
 * Must be required BEFORE anything from src/. Points the application at a REHEARSAL database and refuses to run
 * against anything else, so these integration tests can never touch the live (`evvo_erp`) database.
 *
 *   DBTEST_DB=evvo_erp_rehearsal npx jest tests/db --runInBand --coverage=false
 *
 * Without DBTEST_DB every suite in tests/db is SKIPPED (not failed), so a normal `jest` run needs no database.
 * The rehearsal database must already have the four inventory/attendance migrations applied; the suites check and
 * say so. They create tagged fixtures and remove them again.
 *
 * STATUS: written but NOT YET EXECUTED. They run only after you approve the migration rehearsal.
 */
const crypto = require('crypto');

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env') });

const target = process.env.DBTEST_DB;
if (target) {
  if (!/^[A-Za-z0-9_]+_rehearsal$/.test(target)) {
    throw new Error(`DBTEST_DB must be a *_rehearsal database, got "${target}".`);
  }
  if (target === 'evvo_erp') throw new Error('Refusing: that is the live database.');
  process.env.DB_NAME = target;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  // Defaults under test: 100 m radius, 50 m accuracy. Make sure no stray override is in the environment.
  delete process.env.ATTENDANCE_MAX_ACCURACY_M;
  delete process.env.ATTENDANCE_RADIUS_M;
}

module.exports = { enabled: Boolean(target), db: target };
