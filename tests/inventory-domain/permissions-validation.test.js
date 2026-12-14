const { PERMISSIONS_BY_ROLE, INVENTORY_APPROVER_PERMISSIONS, DAR_ROLES } = require('../../src/dar/constants');
const { check, schemas } = require('../../src/dar/inventory/validation');
const { InventoryError } = require('../../src/dar/inventory/errors');
const { approverLevelOf } = require('../../src/dar/inventory/service');
const { _internal } = require('../../src/dar/inventory/controller');

describe('inventory permissions', () => {
  test('there is no storekeeper role; only super_admin can post, transfer and adjust stock', () => {
    expect(DAR_ROLES.STOREKEEPER).toBeUndefined();
    expect(PERMISSIONS_BY_ROLE.storekeeper).toBeUndefined();
    const posters = Object.entries(PERMISSIONS_BY_ROLE).filter(([, p]) => p.includes('inventory:post')).map(([r]) => r);
    expect(posters).toEqual(['super_admin']);
  });
  test('NO role can approve adjustments until the approver decision (INV-F4)', () => {
    for (const [role, perms] of Object.entries(PERMISSIONS_BY_ROLE)) {
      for (const p of Object.values(INVENTORY_APPROVER_PERMISSIONS)) expect({ role, has: perms.includes(p) }).toEqual({ role, has: false });
    }
  });
  test('field workers and viewers get no inventory access', () => {
    for (const r of ['field_worker', 'viewer', 'supervisor']) expect(PERMISSIONS_BY_ROLE[r].some((p) => p.startsWith('inventory:'))).toBe(false);
  });
  test('approver level comes from the approval permissions, level 2 implies level 1', () => {
    expect(approverLevelOf([])).toBe(0);
    expect(approverLevelOf(['inventory:approve_l1'])).toBe(1);
    expect(approverLevelOf(['inventory:approve_l1', 'inventory:approve_l2'])).toBe(2);
    expect(approverLevelOf(['inventory:approve_l2'])).toBe(2);
  });
});

describe('inventory request validation', () => {
  const ok = { item_id: '0d6a1f0c-7b61-4f4e-9f0e-5a1f6f9c2b11', warehouse_id: '5d6a1f0c-7b61-4f4e-9f0e-5a1f6f9c2b22', type: 'receipt', quantity: '5.5' };
  test('a valid movement passes and keeps the quantity text exactly', () => {
    const { value, errors } = check(schemas.movement, ok);
    expect(errors).toEqual([]);
    expect(value.quantity).toBe('5.5');
  });
  test('a numeric quantity is passed through untouched, never converted', () => {
    expect(check(schemas.movement, { ...ok, quantity: 7 }).value.quantity).toBe(7);
  });
  test.each([
    [{ ...ok, type: 'sale' }, 'type'],
    [{ ...ok, item_id: 'abc' }, 'item_id'],
    [{ ...ok, quantity: undefined }, 'quantity'],
    [{ ...ok, client_txn_id: 'short' }, 'client_txn_id'],
    [{ ...ok, expiry_date: '07/12/2026' }, 'expiry_date'],
    [{ ...ok, status: 'lost' }, 'status'],
  ])('rejects %#', (body, field) => {
    expect(check(schemas.movement, body).errors.map((e) => e.field)).toContain(field);
  });
  test('unknown fields are stripped, so a client cannot inject a cost or a user id', () => {
    const { value } = check(schemas.movement, { ...ok, unit_cost: 99, created_by: 'someone-else', company_id: 'other' });
    expect(value).not.toHaveProperty('unit_cost');
    expect(value).not.toHaveProperty('created_by');
    expect(value).not.toHaveProperty('company_id');
  });
  test('decision needs approve or reject and a 6-digit code format', () => {
    expect(check(schemas.decision, { decision: 'approve', step_up_code: '123456' }).errors).toEqual([]);
    expect(check(schemas.decision, { decision: 'maybe' }).errors.length).toBeGreaterThan(0);
    expect(check(schemas.decision, { decision: 'approve', step_up_code: '12ab' }).errors.length).toBeGreaterThan(0);
  });
  test('a transfer needs at least one line and two warehouses; a discard needs a reason', () => {
    const wh = ok.warehouse_id;
    expect(check(schemas.transfer, { from_warehouse_id: wh, to_warehouse_id: wh, lines: [] }).errors.length).toBeGreaterThan(0);
    expect(check(schemas.discard, { client_txn_id: 'abcdefgh1234', kind: 'movement', reason: 'x' }).errors.length).toBeGreaterThan(0);
    expect(check(schemas.discard, { client_txn_id: 'abcdefgh1234', kind: 'movement', reason: 'wrong store' }).errors).toEqual([]);
  });
});

describe('wire format', () => {
  test('responses are snake_case, nested and in lists, and dates pass through', () => {
    const d = new Date();
    expect(_internal.toWire({ itemId: 1, lines: [{ batchId: 2, fefoDeviation: false }], at: d })).toEqual({ item_id: 1, lines: [{ batch_id: 2, fefo_deviation: false }], at: d });
  });
  test('business errors carry a machine code and an HTTP status', () => {
    const e = new InventoryError('insufficient_stock', 'Not enough stock', { status: 409 });
    expect(e).toMatchObject({ code: 'insufficient_stock', statusCode: 409, darError: true });
  });
});
