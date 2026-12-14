/**
 * Inventory business rules as PURE functions: no database, no clock, no I/O.
 * The posting service feeds them locked rows and the plantation's "today"; they return what to
 * write or throw an InventoryError. Keeping them pure is what lets every rule be tested exactly.
 *
 * Only CONFIRMED rules are encoded here (recovered inventory plan, series A/B/C, roadmap INV-*):
 *   - stock never goes negative (C4)                       - no issue on the expiry day (C2)
 *   - FEFO deviation needs a written reason (C3)           - blind returns need a reason (B3)
 *   - every adjustment needs level 2 until thresholds exist (A5), requests expire after 7 days (C9)
 *   - a transfer's dispatcher cannot be its receiver (C5)  - quarantined stock cannot be issued
 * Money (costing, valuation) is deliberately absent: it waits on INV-F1..F3.
 */
const { toUnits } = require('./quantity');
const { InventoryError } = require('./errors');

const STOCK_STATUSES = Object.freeze(['available', 'quarantine']);
const MOVEMENT_TYPES = Object.freeze(['receipt', 'issue', 'return']);
const ADJUSTMENT_DIRECTIONS = Object.freeze(['increase', 'decrease']);
const ADJUSTMENT_REASONS = Object.freeze(['count_correction', 'damaged', 'expired', 'lost', 'found', 'other']);
const APPROVAL_VALID_DAYS = 7;

const need = (cond, code, message, extra) => {
  if (!cond) throw new InventoryError(code, message, extra);
};
const hasText = (s) => typeof s === 'string' && s.trim().length > 0;

const positiveUnits = (value, label = 'Quantity') => {
  let units;
  try {
    units = toUnits(value);
  } catch (e) {
    throw new InventoryError('invalid_quantity', `${label}: ${e.message}`);
  }
  need(units > 0n, 'invalid_quantity', `${label} must be greater than zero`);
  return units;
};

/** Expiry date (YYYY-MM-DD) blocks issue ON that day and after. `today` is the plantation's calendar day. */
const isBlockedByExpiry = (expiryDate, today) => Boolean(expiryDate) && expiryDate <= today;

/** First-expiry-first-out order among batches that could be issued from today. No expiry sorts last. */
const fefoCandidates = (batches, today) =>
  batches
    .filter((b) => b.available > 0n && !isBlockedByExpiry(b.expiryDate, today))
    .sort((a, b) => {
      if (a.expiryDate && b.expiryDate) return a.expiryDate < b.expiryDate ? -1 : a.expiryDate > b.expiryDate ? 1 : a.id - b.id;
      if (a.expiryDate) return -1;
      if (b.expiryDate) return 1;
      return a.id - b.id;
    });

/**
 * Plans ONE stock movement.
 *   req   : { type, quantity, batchId?, status?, reasonCode?, fefoReason?, notes? }
 *   ctx   : { item:{tracksBatches, tracksExpiry, isActive}, batch?:{id, expiryDate, available, quarantined},
 *             batches:[{id, expiryDate, available}], today }
 * Returns { type, delta (signed BigInt units), batchId, status, fefoDeviation }.
 */
const planMovement = (req, ctx) => {
  const { item, today } = ctx;
  need(MOVEMENT_TYPES.includes(req.type), 'invalid_type', `Movement type must be one of ${MOVEMENT_TYPES.join(', ')}`);
  need(item && item.isActive !== false, 'item_inactive', 'This item is not active');
  const qty = positiveUnits(req.quantity);
  const status = req.status || 'available';
  need(STOCK_STATUSES.includes(status), 'invalid_status', `Stock status must be one of ${STOCK_STATUSES.join(', ')}`);

  const batch = ctx.batch || null;
  if (item.tracksBatches) {
    need(batch && batch.id !== undefined, 'batch_required', 'This item is tracked by batch: choose a batch');
  } else {
    need(!batch, 'batch_not_allowed', 'This item is not tracked by batch');
  }
  if (item.tracksBatches && item.tracksExpiry && req.type !== 'issue') {
    need(batch.expiryDate, 'expiry_required', 'This item expires: the batch needs an expiry date');
  }

  if (req.type === 'receipt') {
    return { type: 'receipt', delta: qty, batchId: batch ? batch.id : null, status, fefoDeviation: false };
  }

  if (req.type === 'return') {
    need(hasText(req.reasonCode), 'reason_required', 'A return needs a reason');
    return { type: 'return', delta: qty, batchId: batch ? batch.id : null, status, fefoDeviation: false };
  }

  // issue
  need(status === 'available', 'not_issuable', 'Only available stock can be issued');
  if (batch) need(!isBlockedByExpiry(batch.expiryDate, today), 'batch_expired', 'This batch is expired and cannot be issued');
  const onHand = batch ? batch.available : ctx.available;
  need(typeof onHand === 'bigint', 'internal', 'Stock on hand was not provided');
  need(qty <= onHand, 'insufficient_stock', 'Not enough stock', { details: [{ onHand: onHand.toString(), requested: qty.toString() }] });

  let fefoDeviation = false;
  if (batch && item.tracksExpiry) {
    const first = fefoCandidates(ctx.batches || [], today)[0];
    if (first && first.id !== batch.id && !(first.expiryDate === batch.expiryDate)) {
      fefoDeviation = true;
      need(hasText(req.fefoReason), 'fefo_reason_required', 'An earlier-expiring batch exists: give a reason for choosing this one');
    }
  }
  return { type: 'issue', delta: -qty, batchId: batch ? batch.id : null, status, fefoDeviation };
};

// ─── Adjustments ─────────────────────────────────────────────────────────────

/**
 * Approval level an adjustment needs. Level 2 for EVERY adjustment until management sets the
 * thresholds T1/T0 (INV-F5). `thresholds` stays null until then; anything else is refused so a
 * half-configured value cannot silently lower the bar.
 */
const requiredApprovalLevel = (_adjustment, thresholds = null) => {
  need(thresholds === null, 'thresholds_not_supported', 'Approval thresholds are not approved yet', { status: 500 });
  return 2;
};

const validateAdjustmentRequest = (req) => {
  need(ADJUSTMENT_DIRECTIONS.includes(req.direction), 'invalid_direction', 'Direction must be increase or decrease');
  need(ADJUSTMENT_REASONS.includes(req.reasonCode), 'invalid_reason', `Reason must be one of ${ADJUSTMENT_REASONS.join(', ')}`);
  need(hasText(req.notes) || req.reasonCode !== 'other', 'notes_required', 'Explain the adjustment');
  return { quantity: positiveUnits(req.quantity), signed: req.direction === 'increase' ? 1n : -1n };
};

/** 'YYYY-MM-DD' of the expiry of a request created on `createdDay`. */
const approvalExpiryDay = (createdDay) => {
  const [y, m, d] = createdDay.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + APPROVAL_VALID_DAYS));
  return t.toISOString().slice(0, 10);
};

/** Is the approver allowed, and is the request still decidable? Throws otherwise. */
const checkApprovalDecision = ({ request, approverLevel, today }) => {
  need(request.status === 'pending', 'not_pending', `This request is already ${request.status}`, { status: 409 });
  need(today <= request.expiresOn, 'request_expired', 'This request has expired and can no longer be approved', { status: 409 });
  need(approverLevel >= request.requiredLevel, 'approval_level_too_low', `This request needs level ${request.requiredLevel} approval`, { status: 403 });
};

// ─── Transfers ───────────────────────────────────────────────────────────────

const validateTransferDispatch = ({ fromWarehouseId, toWarehouseId, lines }) => {
  need(fromWarehouseId && toWarehouseId && String(fromWarehouseId) !== String(toWarehouseId), 'same_warehouse', 'Choose two different warehouses');
  need(Array.isArray(lines) && lines.length > 0, 'no_lines', 'Add at least one line');
  const seen = new Set();
  return lines.map((l, i) => {
    const key = `${l.itemId}:${l.batchId ?? ''}`;
    need(!seen.has(key), 'duplicate_line', `Line ${i + 1} repeats an item and batch already listed`);
    seen.add(key);
    return { ...l, units: positiveUnits(l.quantity, `Line ${i + 1} quantity`) };
  });
};

/**
 * Plans receiving against a dispatched transfer.
 *   transfer: { dispatchedBy, status }, lines: [{id, dispatched, received, closed}]
 *   receipts: [{lineId, quantity}]  (what the receiver counted now)
 * A receiver cannot be the dispatcher. A line cannot receive more than what is still in transit.
 */
const planTransferReceive = ({ transfer, lines, receipts, receiverId, closeWithDiscrepancy = false }) => {
  need(String(receiverId) !== String(transfer.dispatchedBy), 'same_person', 'The person who dispatched a transfer cannot receive it', { status: 403 });
  need(['dispatched', 'partially_received'].includes(transfer.status), 'not_receivable', `A ${transfer.status} transfer cannot be received`, { status: 409 });
  need(Array.isArray(receipts) && receipts.length > 0, 'no_receipts', 'Nothing was received');
  const byId = new Map(lines.map((l) => [String(l.id), l]));
  const seen = new Set();
  const moves = receipts.map((r) => {
    const line = byId.get(String(r.lineId));
    need(line, 'unknown_line', `Line ${r.lineId} is not part of this transfer`);
    need(!seen.has(String(r.lineId)), 'duplicate_line', `Line ${r.lineId} is listed twice`);
    seen.add(String(r.lineId));
    need(!line.closed, 'line_closed', `Line ${r.lineId} is already closed`, { status: 409 });
    const qty = positiveUnits(r.quantity, 'Received quantity');
    const inTransit = line.dispatched - line.received;
    need(qty <= inTransit, 'over_receipt', 'More received than was dispatched', { details: [{ lineId: r.lineId, inTransit: inTransit.toString() }] });
    return { lineId: line.id, delta: qty };
  });

  const received = new Map(moves.map((m) => [String(m.lineId), m.delta]));
  const after = lines.map((l) => {
    const got = l.received + (received.get(String(l.id)) || 0n);
    const remaining = l.dispatched - got;
    const closed = l.closed || remaining === 0n || closeWithDiscrepancy;
    return { lineId: l.id, received: got, remaining, closed, discrepancy: closed && remaining > 0n ? remaining : 0n };
  });
  const allClosed = after.every((l) => l.closed);
  const anyDiscrepancy = after.some((l) => l.discrepancy > 0n);
  const status = !allClosed ? 'partially_received' : anyDiscrepancy ? 'received_with_discrepancy' : 'received';
  return { moves, lines: after, status, discrepancies: after.filter((l) => l.discrepancy > 0n) };
};

const planTransferCancel = ({ transfer, lines }) => {
  need(['dispatched'].includes(transfer.status), 'not_cancellable', 'Only a transfer with nothing received can be cancelled', { status: 409 });
  need(lines.every((l) => l.received === 0n), 'already_received', 'Part of this transfer was already received', { status: 409 });
  return { returns: lines.map((l) => ({ lineId: l.id, delta: l.dispatched })) };
};

module.exports = {
  STOCK_STATUSES,
  MOVEMENT_TYPES,
  ADJUSTMENT_DIRECTIONS,
  ADJUSTMENT_REASONS,
  APPROVAL_VALID_DAYS,
  isBlockedByExpiry,
  fefoCandidates,
  planMovement,
  requiredApprovalLevel,
  validateAdjustmentRequest,
  approvalExpiryDay,
  checkApprovalDecision,
  validateTransferDispatch,
  planTransferReceive,
  planTransferCancel,
};
