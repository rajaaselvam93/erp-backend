/**
 * Every audit event the Inventory and Attendance code can write must map onto the REAL legacy enum of
 * audit_logs.action. A feature event name used as the action is rejected by MySQL ("Data truncated"),
 * which, because audit is written inside the transaction, would make every write fail.
 * Found by the first database run; this test keeps it from coming back without a database.
 */
const fs = require('fs');
const path = require('path');

jest.mock('../../src/models', () => ({ AuditLog: { create: jest.fn() }, sequelize: { query: jest.fn() } }));
const { actionFor } = require('../../src/dar/support');

const LEGACY_ENUM = ['create', 'read', 'update', 'delete', 'login', 'logout', 'export', 'import', 'approve', 'reject', 'custom'];

describe('audit action mapping', () => {
  test('every event used in the feature code maps to a value of the legacy enum', () => {
    const files = ['../../src/dar/inventory/service.js', '../../src/dar/inventory/controller.js', '../../src/dar/attendance/service.js'];
    const events = new Set();
    for (const f of files) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
      for (const m of src.matchAll(/(?:action|event): '([a-z_]+)'/g)) events.add(m[1]);
    }
    expect(events.size).toBeGreaterThan(8);
    for (const e of events) expect(LEGACY_ENUM).toContain(actionFor(e));
  });
  test('decisions keep their meaning', () => {
    expect(actionFor('attendance_missed_checkout_approved')).toBe('approve');
    expect(actionFor('attendance_missed_checkout_rejected')).toBe('reject');
    expect(actionFor('inventory_adjustment_rejected')).toBe('reject');
    expect(actionFor('attendance_check_in')).toBe('custom');
  });
  test('the feature code never writes the model directly with a feature event name', () => {
    for (const f of ['../../src/dar/inventory/service.js', '../../src/dar/inventory/controller.js', '../../src/dar/attendance/service.js']) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
      expect(src).not.toMatch(/AuditLog\.create|Notification\.create/);
    }
  });
});
