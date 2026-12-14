const r = require('../../src/dar/inventory/rules');
const { InventoryError } = require('../../src/dar/inventory/errors');

const TODAY = '2026-12-07';
const expiring = { tracksBatches: true, tracksExpiry: true, isActive: true };
const plain = { tracksBatches: false, tracksExpiry: false, isActive: true };
const b = (id, expiryDate, available) => ({ id, expiryDate, available: BigInt(available) });
const code = (fn) => { try { fn(); } catch (e) { return e instanceof InventoryError ? e.code : `OTHER:${e.message}`; } return null; };

describe('planMovement: receipts and returns', () => {
  test('receipt of a plain item adds the exact quantity', () => {
    const p = r.planMovement({ type: 'receipt', quantity: '5.5' }, { item: plain, today: TODAY });
    expect(p).toMatchObject({ type: 'receipt', delta: 55000n, batchId: null, status: 'available' });
  });
  test('batch-tracked item needs a batch; plain item must not have one', () => {
    expect(code(() => r.planMovement({ type: 'receipt', quantity: 1 }, { item: expiring, today: TODAY }))).toBe('batch_required');
    expect(code(() => r.planMovement({ type: 'receipt', quantity: 1 }, { item: plain, batch: b(1, null, 0), today: TODAY }))).toBe('batch_not_allowed');
  });
  test('an expiring item needs an expiry date on a received batch', () => {
    expect(code(() => r.planMovement({ type: 'receipt', quantity: 1 }, { item: expiring, batch: b(1, null, 0), today: TODAY }))).toBe('expiry_required');
    expect(r.planMovement({ type: 'receipt', quantity: 1 }, { item: expiring, batch: b(1, '2027-01-01', 0), today: TODAY }).batchId).toBe(1);
  });
  test('a return needs a reason (blind returns)', () => {
    expect(code(() => r.planMovement({ type: 'return', quantity: 1 }, { item: plain, today: TODAY }))).toBe('reason_required');
    expect(code(() => r.planMovement({ type: 'return', quantity: 1, reasonCode: '  ' }, { item: plain, today: TODAY }))).toBe('reason_required');
    expect(r.planMovement({ type: 'return', quantity: 2, reasonCode: 'unused' }, { item: plain, today: TODAY }).delta).toBe(20000n);
  });
  test('zero, negative, over-precise and non-numeric quantities are refused', () => {
    for (const q of [0, '0', -1, '1.00001', 'x', null]) {
      expect(code(() => r.planMovement({ type: 'receipt', quantity: q }, { item: plain, today: TODAY }))).toBe('invalid_quantity');
    }
  });
  test('inactive item and unknown type or status are refused', () => {
    expect(code(() => r.planMovement({ type: 'receipt', quantity: 1 }, { item: { ...plain, isActive: false }, today: TODAY }))).toBe('item_inactive');
    expect(code(() => r.planMovement({ type: 'sale', quantity: 1 }, { item: plain, today: TODAY }))).toBe('invalid_type');
    expect(code(() => r.planMovement({ type: 'receipt', quantity: 1, status: 'lost' }, { item: plain, today: TODAY }))).toBe('invalid_status');
  });
});

describe('planMovement: issues', () => {
  test('cannot issue more than is on hand (no negative stock)', () => {
    expect(code(() => r.planMovement({ type: 'issue', quantity: 6 }, { item: plain, available: 50000n, today: TODAY }))).toBe('insufficient_stock');
    expect(r.planMovement({ type: 'issue', quantity: 5 }, { item: plain, available: 50000n, today: TODAY }).delta).toBe(-50000n);
  });
  test('issuing the exact balance is allowed and leaves zero', () => {
    const p = r.planMovement({ type: 'issue', quantity: '5.0000' }, { item: plain, available: 50000n, today: TODAY });
    expect(50000n + p.delta).toBe(0n);
  });
  test('quarantined stock cannot be issued', () => {
    expect(code(() => r.planMovement({ type: 'issue', quantity: 1, status: 'quarantine' }, { item: plain, available: 10000n, today: TODAY }))).toBe('not_issuable');
  });
  test('no issue on the expiry day or after; the day before is fine', () => {
    const base = { item: expiring, today: TODAY };
    const mk = (exp) => ({ ...base, batch: b(1, exp, 100000), batches: [b(1, exp, 100000)] });
    expect(code(() => r.planMovement({ type: 'issue', quantity: 1 }, mk('2026-12-07')))).toBe('batch_expired');
    expect(code(() => r.planMovement({ type: 'issue', quantity: 1 }, mk('2026-12-01')))).toBe('batch_expired');
    expect(r.planMovement({ type: 'issue', quantity: 1 }, mk('2026-12-08')).delta).toBe(-10000n);
  });
  test('FEFO: choosing a later-expiring batch needs a reason and is flagged', () => {
    const early = b(1, '2026-12-20', 50000);
    const late = b(2, '2027-03-01', 50000);
    const ctx = { item: expiring, batch: late, batches: [early, late], today: TODAY };
    expect(code(() => r.planMovement({ type: 'issue', quantity: 1 }, ctx))).toBe('fefo_reason_required');
    const p = r.planMovement({ type: 'issue', quantity: 1, fefoReason: 'customer asked for the new lot' }, ctx);
    expect(p.fefoDeviation).toBe(true);
    // earliest batch: no deviation, no reason needed
    expect(r.planMovement({ type: 'issue', quantity: 1 }, { ...ctx, batch: early }).fefoDeviation).toBe(false);
  });
  test('FEFO ignores expired and empty batches, and equal expiry dates are not a deviation', () => {
    const expired = b(1, '2026-12-01', 50000);
    const empty = b(2, '2026-12-10', 0);
    const a = b(3, '2027-01-01', 10000);
    const sameDay = b(4, '2027-01-01', 10000);
    const ctx = (batch) => ({ item: expiring, batch, batches: [expired, empty, a, sameDay], today: TODAY });
    expect(r.planMovement({ type: 'issue', quantity: 1 }, ctx(sameDay)).fefoDeviation).toBe(false);
    expect(r.planMovement({ type: 'issue', quantity: 1 }, ctx(a)).fefoDeviation).toBe(false);
  });
  test('batches without an expiry come after those with one', () => {
    const order = r.fefoCandidates([b(1, null, 1), b(2, '2027-05-01', 1), b(3, '2027-04-01', 1)], TODAY).map((x) => x.id);
    expect(order).toEqual([3, 2, 1]);
  });
});

describe('adjustments', () => {
  test('every adjustment needs level 2 (no thresholds are approved)', () => {
    expect(r.requiredApprovalLevel({ quantity: '0.0001' })).toBe(2);
    expect(r.requiredApprovalLevel({ quantity: '999999' })).toBe(2);
  });
  test('thresholds cannot be supplied until they are approved', () => {
    expect(code(() => r.requiredApprovalLevel({}, { t1: 10 }))).toBe('thresholds_not_supported');
  });
  test('request validation', () => {
    const ok = r.validateAdjustmentRequest({ direction: 'decrease', quantity: '2', reasonCode: 'damaged' });
    expect(ok).toMatchObject({ quantity: 20000n, signed: -1n });
    expect(code(() => r.validateAdjustmentRequest({ direction: 'sideways', quantity: 1, reasonCode: 'damaged' }))).toBe('invalid_direction');
    expect(code(() => r.validateAdjustmentRequest({ direction: 'increase', quantity: 1, reasonCode: 'because' }))).toBe('invalid_reason');
    expect(code(() => r.validateAdjustmentRequest({ direction: 'increase', quantity: 1, reasonCode: 'other' }))).toBe('notes_required');
    expect(code(() => r.validateAdjustmentRequest({ direction: 'increase', quantity: 0, reasonCode: 'found' }))).toBe('invalid_quantity');
  });
  test('approval expires after 7 days (inclusive of day 7)', () => {
    expect(r.approvalExpiryDay('2026-12-07')).toBe('2026-12-14');
    expect(r.approvalExpiryDay('2026-12-28')).toBe('2027-01-04');
    const req = { status: 'pending', expiresOn: '2026-12-14', requiredLevel: 2 };
    expect(() => r.checkApprovalDecision({ request: req, approverLevel: 2, today: '2026-12-14' })).not.toThrow();
    expect(code(() => r.checkApprovalDecision({ request: req, approverLevel: 2, today: '2026-12-15' }))).toBe('request_expired');
  });
  test('a level 1 approver cannot decide a level 2 request; a decided one cannot be decided again', () => {
    const req = { status: 'pending', expiresOn: '2026-12-14', requiredLevel: 2 };
    expect(code(() => r.checkApprovalDecision({ request: req, approverLevel: 1, today: TODAY }))).toBe('approval_level_too_low');
    expect(code(() => r.checkApprovalDecision({ request: { ...req, status: 'approved' }, approverLevel: 2, today: TODAY }))).toBe('not_pending');
  });
});

describe('transfers', () => {
  const lines = (...pairs) => pairs.map(([id, d, rcv = 0n, closed = false]) => ({ id, dispatched: d, received: rcv, closed }));
  const transfer = { dispatchedBy: 'u-disp', status: 'dispatched' };

  test('dispatch validation', () => {
    expect(code(() => r.validateTransferDispatch({ fromWarehouseId: 1, toWarehouseId: 1, lines: [{ itemId: 1, quantity: 1 }] }))).toBe('same_warehouse');
    expect(code(() => r.validateTransferDispatch({ fromWarehouseId: 1, toWarehouseId: 2, lines: [] }))).toBe('no_lines');
    expect(code(() => r.validateTransferDispatch({ fromWarehouseId: 1, toWarehouseId: 2, lines: [{ itemId: 1, quantity: 1 }, { itemId: 1, quantity: 2 }] }))).toBe('duplicate_line');
    expect(r.validateTransferDispatch({ fromWarehouseId: 1, toWarehouseId: 2, lines: [{ itemId: 1, quantity: '1.5' }] })[0].units).toBe(15000n);
  });
  test('the dispatcher cannot receive', () => {
    expect(code(() => r.planTransferReceive({ transfer, lines: lines([1, 10n]), receipts: [{ lineId: 1, quantity: '0.0001' }], receiverId: 'u-disp' }))).toBe('same_person');
  });
  test('full receive closes the transfer with no discrepancy', () => {
    const p = r.planTransferReceive({ transfer, lines: lines([1, 100000n]), receipts: [{ lineId: 1, quantity: 10 }], receiverId: 'u-rcv' });
    expect(p.status).toBe('received');
    expect(p.moves).toEqual([{ lineId: 1, delta: 100000n }]);
    expect(p.discrepancies).toEqual([]);
  });
  test('partial receive keeps the rest in transit; a second receive finishes it', () => {
    const first = r.planTransferReceive({ transfer, lines: lines([1, 100000n]), receipts: [{ lineId: 1, quantity: 4 }], receiverId: 'u-rcv' });
    expect(first.status).toBe('partially_received');
    expect(first.lines[0]).toMatchObject({ received: 40000n, remaining: 60000n, closed: false });
    const second = r.planTransferReceive({
      transfer: { ...transfer, status: 'partially_received' },
      lines: lines([1, 100000n, 40000n]), receipts: [{ lineId: 1, quantity: 6 }], receiverId: 'u-rcv',
    });
    expect(second.status).toBe('received');
  });
  test('cannot receive more than is in transit', () => {
    expect(code(() => r.planTransferReceive({ transfer, lines: lines([1, 100000n, 40000n]), receipts: [{ lineId: 1, quantity: 7 }], receiverId: 'u-rcv' }))).toBe('over_receipt');
  });
  test('closing short records the discrepancy and moves no extra stock', () => {
    const p = r.planTransferReceive({ transfer, lines: lines([1, 100000n]), receipts: [{ lineId: 1, quantity: 9 }], receiverId: 'u-rcv', closeWithDiscrepancy: true });
    expect(p.status).toBe('received_with_discrepancy');
    expect(p.discrepancies).toEqual([{ lineId: 1, received: 90000n, remaining: 10000n, closed: true, discrepancy: 10000n }]);
    expect(p.moves).toEqual([{ lineId: 1, delta: 90000n }]);
  });
  test('stock conservation: dispatched = received + discrepancy for every line', () => {
    const p = r.planTransferReceive({ transfer, lines: lines([1, 123456n], [2, 5n]), receipts: [{ lineId: 1, quantity: '12.0001' }, { lineId: 2, quantity: '0.0005' }], receiverId: 'u-rcv', closeWithDiscrepancy: true });
    for (const l of p.lines) expect(l.received + l.discrepancy).toBe({ 1: 123456n, 2: 5n }[l.lineId]);
  });
  test('wrong states, unknown lines, duplicates and closed lines are refused', () => {
    const base = { transfer, lines: lines([1, 10n]), receiverId: 'u-rcv' };
    expect(code(() => r.planTransferReceive({ ...base, transfer: { ...transfer, status: 'received' }, receipts: [{ lineId: 1, quantity: '0.0001' }] }))).toBe('not_receivable');
    expect(code(() => r.planTransferReceive({ ...base, receipts: [{ lineId: 9, quantity: '0.0001' }] }))).toBe('unknown_line');
    expect(code(() => r.planTransferReceive({ ...base, receipts: [{ lineId: 1, quantity: '0.0001' }, { lineId: 1, quantity: '0.0001' }] }))).toBe('duplicate_line');
    expect(code(() => r.planTransferReceive({ ...base, lines: lines([1, 10n, 0n, true]), receipts: [{ lineId: 1, quantity: '0.0001' }] }))).toBe('line_closed');
    expect(code(() => r.planTransferReceive({ ...base, receipts: [] }))).toBe('no_receipts');
  });
  test('cancel only before anything was received, and returns exactly what was dispatched', () => {
    expect(r.planTransferCancel({ transfer, lines: lines([1, 70000n], [2, 5n]) }).returns).toEqual([{ lineId: 1, delta: 70000n }, { lineId: 2, delta: 5n }]);
    expect(code(() => r.planTransferCancel({ transfer, lines: lines([1, 70000n, 1n]) }))).toBe('already_received');
    expect(code(() => r.planTransferCancel({ transfer: { ...transfer, status: 'partially_received' }, lines: lines([1, 70000n]) }))).toBe('not_cancellable');
  });
});
