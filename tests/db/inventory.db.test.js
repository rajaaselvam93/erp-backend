/**
 * Inventory database integration tests: the real service against a rehearsal database with the migrations applied.
 * STATUS: written, NOT YET EXECUTED. Skipped unless DBTEST_DB=<name>_rehearsal is set (see env.js).
 */
const env = require('./env');

jest.mock('../../src/dar/inventory/stepUp', () => ({ verifyStepUp: jest.fn(async () => true) }));

const h = require('./helpers');
const maybe = env.enabled ? describe : describe.skip;

jest.setTimeout(120000);

maybe('inventory (database)', () => {
  let svc;
  let stepUp;
  let alice; // ledger user
  let bob; // another ledger user
  let approver;
  let whA;
  let whB;
  const ctxFor = (u, extra) => h.callerCtx(u, extra);
  const approverCtx = () => h.callerCtx(approver, { permissions: ['inventory:approve_l2'] });
  const code = async (p) => { try { await p; } catch (e) { return e.code || `OTHER:${e.message}`; } return null; };
  const today = () => require('../../src/dar/time').today();

  beforeAll(async () => {
    await h.assertMigrated();
    await h.baseContext();
    svc = require('../../src/dar/inventory/service');
    stepUp = require('../../src/dar/inventory/stepUp');
    alice = await h.makeUser('alice');
    bob = await h.makeUser('bob');
    approver = await h.makeUser('approver');
    whA = await h.makeWarehouse('A');
    whB = await h.makeWarehouse('B');
  });
  afterAll(async () => {
    await h.cleanup();
    await h.close();
  });

  const receive = (item, qty, extra = {}, who = alice) =>
    svc.postMovement(ctxFor(who), { itemId: item.id, warehouseId: whA, type: 'receipt', quantity: qty, ...extra });
  const issue = (item, qty, extra = {}, who = alice) =>
    svc.postMovement(ctxFor(who), { itemId: item.id, warehouseId: whA, type: 'issue', quantity: qty, ...extra });
  const onHand = async (item, wh = whA) => (await h.q("SELECT COALESCE(SUM(quantity),0) n FROM dar_inv_stock WHERE item_id=? AND warehouse_id=? AND status='available'", [item.id, wh]))[0].n;

  describe('constraints the migration promises', () => {
    test('a negative balance is impossible even if application code were wrong', async () => {
      const item = await h.makeItem('constraint-neg');
      await expect(h.q("INSERT INTO dar_inv_stock (company_id, item_id, warehouse_id, status, quantity, updated_at) VALUES (?,?,?,'available',-1,NOW())", [h.ctx.companyId, item.id, whA])).rejects.toThrow(/ck_dar_inv_stock_nonneg|Check constraint/i);
    });
    test('two stock rows for the same item, warehouse and status with NO batch are refused (NULL-safe key)', async () => {
      const item = await h.makeItem('constraint-dup');
      const ins = () => h.q("INSERT INTO dar_inv_stock (company_id, item_id, warehouse_id, status, quantity, updated_at) VALUES (?,?,?,'available',1,NOW())", [h.ctx.companyId, item.id, whA]);
      await ins();
      await expect(ins()).rejects.toThrow(/Duplicate entry/i);
    });
    test('a ledger row with zero quantity is refused', async () => {
      const item = await h.makeItem('constraint-zero');
      await expect(h.q("INSERT INTO dar_inv_movements (uuid, company_id, item_id, warehouse_id, status, movement_type, quantity_delta, balance_after, occurred_at, created_by, created_at) VALUES (?,?,?,?,'available','receipt',0,0,NOW(),?,NOW())", [h.uuid(), h.ctx.companyId, item.id, whA, alice.id])).rejects.toThrow(/ck_dar_inv_movements_nonzero|Check constraint/i);
    });
    test('a parent with stock cannot be deleted (RESTRICT)', async () => {
      const item = await h.makeItem('constraint-fk');
      await receive(item, '1');
      await expect(h.q('DELETE FROM warehouses WHERE id = ?', [whA])).rejects.toThrow(/foreign key/i);
      await expect(h.q('DELETE FROM inventory_items WHERE id = ?', [item.id])).rejects.toThrow(/foreign key/i);
    });
  });

  describe('ledger and balance', () => {
    test('every receipt and issue keeps balance equal to the ledger, to the last decimal', async () => {
      const item = await h.makeItem('ledger');
      await receive(item, '10.1234');
      await issue(item, '0.0001');
      await receive(item, '5');
      await issue(item, '3.3333');
      const r = await h.ledgerVsBalance(item.id, whA);
      expect(r.balance).toBe(r.ledger);
      expect(r.balance).toBe('11.7900');
    });
    test('the ledger row records the balance after the movement and who made it', async () => {
      const item = await h.makeItem('ledger-row');
      const out = await receive(item, '4');
      expect(out.movement.balanceAfter).toBe('4.0000');
      expect(out.movement.createdBy).toBe(alice.id);
      const second = await issue(item, '1.5');
      expect(second.movement.quantityDelta).toBe('-1.5000');
      expect(second.movement.balanceAfter).toBe('2.5000');
    });
    test('cannot issue more than is on hand: refused, stock unchanged, no ledger row, no audit row', async () => {
      const item = await h.makeItem('negative');
      await receive(item, '2');
      const before = (await h.q('SELECT COUNT(*) n FROM dar_inv_movements WHERE item_id = ?', [item.id]))[0].n;
      const audits = async () => (await h.q("SELECT COUNT(*) n FROM audit_logs WHERE user_id = ? AND module = 'inventory'", [alice.id]))[0].n;
      const a0 = await audits();
      expect(await code(issue(item, '2.0001'))).toBe('insufficient_stock');
      expect(await onHand(item)).toBe('2.0000');
      expect((await h.q('SELECT COUNT(*) n FROM dar_inv_movements WHERE item_id = ?', [item.id]))[0].n).toBe(before);
      expect(await audits()).toBe(a0);
    });
    test('every successful write leaves an audit row inside the same transaction', async () => {
      const item = await h.makeItem('audit');
      const a0 = (await h.q("SELECT COUNT(*) n FROM audit_logs WHERE user_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.event')) = 'inventory_receipt'", [alice.id]))[0].n;
      await receive(item, '1');
      const a1 = (await h.q("SELECT COUNT(*) n FROM audit_logs WHERE user_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.event')) = 'inventory_receipt'", [alice.id]))[0].n;
      expect(a1).toBe(a0 + 1);
    });
  });

  describe('idempotency', () => {
    test('the same client_txn_id twice posts stock once and answers with the stored movement', async () => {
      const item = await h.makeItem('idem');
      const key = `idem-${h.uuid()}`;
      const first = await receive(item, '5', { clientTxnId: key });
      const again = await receive(item, '5', { clientTxnId: key });
      expect(first.replayed).toBe(false);
      expect(again.replayed).toBe(true);
      expect(again.movement.id).toBe(first.movement.id);
      expect(await onHand(item)).toBe('5.0000');
    });
    test('a replay is answered even if the stock rule would now refuse it', async () => {
      const item = await h.makeItem('idem-rule');
      const key = `idem-${h.uuid()}`;
      await receive(item, '3');
      await issue(item, '3', { clientTxnId: key });
      const again = await issue(item, '3', { clientTxnId: key }); // stock is 0 now: a fresh issue would be refused
      expect(again.replayed).toBe(true);
    });
    test('RACE: ten simultaneous retries of one client_txn_id create exactly one movement and no errors', async () => {
      const item = await h.makeItem('idem-race');
      const key = `race-${h.uuid()}`;
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => receive(item, '2', { clientTxnId: key })));
      expect(results.filter((r) => r.status === 'rejected').map((r) => r.reason.message)).toEqual([]);
      expect((await h.q('SELECT COUNT(*) n FROM dar_inv_movements WHERE item_id = ? AND client_txn_id = ?', [item.id, key]))[0].n).toBe(1);
      expect(await onHand(item)).toBe('2.0000');
      const r = await h.ledgerVsBalance(item.id, whA);
      expect(r.balance).toBe(r.ledger);
    });
    test('one user\'s key never collides with another user\'s', async () => {
      const item = await h.makeItem('idem-users');
      const key = `shared-${h.uuid()}`;
      const a = await receive(item, '1', { clientTxnId: key }, alice);
      const b = await receive(item, '1', { clientTxnId: key }, bob);
      expect(b.replayed).toBe(false);
      expect(b.movement.id).not.toBe(a.movement.id);
      expect(await onHand(item)).toBe('2.0000');
    });
  });

  describe('concurrency', () => {
    test('25 simultaneous issues against 10 units: exactly 10 succeed, the rest are refused, stock ends at 0 and equals the ledger', async () => {
      const item = await h.makeItem('race-issue');
      await receive(item, '10');
      const out = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => issue(item, '1', { clientTxnId: `ri-${i}-${h.uuid()}` })));
      const ok = out.filter((r) => r.status === 'fulfilled').length;
      const refused = out.filter((r) => r.status === 'rejected' && r.reason.code === 'insufficient_stock').length;
      const other = out.filter((r) => r.status === 'rejected' && r.reason.code !== 'insufficient_stock').map((r) => r.reason.message);
      expect(other).toEqual([]);
      expect(ok).toBe(10);
      expect(refused).toBe(15);
      expect(await onHand(item)).toBe('0.0000');
      const l = await h.ledgerVsBalance(item.id, whA);
      expect(l.balance).toBe(l.ledger);
    });
    test('mixed concurrent receipts and issues never lose or invent stock', async () => {
      const item = await h.makeItem('race-mixed');
      await receive(item, '50');
      const ops = [];
      for (let i = 0; i < 20; i += 1) {
        ops.push(receive(item, '1'));
        ops.push(issue(item, '1'));
      }
      const out = await Promise.allSettled(ops);
      const failed = out.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
      expect(failed).toEqual([]);
      expect(await onHand(item)).toBe('50.0000');
      const l = await h.ledgerVsBalance(item.id, whA);
      expect(l.balance).toBe(l.ledger);
    });
  });

  describe('batches, expiry and quarantine', () => {
    test('a receipt creates the batch once and reuses it', async () => {
      const item = await h.makeItem('batch-reuse', { tracksBatches: true, tracksExpiry: true });
      await receive(item, '5', { batchNumber: 'B1', expiryDate: '2027-06-30' });
      await receive(item, '5', { batchNumber: 'B1', expiryDate: '2027-06-30' });
      expect((await h.q('SELECT COUNT(*) n FROM dar_inv_batches WHERE item_id = ?', [item.id]))[0].n).toBe(1);
      expect(await onHand(item)).toBe('10.0000');
    });
    test('the same batch number with a different expiry date is refused', async () => {
      const item = await h.makeItem('batch-mismatch', { tracksBatches: true, tracksExpiry: true });
      await receive(item, '1', { batchNumber: 'B1', expiryDate: '2027-06-30' });
      expect(await code(receive(item, '1', { batchNumber: 'B1', expiryDate: '2027-07-01' }))).toBe('batch_expiry_mismatch');
    });
    test('an expiring item needs an expiry date on a new batch', async () => {
      const item = await h.makeItem('batch-noexpiry', { tracksBatches: true, tracksExpiry: true });
      expect(await code(receive(item, '1', { batchNumber: 'B1' }))).toBe('expiry_required');
    });
    test('no issue on the expiry day, but the day before is fine', async () => {
      const item = await h.makeItem('batch-expiry', { tracksBatches: true, tracksExpiry: true });
      const { addDays } = require('../../src/dar/time');
      const dueToday = await receive(item, '5', { batchNumber: 'TODAY', expiryDate: today() });
      const tomorrow = await receive(item, '5', { batchNumber: 'TOMORROW', expiryDate: addDays(today(), 1) });
      expect(await code(issue(item, '1', { batchId: dueToday.movement.batchId }))).toBe('batch_expired');
      expect((await issue(item, '1', { batchId: tomorrow.movement.batchId })).movement.quantityDelta).toBe('-1.0000');
    });
    test('FEFO: choosing a later batch needs a reason, and the exception is recorded', async () => {
      const item = await h.makeItem('batch-fefo', { tracksBatches: true, tracksExpiry: true });
      const { addDays } = require('../../src/dar/time');
      const early = await receive(item, '5', { batchNumber: 'EARLY', expiryDate: addDays(today(), 10) });
      const late = await receive(item, '5', { batchNumber: 'LATE', expiryDate: addDays(today(), 90) });
      expect(await code(issue(item, '1', { batchId: late.movement.batchId }))).toBe('fefo_reason_required');
      const withReason = await issue(item, '1', { batchId: late.movement.batchId, fefoReason: 'customer asked for the new lot' });
      expect(withReason.movement.fefoDeviation).toBe(true);
      expect((await issue(item, '1', { batchId: early.movement.batchId })).movement.fefoDeviation).toBe(false);
    });
    test('quarantined stock cannot be issued', async () => {
      const item = await h.makeItem('quarantine');
      await receive(item, '4', { status: 'quarantine' });
      expect(await code(issue(item, '1', { status: 'quarantine' }))).toBe('not_issuable');
      expect(await code(issue(item, '1'))).toBe('insufficient_stock'); // none is available
    });
  });

  describe('company isolation', () => {
    test('an item from another company is "not found", whatever the caller asks', async () => {
      const foreign = await h.makeItem('foreign', { companyId: h.ctx.companyId });
      await h.q('UPDATE inventory_items SET company_id = ? WHERE id = ?', [h.ctx.otherCompanyId, foreign.id]);
      expect(await code(receive(foreign, '1'))).toBe('item_not_found');
    });
    test('a warehouse of another company is "not found"', async () => {
      const item = await h.makeItem('foreign-wh');
      const wh = await h.makeWarehouse('foreign');
      await h.q('UPDATE warehouses SET company_id = ? WHERE id = ?', [h.ctx.otherCompanyId, wh]);
      expect(await code(svc.postMovement(ctxFor(alice), { itemId: item.id, warehouseId: wh, type: 'receipt', quantity: '1' }))).toBe('warehouse_not_found');
    });
  });

  describe('transfers', () => {
    const dispatch = (item, qty, who = alice, extra = {}) =>
      svc.dispatchTransfer(ctxFor(who), { fromWarehouseId: whA, toWarehouseId: whB, lines: [{ itemId: item.id, quantity: qty, units: undefined }], ...extra });

    test('dispatch takes the stock out of the source; it is in transit, not at the destination', async () => {
      const item = await h.makeItem('tr-dispatch');
      await receive(item, '10');
      const t = await dispatch(item, '4');
      expect(t.transfer.status).toBe('dispatched');
      expect(await onHand(item, whA)).toBe('6.0000');
      expect(await onHand(item, whB)).toBe('0.0000');
    });
    test('dispatch cannot exceed the source stock, and leaves nothing behind when refused', async () => {
      const item = await h.makeItem('tr-over');
      await receive(item, '2');
      expect(await code(dispatch(item, '3'))).toBe('insufficient_stock');
      expect((await h.q('SELECT COUNT(*) n FROM dar_inv_transfer_lines WHERE item_id = ?', [item.id]))[0].n).toBe(0);
      expect(await onHand(item, whA)).toBe('2.0000');
    });
    test('the dispatcher cannot receive; another person can, partly and then fully', async () => {
      const item = await h.makeItem('tr-receive');
      await receive(item, '10');
      const t = (await dispatch(item, '10')).transfer;
      const lineId = t.lines[0].id;
      expect(await code(svc.receiveTransfer(ctxFor(alice), { id: t.id, receipts: [{ lineId, quantity: '1' }] }))).toBe('same_person');
      const first = (await svc.receiveTransfer(ctxFor(bob), { id: t.id, receipts: [{ lineId, quantity: '4' }] })).transfer;
      expect(first.status).toBe('partially_received');
      expect(await onHand(item, whB)).toBe('4.0000');
      const second = (await svc.receiveTransfer(ctxFor(bob), { id: t.id, receipts: [{ lineId, quantity: '6' }] })).transfer;
      expect(second.status).toBe('received');
      expect(await onHand(item, whB)).toBe('10.0000');
      expect(await code(svc.receiveTransfer(ctxFor(bob), { id: t.id, receipts: [{ lineId, quantity: '1' }] }))).toBe('not_receivable');
    });
    test('closing short records the shortfall: dispatched = received + discrepancy, and both ledgers still balance', async () => {
      const item = await h.makeItem('tr-short');
      await receive(item, '10');
      const t = (await dispatch(item, '10')).transfer;
      const out = (await svc.receiveTransfer(ctxFor(bob), { id: t.id, closeWithDiscrepancy: true, receipts: [{ lineId: t.lines[0].id, quantity: '9' }] })).transfer;
      expect(out.status).toBe('received_with_discrepancy');
      expect(out.lines[0].received).toBe('9.0000');
      expect(out.lines[0].discrepancy).toBe('1.0000');
      for (const wh of [whA, whB]) {
        const l = await h.ledgerVsBalance(item.id, wh);
        expect(l.balance).toBe(l.ledger);
      }
    });
    test('cancel returns the stock to the source; a received transfer cannot be cancelled', async () => {
      const item = await h.makeItem('tr-cancel');
      await receive(item, '5');
      const t = (await dispatch(item, '5')).transfer;
      await svc.cancelTransfer(ctxFor(alice), { id: t.id });
      expect(await onHand(item, whA)).toBe('5.0000');
      expect(await code(svc.cancelTransfer(ctxFor(alice), { id: t.id }))).toBe('not_cancellable');
    });
    test('RACE: two people receive the same line at once; the total never exceeds what was dispatched', async () => {
      const item = await h.makeItem('tr-race');
      await receive(item, '10');
      const t = (await dispatch(item, '10')).transfer;
      const lineId = t.lines[0].id;
      const carol = await h.makeUser('carol');
      const out = await Promise.allSettled([
        svc.receiveTransfer(ctxFor(bob), { id: t.id, receipts: [{ lineId, quantity: '10' }] }),
        svc.receiveTransfer(ctxFor(carol), { id: t.id, receipts: [{ lineId, quantity: '10' }] }),
      ]);
      expect(out.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await onHand(item, whB)).toBe('10.0000');
    });
    test('a dispatch retried with the same client_txn_id dispatches once', async () => {
      const item = await h.makeItem('tr-idem');
      await receive(item, '10');
      const key = `tr-${h.uuid()}`;
      const a = await dispatch(item, '3', alice, { clientTxnId: key });
      const b = await dispatch(item, '3', alice, { clientTxnId: key });
      expect(b.replayed).toBe(true);
      expect(b.transfer.id).toBe(a.transfer.id);
      expect(await onHand(item, whA)).toBe('7.0000');
    });
  });

  describe('adjustments and approval', () => {
    const request = (item, over = {}) =>
      svc.requestAdjustment(ctxFor(alice), { itemId: item.id, warehouseId: whA, direction: 'decrease', quantity: '2', reasonCode: 'damaged', ...over });

    test('a request changes nothing: it needs level 2', async () => {
      const item = await h.makeItem('adj-request');
      await receive(item, '5');
      const r = (await request(item)).adjustment;
      expect(r.status).toBe('pending');
      expect(r.requiredLevel).toBe(2);
      expect(await onHand(item)).toBe('5.0000');
    });
    test('only a holder of an approval permission can decide; with none it is refused', async () => {
      const item = await h.makeItem('adj-noperm');
      await receive(item, '5');
      const r = (await request(item)).adjustment;
      expect(await code(svc.decideAdjustment(ctxFor(alice), { id: r.id, decision: 'approve', stepUpCode: '123456' }))).toBe('not_an_approver');
      expect(await onHand(item)).toBe('5.0000');
    });
    test('approval asks for a fresh authenticator verification every time; a failed one blocks it', async () => {
      const item = await h.makeItem('adj-stepup');
      await receive(item, '5');
      const r = (await request(item)).adjustment;
      const { InventoryError } = require('../../src/dar/inventory/errors');
      stepUp.verifyStepUp.mockRejectedValueOnce(new InventoryError('step_up_failed', 'That code was not accepted', { status: 403 }));
      expect(await code(svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '000000' }))).toBe('step_up_failed');
      expect(await onHand(item)).toBe('5.0000');
      const before = stepUp.verifyStepUp.mock.calls.length;
      await svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '123456' });
      expect(stepUp.verifyStepUp.mock.calls.length).toBe(before + 1);
    });
    test('approval posts the stock change and links it to the request; the ledger still balances', async () => {
      const item = await h.makeItem('adj-approve');
      await receive(item, '5');
      const r = (await request(item, { quantity: '2', direction: 'decrease' })).adjustment;
      const done = (await svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '123456' })).adjustment;
      expect(done.status).toBe('approved');
      expect(done.movementId).not.toBeNull();
      expect(await onHand(item)).toBe('3.0000');
      const l = await h.ledgerVsBalance(item.id, whA);
      expect(l.balance).toBe(l.ledger);
    });
    test('rejection changes nothing; a decided request cannot be decided again', async () => {
      const item = await h.makeItem('adj-reject');
      await receive(item, '5');
      const r = (await request(item)).adjustment;
      await svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'reject', note: 'recount first' });
      expect(await onHand(item)).toBe('5.0000');
      expect(await code(svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'reject' }))).toBe('not_pending');
    });
    test('an approval that would make stock negative is refused and nothing is posted', async () => {
      const item = await h.makeItem('adj-negative');
      await receive(item, '1');
      const r = (await request(item, { quantity: '5' })).adjustment;
      expect(await code(svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '123456' }))).toBe('insufficient_stock');
      expect(await onHand(item)).toBe('1.0000');
      expect((await h.q('SELECT status FROM dar_inv_adjustments WHERE id = ?', [r.id]))[0].status).toBe('pending');
    });
    test('a request older than 7 days cannot be approved and is marked expired', async () => {
      const item = await h.makeItem('adj-expire');
      await receive(item, '5');
      const r = (await request(item)).adjustment;
      await h.q("UPDATE dar_inv_adjustments SET expires_on = DATE_SUB(CURDATE(), INTERVAL 1 DAY) WHERE id = ?", [r.id]);
      expect(await code(svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '123456' }))).toBeNull(); // returns {expired:true}
      expect((await h.q('SELECT status FROM dar_inv_adjustments WHERE id = ?', [r.id]))[0].status).toBe('expired');
      expect(await onHand(item)).toBe('5.0000');
    });
    test('RACE: two approvers decide the same request at once; the stock changes once', async () => {
      const item = await h.makeItem('adj-race');
      await receive(item, '5');
      const r = (await request(item, { quantity: '1' })).adjustment;
      const out = await Promise.allSettled([
        svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '123456' }),
        svc.decideAdjustment(approverCtx(), { id: r.id, decision: 'approve', stepUpCode: '123456' }),
      ]);
      expect(out.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(await onHand(item)).toBe('4.0000');
    });
    test('a request retried with the same client_txn_id creates one request', async () => {
      const item = await h.makeItem('adj-idem');
      const key = `adj-${h.uuid()}`;
      const a = await request(item, { clientTxnId: key });
      const b = await request(item, { clientTxnId: key });
      expect(b.replayed).toBe(true);
      expect(b.adjustment.id).toBe(a.adjustment.id);
    });
  });
});
