/**
 * Lot stock and stock requests against the rehearsal database (DBTEST_DB=<name>_rehearsal). Real service, real
 * constraints. Fixtures are tagged and removed afterwards.
 */
const env = require('./env');
const h = require('./helpers');
const maybe = env.enabled ? describe : describe.skip;

jest.setTimeout(120000);

maybe('lot stock (database)', () => {
  let svc; let ledger;
  let worker; let sup; let mgr; let outsider;
  let item; let wh; let lot; let otherPlantation;
  const code = async (p) => { try { await p; } catch (e) { return e.code || `OTHER:${e.message}`; } return null; };
  const as = (u, role, plantationId) => ({ companyId: h.ctx.companyId, userId: u.id, role, plantationId, ip: '127.0.0.1' });
  const txn = (p) => `${p}-${require('crypto').randomUUID().slice(0, 12)}`;
  const balance = async () => String((await h.q('SELECT quantity FROM dar_inv_lot_stock WHERE lot_id = ? AND item_id = ?', [lot.lotId, item.id]))[0]?.quantity ?? '0.0000');
  const warehouseQty = async () => String((await h.q('SELECT COALESCE(SUM(quantity),0) n FROM dar_inv_stock WHERE item_id = ? AND warehouse_id = ?', [item.id, wh]))[0].n);
  const notes = (userId) => h.q('SELECT title, message FROM notifications WHERE user_id = ? ORDER BY created_at, id', [userId]);

  beforeAll(async () => {
    await h.assertMigrated();
    const lotTables = await h.q("SELECT table_name t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE 'dar_inv_lot%'");
    if (lotTables.length < 2) throw new Error('Apply migration 20261211100000-inventory-04-lot-stock first');
    await h.baseContext();
    svc = require('../../src/dar/inventory/lotStock');
    ledger = require('../../src/dar/inventory/service');
    worker = await h.makeUser('lworker');
    sup = await h.makeUser('lsup');
    mgr = await h.makeUser('lmgr');
    outsider = await h.makeUser('loutsider');
    item = await h.makeItem('fert');
    wh = await h.makeWarehouse('lotsrc');
    lot = await h.makeLot('one');
    otherPlantation = (await h.makeLot('two')).plantationId;
    await h.q("INSERT INTO dar_team_members (company_id, user_id, reports_to_user_id, effective_from, created_at) VALUES (?,?,?,'2026-01-01',NOW()), (?,?,?,'2026-01-01',NOW())", [h.ctx.companyId, worker.id, sup.id, h.ctx.companyId, sup.id, mgr.id]);
    // 4 units in the store (posted through the real ledger as a super_admin would).
    await ledger.postMovement({ companyId: h.ctx.companyId, userId: mgr.id, permissions: [], ip: '127.0.0.1' }, { itemId: item.id, warehouseId: wh, type: 'receipt', quantity: '4', clientTxnId: txn('seed') });
  });
  afterAll(async () => { await h.cleanup(); await h.close(); });

  test('who may do what is decided by role', async () => {
    const w = as(worker, 'field_worker', lot.plantationId);
    expect(await code(svc.receiveStock(w, { lotId: lot.lotId, itemId: item.id, quantity: '1', clientTxnId: txn('r') }))).toBe('forbidden');
    expect(await code(svc.createRequest(w, { lotId: lot.lotId, itemId: item.id, quantity: '1', clientTxnId: txn('q') }))).toBe('forbidden');
    expect(await code(svc.decideRequest(w, { id: 1, decision: 'approve' }))).toBe('forbidden');
    expect(await code(svc.decideRequest(as(sup, 'supervisor', lot.plantationId), { id: 1, decision: 'approve' }))).toBe('forbidden');
  });

  test('a request for 10 is approved as 4: stock leaves the store, lands on the lot, note is automatic', async () => {
    const S = as(sup, 'supervisor', lot.plantationId);
    const M = as(mgr, 'manager', null);
    const req = (await svc.createRequest(S, { lotId: lot.lotId, itemId: item.id, quantity: '10', note: 'need for block 4', clientTxnId: txn('req') })).request;
    expect(req.status).toBe('pending');
    expect((await notes(mgr.id)).map((n) => n.title)).toContain('Stock request');
    // more than the store holds → refused, nothing moves
    expect(await code(svc.decideRequest(M, { id: req.id, decision: 'approve', sourceWarehouseId: wh, approvedQuantity: '10' }))).toBe('insufficient_stock');
    expect(await warehouseQty()).toBe('4.0000');
    // cannot approve more than asked
    expect(await code(svc.decideRequest(M, { id: req.id, decision: 'approve', sourceWarehouseId: wh, approvedQuantity: '11' }))).toBe('over_requested');
    // 4 of 10, no note typed → automatic note
    const out = (await svc.decideRequest(M, { id: req.id, decision: 'approve', sourceWarehouseId: wh, approvedQuantity: '4' })).request;
    expect(out.status).toBe('partial');
    expect(out.approvedQuantity).toBe('4.0000');
    expect(out.decisionNote).toBe('You asked for 10, only 4 available.');
    expect(await balance()).toBe('4.0000');
    expect(await warehouseQty()).toBe('0.0000');
    expect(await code(svc.decideRequest(M, { id: req.id, decision: 'approve', sourceWarehouseId: wh }))).toBe('not_pending');
    const n = await notes(sup.id);
    expect(n[n.length - 1].message).toMatch(/approved in part \(4 of 10\)/);
    const v = await h.ledgerVsBalance(item.id, wh);
    expect(v.balance).toBe(v.ledger);
  });

  test('stock used reduces the lot; falling to 2 or below tells the supervisor exactly once', async () => {
    const W = as(worker, 'field_worker', lot.plantationId);
    const before = (await notes(sup.id)).filter((n) => n.title === 'Low stock').length;
    expect((await svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '1', clientTxnId: txn('u1') })).balance).toBe('3.0000');
    expect((await notes(sup.id)).filter((n) => n.title === 'Low stock').length).toBe(before);
    const r = await svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '1.5', clientTxnId: txn('u2') });
    expect(r.balance).toBe('1.5000');
    const low = (await notes(sup.id)).filter((n) => n.title === 'Low stock');
    expect(low.length).toBe(before + 1);
    expect(low[low.length - 1].message).toMatch(/down to 1\.5\./);
    await svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '0.5', clientTxnId: txn('u3') });
    expect((await notes(sup.id)).filter((n) => n.title === 'Low stock').length).toBe(before + 1); // already low: no repeat
  });

  test('cannot use more than the lot holds, and the same txn id never applies twice', async () => {
    const W = as(worker, 'field_worker', lot.plantationId);
    expect(await balance()).toBe('1.0000');
    expect(await code(svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '5', clientTxnId: txn('big') }))).toBe('insufficient_stock');
    const id = txn('same');
    const a = await svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '0.25', clientTxnId: id });
    const b = await svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '0.25', clientTxnId: id });
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(true);
    expect(await balance()).toBe('0.7500');
    expect(await code(svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: '1.00001', clientTxnId: txn('dp') }))).toBe('invalid_quantity');
  });

  test('a worker cannot touch a lot in another plantation', async () => {
    const other = (await h.makeLot('far')).lotId;
    expect(await code(svc.useStock(as(worker, 'field_worker', lot.plantationId), { lotId: other, itemId: item.id, quantity: '1', clientTxnId: txn('x') }))).toBe('lot_out_of_scope');
    expect(otherPlantation).toBeTruthy();
  });

  test('receive adds; return is only for defective or expired', async () => {
    const S = as(sup, 'supervisor', lot.plantationId);
    expect((await svc.receiveStock(S, { lotId: lot.lotId, itemId: item.id, quantity: '3', clientTxnId: txn('rc') })).balance).toBe('3.7500');
    expect(await code(svc.returnStock(S, { lotId: lot.lotId, itemId: item.id, quantity: '1', reasonCode: 'unused', clientTxnId: txn('rt') }))).toBe('invalid_reason');
    expect(await code(svc.returnStock(S, { lotId: lot.lotId, itemId: item.id, quantity: '1', clientTxnId: txn('rt') }))).toBe('invalid_reason');
    expect((await svc.returnStock(S, { lotId: lot.lotId, itemId: item.id, quantity: '1', reasonCode: 'expired', clientTxnId: txn('rt') })).balance).toBe('2.7500');
    expect(await code(svc.returnStock(S, { lotId: lot.lotId, itemId: item.id, quantity: '99', reasonCode: 'defective', clientTxnId: txn('rt') }))).toBe('insufficient_stock');
  });

  test('rejection needs a note and moves nothing; ledger equals balance for the lot', async () => {
    const S = as(sup, 'supervisor', lot.plantationId);
    const M = as(mgr, 'manager', null);
    const r = (await svc.createRequest(S, { lotId: lot.lotId, itemId: item.id, quantity: '5', clientTxnId: txn('rq') })).request;
    expect(await code(svc.decideRequest(M, { id: r.id, decision: 'reject' }))).toBe('note_required');
    const wBefore = await warehouseQty();
    const d = (await svc.decideRequest(M, { id: r.id, decision: 'reject', note: 'Not this month' })).request;
    expect(d.status).toBe('rejected');
    expect(await warehouseQty()).toBe(wBefore);
    const [led] = await h.q('SELECT COALESCE(SUM(quantity_delta),0) n FROM dar_inv_lot_movements WHERE lot_id = ? AND item_id = ?', [lot.lotId, item.id]);
    expect(String(led.n)).toBe(await balance());
    expect(await code(svc.createRequest(S, { lotId: lot.lotId, itemId: item.id, quantity: '0', clientTxnId: txn('z') }))).toBe('invalid_quantity');
    expect(outsider).toBeTruthy();
  });

  test('two people using the last units at once: one wins, balance never negative', async () => {
    const W = as(worker, 'field_worker', lot.plantationId);
    const S = as(sup, 'supervisor', lot.plantationId);
    const bal = Number(await balance());
    const results = await Promise.all([
      code(svc.useStock(W, { lotId: lot.lotId, itemId: item.id, quantity: String(bal), clientTxnId: txn('c1') })),
      code(svc.useStock(S, { lotId: lot.lotId, itemId: item.id, quantity: String(bal), clientTxnId: txn('c2') })),
    ]);
    expect(results.filter((r) => r === null).length).toBe(1);
    expect(results.filter((r) => r === 'insufficient_stock').length).toBe(1);
    expect(await balance()).toBe('0.0000');
  });
});
