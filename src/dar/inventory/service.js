/**
 * Inventory operations. Each public function is one transaction. The business rules live in
 * rules.js (pure); this file loads and locks rows, calls the rules, and writes through ledger.js.
 *
 * Ownership is enforced HERE, not only in the app: every query is bound to the caller's company,
 * and a replayed offline movement is matched on (company, user, client_txn_id), so one user can
 * never read or replay another user's pending movement.
 *
 * Money is deliberately absent (costing and valuation wait for the finance decisions).
 */
const crypto = require('crypto');
const { writeAudit } = require('../support');
const { today: todayIn } = require('../time');
const { toUnits, fromUnits } = require('./quantity');
const { InventoryError } = require('./errors');
const rules = require('./rules');
const { inTransaction, isDuplicate, sequelize } = require('./db');
const { lockStock, batchView, applyDelta } = require('./ledger');
const { verifyStepUp } = require('./stepUp');
const { INVENTORY_APPROVER_PERMISSIONS } = require('../constants');

const audit = async (t, ctx, { action, resourceType, resourceId, description, newValues }) => {
  // Inside the transaction and NOT best-effort: if the audit row cannot be written, the change rolls back.
  await writeAudit(t, { userId: ctx.userId, companyId: ctx.companyId, module: 'inventory', event: action, resourceType, resourceId, description, newValues, ipAddress: ctx.ip });
};

const occurredAtOf = (value, now = new Date()) => {
  if (value === undefined || value === null || value === '') return now;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new InventoryError('invalid_time', 'occurredAt is not a valid time');
  if (d.getTime() > now.getTime() + 5 * 60 * 1000) throw new InventoryError('future_time', 'occurredAt is in the future');
  return d;
};

const loadItem = async ({ q }, ctx, itemId) => {
  const [item] = await q(
    'SELECT id, sku, item_name, is_active, tracks_batches, tracks_expiry FROM inventory_items WHERE id = :i AND company_id = :c AND deleted_at IS NULL',
    { i: itemId, c: ctx.companyId }
  );
  if (!item) throw new InventoryError('item_not_found', 'Item not found', { status: 404 });
  return { id: item.id, sku: item.sku, name: item.item_name, isActive: Boolean(item.is_active), tracksBatches: Boolean(item.tracks_batches), tracksExpiry: Boolean(item.tracks_expiry) };
};

const loadWarehouse = async ({ q }, ctx, warehouseId) => {
  const [w] = await q('SELECT id, warehouse_name, is_active FROM warehouses WHERE id = :w AND company_id = :c AND deleted_at IS NULL', { w: warehouseId, c: ctx.companyId });
  if (!w) throw new InventoryError('warehouse_not_found', 'Warehouse not found', { status: 404 });
  if (!w.is_active) throw new InventoryError('warehouse_inactive', 'This warehouse is not active');
  return w;
};

/** Resolves (or, for receipts and returns, creates) the batch a movement refers to. */
const resolveBatch = async ({ q, x }, ctx, item, input, type) => {
  if (!item.tracksBatches) return null;
  if (input.batchId !== undefined && input.batchId !== null) {
    const [b] = await q('SELECT id, batch_number, expiry_date FROM dar_inv_batches WHERE id = :b AND item_id = :i AND company_id = :c', { b: input.batchId, i: item.id, c: ctx.companyId });
    if (!b) throw new InventoryError('batch_not_found', 'Batch not found for this item', { status: 404 });
    return { id: Number(b.id), number: b.batch_number, expiryDate: b.expiry_date ? String(b.expiry_date).slice(0, 10) : null };
  }
  if (type === 'issue') return null; // rules will say "choose a batch"
  const number = typeof input.batchNumber === 'string' ? input.batchNumber.trim() : '';
  if (!number) return null;
  const [found] = await q('SELECT id, batch_number, expiry_date FROM dar_inv_batches WHERE item_id = :i AND batch_number = :n AND company_id = :c', { i: item.id, n: number, c: ctx.companyId });
  if (found) {
    const exp = found.expiry_date ? String(found.expiry_date).slice(0, 10) : null;
    if (input.expiryDate && exp && input.expiryDate !== exp) throw new InventoryError('batch_expiry_mismatch', 'This batch already exists with a different expiry date', { status: 409 });
    return { id: Number(found.id), number, expiryDate: exp };
  }
  if (item.tracksExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(input.expiryDate || '')) throw new InventoryError('expiry_required', 'This item expires: give the batch an expiry date (YYYY-MM-DD)');
  const [id] = await x(
    'INSERT INTO dar_inv_batches (company_id, item_id, batch_number, expiry_date, received_on, is_active, created_by, created_at, updated_at) VALUES (:c,:i,:n,:e,:r,1,:u,NOW(),NOW())',
    { c: ctx.companyId, i: item.id, n: number, e: input.expiryDate || null, r: todayIn(), u: ctx.userId }
  );
  return { id: Number(id), number, expiryDate: input.expiryDate || null };
};

const findReplay = async ({ q }, ctx, table, userColumn, clientTxnId) => {
  if (!clientTxnId) return null;
  const [row] = await q(`SELECT * FROM ${table} WHERE company_id = :c AND ${userColumn} = :u AND client_txn_id = :t`, { c: ctx.companyId, u: ctx.userId, t: clientTxnId });
  return row || null;
};

const movementView = (r) => ({
  id: Number(r.id), uuid: r.uuid, itemId: r.item_id, warehouseId: r.warehouse_id, batchId: r.batch_id === null ? null : Number(r.batch_id),
  status: r.status, type: r.movement_type, quantityDelta: String(r.quantity_delta), balanceAfter: String(r.balance_after),
  reasonCode: r.reason_code, fefoDeviation: Boolean(r.fefo_deviation), notes: r.notes, clientTxnId: r.client_txn_id,
  occurredAt: r.occurred_at, createdBy: r.created_by,
});

// ─── Receipts, issues, returns ───────────────────────────────────────────────

const postMovement = (ctx, input) =>
  inTransaction(async (tx) => {
    const { q, t } = tx;
    const replay = await findReplay(tx, ctx, 'dar_inv_movements', 'created_by', input.clientTxnId);
    if (replay) return { replayed: true, movement: movementView(replay) };

    const item = await loadItem(tx, ctx, input.itemId);
    await loadWarehouse(tx, ctx, input.warehouseId);
    const occurredAt = occurredAtOf(input.occurredAt);
    const batch = await resolveBatch(tx, ctx, item, input, input.type);

    const rows = await lockStock(tx, { companyId: ctx.companyId, itemId: item.id, warehouseId: input.warehouseId });
    const batches = await batchView(tx, rows);
    const view = batch ? batches.find((b) => b.id === batch.id) || { id: batch.id, expiryDate: batch.expiryDate, available: 0n, quarantined: 0n } : null;
    const available = rows.filter((r) => r.batch_id === null && r.status === 'available').reduce((s, r) => s + r.units, 0n);

    const plan = rules.planMovement(input, {
      item,
      batch: batch ? { id: batch.id, expiryDate: batch.expiryDate, available: view.available } : null,
      batches,
      available,
      today: todayIn(),
    });

    const applied = await applyDelta(tx, rows, {
        companyId: ctx.companyId, itemId: item.id, warehouseId: input.warehouseId, batchId: plan.batchId, status: plan.status,
        delta: plan.delta, type: plan.type, reasonCode: input.reasonCode, fefoDeviation: plan.fefoDeviation, fefoReason: input.fefoReason,
        notes: input.notes, referenceType: input.referenceType, referenceId: input.referenceId, clientTxnId: input.clientTxnId,
        occurredAt, userId: ctx.userId,
      });
    await audit(t, ctx, { action: `inventory_${plan.type}`, resourceType: 'inventory_movement', resourceId: applied.movementId, description: `${plan.type} ${fromUnits(plan.delta)} of ${item.sku}`, newValues: { itemId: item.id, warehouseId: input.warehouseId, batchId: plan.batchId, delta: fromUnits(plan.delta), fefoDeviation: plan.fefoDeviation } });
    const [row] = await q('SELECT * FROM dar_inv_movements WHERE id = :id', { id: applied.movementId });
    return { replayed: false, movement: movementView(row) };
  });

/**
 * A retry racing its own first attempt loses on the unique (company, user, client_txn_id) index. That error
 * rolls the whole transaction back (so stock cannot move without its ledger row); here it is turned into the
 * replay answer by reading the first attempt's committed row.
 */
const postMovementIdempotent = async (ctx, input) => {
  try {
    return await postMovement(ctx, input);
  } catch (e) {
    if (!(isDuplicate(e) && input.clientTxnId)) throw e;
    const rows = await sequelize.query(
      'SELECT * FROM dar_inv_movements WHERE company_id = :c AND created_by = :u AND client_txn_id = :t',
      { replacements: { c: ctx.companyId, u: ctx.userId, t: input.clientTxnId }, type: sequelize.QueryTypes.SELECT }
    );
    if (!rows[0]) throw e;
    return { replayed: true, movement: movementView(rows[0]) };
  }
};

// ─── Adjustments ─────────────────────────────────────────────────────────────

const adjustmentView = (r) => ({
  id: Number(r.id), uuid: r.uuid, itemId: r.item_id, warehouseId: r.warehouse_id, batchId: r.batch_id === null ? null : Number(r.batch_id),
  stockStatus: r.stock_status, direction: r.direction, quantity: String(r.quantity), reasonCode: r.reason_code, notes: r.notes,
  requiredLevel: Number(r.required_level), status: r.status, requestedBy: r.requested_by, requestedAt: r.requested_at,
  expiresOn: r.expires_on ? String(r.expires_on).slice(0, 10) : null, decidedBy: r.decided_by, decidedAt: r.decided_at, decisionNote: r.decision_note,
  movementId: r.movement_id === null ? null : Number(r.movement_id),
});

const requestAdjustment = (ctx, input) =>
  inTransaction(async (tx) => {
    const { q, x, t } = tx;
    const replay = await findReplay(tx, ctx, 'dar_inv_adjustments', 'requested_by', input.clientTxnId);
    if (replay) return { replayed: true, adjustment: adjustmentView(replay) };
    const item = await loadItem(tx, ctx, input.itemId);
    await loadWarehouse(tx, ctx, input.warehouseId);
    const checked = rules.validateAdjustmentRequest(input);
    const batch = await resolveBatch(tx, ctx, { ...item }, { batchId: input.batchId }, 'adjustment');
    if (item.tracksBatches && !batch) throw new InventoryError('batch_required', 'This item is tracked by batch: choose a batch');
    if (!item.tracksBatches && input.batchId) throw new InventoryError('batch_not_allowed', 'This item is not tracked by batch');
    const level = rules.requiredApprovalLevel(input);
    const day = todayIn();
    const [id] = await x(
      `INSERT INTO dar_inv_adjustments (uuid, company_id, item_id, warehouse_id, batch_id, stock_status, direction, quantity, reason_code, notes,
         required_level, status, requested_by, requested_at, expires_on, client_txn_id, created_at, updated_at)
       VALUES (:uuid,:c,:i,:w,:b,:s,:d,:q,:r,:n,:l,'pending',:u,NOW(),:e,:t,NOW(),NOW())`,
      { uuid: crypto.randomUUID(), c: ctx.companyId, i: item.id, w: input.warehouseId, b: batch ? batch.id : null, s: input.stockStatus || 'available', d: input.direction, q: fromUnits(checked.quantity), r: input.reasonCode, n: input.notes || null, l: level, u: ctx.userId, e: rules.approvalExpiryDay(day), t: input.clientTxnId || null }
    );
    await audit(t, ctx, { action: 'inventory_adjustment_requested', resourceType: 'inventory_adjustment', resourceId: id, description: `${input.direction} ${fromUnits(checked.quantity)} of ${item.sku} (${input.reasonCode})`, newValues: { level } });
    const [row] = await q('SELECT * FROM dar_inv_adjustments WHERE id = :id', { id });
    return { replayed: false, adjustment: adjustmentView(row) };
  });

const approverLevelOf = (permissions) =>
  permissions.includes(INVENTORY_APPROVER_PERMISSIONS[2]) ? 2 : permissions.includes(INVENTORY_APPROVER_PERMISSIONS[1]) ? 1 : 0;

/** Approve or reject. Approval needs step-up and posts the stock change in the same transaction. */
const decideAdjustment = async (ctx, { id, decision, note, stepUpCode }) => {
  if (!['approve', 'reject'].includes(decision)) throw new InventoryError('invalid_decision', 'Decision must be approve or reject');
  const level = approverLevelOf(ctx.permissions);
  if (level === 0) throw new InventoryError('not_an_approver', 'You are not allowed to decide adjustments', { status: 403 });
  // Verified BEFORE the transaction: the MFA service commits its own attempt counter, which must not roll back.
  if (decision === 'approve') await verifyStepUp(ctx.userId, stepUpCode);

  return inTransaction(async (tx) => {
    const { q, x, t } = tx;
    const [adj] = await q('SELECT * FROM dar_inv_adjustments WHERE id = :id AND company_id = :c FOR UPDATE', { id, c: ctx.companyId });
    if (!adj) throw new InventoryError('adjustment_not_found', 'Adjustment not found', { status: 404 });
    const today = todayIn();
    const request = { status: adj.status, expiresOn: String(adj.expires_on).slice(0, 10), requiredLevel: Number(adj.required_level) };
    if (adj.status === 'pending' && today > request.expiresOn) {
      await x("UPDATE dar_inv_adjustments SET status = 'expired', updated_at = NOW() WHERE id = :id", { id });
      return { adjustment: adjustmentView({ ...adj, status: 'expired' }), expired: true };
    }
    rules.checkApprovalDecision({ request, approverLevel: level, today });

    let movementId = null;
    if (decision === 'approve') {
      const item = await loadItem(tx, ctx, adj.item_id);
      const rows = await lockStock(tx, { companyId: ctx.companyId, itemId: adj.item_id, warehouseId: adj.warehouse_id });
      const signed = adj.direction === 'increase' ? 1n : -1n;
      const applied = await applyDelta(tx, rows, {
        companyId: ctx.companyId, itemId: adj.item_id, warehouseId: adj.warehouse_id, batchId: adj.batch_id === null ? null : Number(adj.batch_id),
        status: adj.stock_status, delta: signed * toUnits(adj.quantity), type: 'adjustment', reasonCode: adj.reason_code, notes: adj.notes,
        adjustmentId: Number(adj.id), occurredAt: new Date(), userId: ctx.userId,
      });
      movementId = applied.movementId;
      await audit(t, ctx, { action: 'inventory_adjustment_posted', resourceType: 'inventory_adjustment', resourceId: id, description: `approved ${adj.direction} ${adj.quantity} of ${item.sku}`, newValues: { movementId } });
    }
    await x('INSERT INTO dar_inv_adjustment_decisions (adjustment_id, approver_id, approver_level, decision, note, step_up_verified, created_at) VALUES (:a,:u,:l,:d,:n,:s,NOW())', { a: id, u: ctx.userId, l: level, d: decision, n: note || null, s: decision === 'approve' ? 1 : 0 });
    await x('UPDATE dar_inv_adjustments SET status = :s, decided_by = :u, decided_at = NOW(), decision_note = :n, movement_id = :m, updated_at = NOW() WHERE id = :id', { s: decision === 'approve' ? 'approved' : 'rejected', u: ctx.userId, n: note || null, m: movementId, id });
    if (decision === 'reject') await audit(t, ctx, { action: 'inventory_adjustment_rejected', resourceType: 'inventory_adjustment', resourceId: id, description: 'adjustment rejected' });
    const [row] = await q('SELECT * FROM dar_inv_adjustments WHERE id = :id', { id });
    return { adjustment: adjustmentView(row), expired: false };
  });
};

// ─── Transfers ───────────────────────────────────────────────────────────────

const transferView = (r, lines = []) => ({
  id: Number(r.id), uuid: r.uuid, fromWarehouseId: r.from_warehouse_id, toWarehouseId: r.to_warehouse_id, status: r.status,
  dispatchedBy: r.dispatched_by, dispatchedAt: r.dispatched_at, closedAt: r.closed_at, notes: r.notes,
  lines: lines.map((l) => ({ id: Number(l.id), itemId: l.item_id, batchId: l.batch_id === null ? null : Number(l.batch_id), dispatched: String(l.dispatched), received: String(l.received), discrepancy: String(l.discrepancy), closed: Boolean(l.closed) })),
});

const dispatchTransfer = (ctx, input) =>
  inTransaction(async (tx) => {
    const { q, x, t } = tx;
    const replay = await findReplay(tx, ctx, 'dar_inv_transfers', 'dispatched_by', input.clientTxnId);
    if (replay) {
      const lines = await q('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id = :id ORDER BY id', { id: replay.id });
      return { replayed: true, transfer: transferView(replay, lines) };
    }
    const lines = rules.validateTransferDispatch(input);
    await loadWarehouse(tx, ctx, input.fromWarehouseId);
    await loadWarehouse(tx, ctx, input.toWarehouseId);
    const [tid] = await x(
      "INSERT INTO dar_inv_transfers (uuid, company_id, from_warehouse_id, to_warehouse_id, status, dispatched_by, dispatched_at, notes, client_txn_id, created_at, updated_at) VALUES (:uuid,:c,:f,:to,'dispatched',:u,NOW(),:n,:t,NOW(),NOW())",
      { uuid: crypto.randomUUID(), c: ctx.companyId, f: input.fromWarehouseId, to: input.toWarehouseId, u: ctx.userId, n: input.notes || null, t: input.clientTxnId || null }
    );
    // Lock in a fixed order across lines so two transfers over the same items cannot deadlock each other.
    const ordered = [...lines].sort((a, b) => String(a.itemId).localeCompare(String(b.itemId)));
    for (const line of ordered) {
      const item = await loadItem(tx, ctx, line.itemId);
      const batch = await resolveBatch(tx, ctx, item, { batchId: line.batchId }, 'issue');
      const rows = await lockStock(tx, { companyId: ctx.companyId, itemId: item.id, warehouseId: input.fromWarehouseId });
      const batches = await batchView(tx, rows);
      const view = batch ? batches.find((b) => b.id === batch.id) || { id: batch.id, expiryDate: batch.expiryDate, available: 0n } : null;
      const available = rows.filter((r) => r.batch_id === null && r.status === 'available').reduce((s, r) => s + r.units, 0n);
      // Dispatch obeys the same rules as an issue: no negative stock, no expired batch, FEFO reason.
      const plan = rules.planMovement({ type: 'issue', quantity: fromUnits(line.units), fefoReason: line.fefoReason }, {
        item, batch: batch ? { id: batch.id, expiryDate: batch.expiryDate, available: view.available } : null, batches, available, today: todayIn(),
      });
      await applyDelta(tx, rows, {
        companyId: ctx.companyId, itemId: item.id, warehouseId: input.fromWarehouseId, batchId: plan.batchId, status: 'available', delta: plan.delta,
        type: 'transfer_out', fefoDeviation: plan.fefoDeviation, fefoReason: line.fefoReason, transferId: Number(tid), occurredAt: new Date(), userId: ctx.userId,
      });
      await x('INSERT INTO dar_inv_transfer_lines (transfer_id, item_id, batch_id, dispatched, received, discrepancy, closed) VALUES (:t,:i,:b,:d,0,0,0)', { t: tid, i: item.id, b: plan.batchId, d: fromUnits(line.units) });
    }
    await audit(t, ctx, { action: 'inventory_transfer_dispatched', resourceType: 'inventory_transfer', resourceId: tid, description: `dispatched ${lines.length} line(s)` });
    const [row] = await q('SELECT * FROM dar_inv_transfers WHERE id = :id', { id: tid });
    const saved = await q('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id = :id ORDER BY id', { id: tid });
    return { replayed: false, transfer: transferView(row, saved) };
  });

const loadTransferLocked = async ({ q }, ctx, id) => {
  const [tr] = await q('SELECT * FROM dar_inv_transfers WHERE id = :id AND company_id = :c FOR UPDATE', { id, c: ctx.companyId });
  if (!tr) throw new InventoryError('transfer_not_found', 'Transfer not found', { status: 404 });
  const lines = await q('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id = :id ORDER BY id FOR UPDATE', { id });
  return { tr, lines };
};

const receiveTransfer = (ctx, { id, receipts, closeWithDiscrepancy = false }) =>
  inTransaction(async (tx) => {
    const { q, x, t } = tx;
    const { tr, lines } = await loadTransferLocked(tx, ctx, id);
    const plan = rules.planTransferReceive({
      transfer: { dispatchedBy: tr.dispatched_by, status: tr.status },
      lines: lines.map((l) => ({ id: Number(l.id), dispatched: toUnits(l.dispatched), received: toUnits(l.received), closed: Boolean(l.closed) })),
      receipts: (receipts || []).map((r) => ({ lineId: Number(r.lineId), quantity: r.quantity })),
      receiverId: ctx.userId, closeWithDiscrepancy,
    });
    await loadWarehouse(tx, ctx, tr.to_warehouse_id);
    for (const move of plan.moves) {
      const line = lines.find((l) => Number(l.id) === move.lineId);
      const rows = await lockStock(tx, { companyId: ctx.companyId, itemId: line.item_id, warehouseId: tr.to_warehouse_id });
      await applyDelta(tx, rows, {
        companyId: ctx.companyId, itemId: line.item_id, warehouseId: tr.to_warehouse_id, batchId: line.batch_id === null ? null : Number(line.batch_id),
        status: 'available', delta: move.delta, type: 'transfer_in', transferId: Number(tr.id), occurredAt: new Date(), userId: ctx.userId,
      });
    }
    for (const l of plan.lines) {
      await x('UPDATE dar_inv_transfer_lines SET received = :r, discrepancy = :d, closed = :c WHERE id = :id', { r: fromUnits(l.received), d: fromUnits(l.discrepancy), c: l.closed ? 1 : 0, id: l.lineId });
    }
    await x('UPDATE dar_inv_transfers SET status = :s, closed_at = :ca, updated_at = NOW() WHERE id = :id', { s: plan.status, ca: plan.status === 'partially_received' ? null : new Date(), id });
    await audit(t, ctx, { action: 'inventory_transfer_received', resourceType: 'inventory_transfer', resourceId: id, description: `received, now ${plan.status}`, newValues: { discrepancies: plan.discrepancies.map((d) => ({ lineId: d.lineId, qty: fromUnits(d.discrepancy) })) } });
    const [row] = await q('SELECT * FROM dar_inv_transfers WHERE id = :id', { id });
    const saved = await q('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id = :id ORDER BY id', { id });
    return { transfer: transferView(row, saved) };
  });

const cancelTransfer = (ctx, { id }) =>
  inTransaction(async (tx) => {
    const { q, x, t } = tx;
    const { tr, lines } = await loadTransferLocked(tx, ctx, id);
    // Only the dispatcher or someone who can transfer may cancel; the route already requires inventory:transfer.
    const plan = rules.planTransferCancel({
      transfer: { status: tr.status },
      lines: lines.map((l) => ({ id: Number(l.id), dispatched: toUnits(l.dispatched), received: toUnits(l.received) })),
    });
    for (const back of plan.returns) {
      const line = lines.find((l) => Number(l.id) === back.lineId);
      const rows = await lockStock(tx, { companyId: ctx.companyId, itemId: line.item_id, warehouseId: tr.from_warehouse_id });
      await applyDelta(tx, rows, {
        companyId: ctx.companyId, itemId: line.item_id, warehouseId: tr.from_warehouse_id, batchId: line.batch_id === null ? null : Number(line.batch_id),
        status: 'available', delta: back.delta, type: 'transfer_cancel', transferId: Number(tr.id), occurredAt: new Date(), userId: ctx.userId,
      });
    }
    await x("UPDATE dar_inv_transfers SET status = 'cancelled', closed_at = NOW(), updated_at = NOW() WHERE id = :id", { id });
    await audit(t, ctx, { action: 'inventory_transfer_cancelled', resourceType: 'inventory_transfer', resourceId: id, description: 'transfer cancelled, stock returned to the source' });
    const [row] = await q('SELECT * FROM dar_inv_transfers WHERE id = :id', { id });
    const saved = await q('SELECT * FROM dar_inv_transfer_lines WHERE transfer_id = :id ORDER BY id', { id });
    return { transfer: transferView(row, saved) };
  });

module.exports = {
  postMovement: postMovementIdempotent, requestAdjustment, decideAdjustment, dispatchTransfer, receiveTransfer, cancelTransfer,
  movementView, adjustmentView, transferView, approverLevelOf, occurredAtOf, audit,
};
