/**
 * Request schemas for the inventory API (snake_case on the wire). Quantities are accepted as text or a
 * number and handed to the exact-decimal parser UNCHANGED; Joi never converts them to floats.
 */
const Joi = require('joi');
const { MOVEMENT_TYPES, STOCK_STATUSES, ADJUSTMENT_DIRECTIONS, ADJUSTMENT_REASONS } = require('./rules');

const check = (schema, data) => {
  const { error, value } = schema.validate(data || {}, { abortEarly: false, stripUnknown: true, convert: false });
  if (!error) return { value, errors: [] };
  return { value: null, errors: error.details.map((d) => ({ field: d.path.join('.'), message: d.message.replace(/["']/g, '') })) };
};

const uuid = Joi.string().guid({ version: ['uuidv4', 'uuidv1', 'uuidv5'] });
const quantity = Joi.alternatives(Joi.string().trim().max(40), Joi.number()).required();
const clientTxnId = Joi.string().pattern(/^[A-Za-z0-9_-]{8,64}$/).messages({ 'string.pattern.base': 'client_txn_id must be 8 to 64 letters, digits, - or _' });
const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const text = (max) => Joi.string().trim().max(max).allow('', null);

const movement = Joi.object({
  item_id: uuid.required(),
  warehouse_id: uuid.required(),
  type: Joi.string().valid(...MOVEMENT_TYPES).required(),
  quantity,
  batch_id: Joi.number().integer().positive().allow(null),
  batch_number: text(100),
  expiry_date: day.allow(null),
  status: Joi.string().valid(...STOCK_STATUSES),
  reason_code: text(50),
  fefo_reason: text(500),
  notes: text(1000),
  reference_type: text(50),
  reference_id: text(64),
  occurred_at: Joi.string().isoDate(),
  client_txn_id: clientTxnId,
});

const adjustment = Joi.object({
  item_id: uuid.required(),
  warehouse_id: uuid.required(),
  batch_id: Joi.number().integer().positive().allow(null),
  stock_status: Joi.string().valid(...STOCK_STATUSES),
  direction: Joi.string().valid(...ADJUSTMENT_DIRECTIONS).required(),
  quantity,
  reason_code: Joi.string().valid(...ADJUSTMENT_REASONS).required(),
  notes: text(1000),
  client_txn_id: clientTxnId,
});

const decision = Joi.object({
  decision: Joi.string().valid('approve', 'reject').required(),
  note: text(1000),
  step_up_code: Joi.string().pattern(/^\d{6}$/).messages({ 'string.pattern.base': 'step_up_code must be 6 digits' }),
});

const transfer = Joi.object({
  from_warehouse_id: uuid.required(),
  to_warehouse_id: uuid.required(),
  notes: text(1000),
  client_txn_id: clientTxnId,
  lines: Joi.array().min(1).max(100).items(Joi.object({
    item_id: uuid.required(),
    batch_id: Joi.number().integer().positive().allow(null),
    quantity,
    fefo_reason: text(500),
  })).required(),
});

const receive = Joi.object({
  close_with_discrepancy: Joi.boolean(),
  receipts: Joi.array().min(1).max(100).items(Joi.object({ line_id: Joi.number().integer().positive().required(), quantity })).required(),
});

// The owner's explicit discard of an unsent or failed movement (X-3): only the audit trail is written server-side.
const discard = Joi.object({
  client_txn_id: clientTxnId.required(),
  kind: Joi.string().valid('movement', 'adjustment', 'transfer', 'lotUse').required(),
  reason: Joi.string().trim().min(3).max(500).required(),
  summary: text(500),
});

const lotId = Joi.number().integer().positive().required();
const lotChange = Joi.object({
  lot_id: lotId, item_id: uuid.required(), quantity, reason_code: text(50), notes: text(1000),
  reference_type: text(50), reference_id: text(64), occurred_at: Joi.string().isoDate(), client_txn_id: clientTxnId,
});
const stockRequest = Joi.object({ lot_id: lotId, item_id: uuid.required(), quantity, note: text(1000), client_txn_id: clientTxnId });
const requestDecision = Joi.object({
  decision: Joi.string().valid('approve', 'reject').required(),
  approved_quantity: Joi.alternatives(Joi.string().trim().max(40), Joi.number()),
  source_warehouse_id: uuid,
  note: text(1000),
});

module.exports = { check, schemas: { movement, adjustment, decision, transfer, receive, discard, lotChange, stockRequest, requestDecision } };
