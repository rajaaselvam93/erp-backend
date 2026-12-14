/**
 * Shared SQL for dashboards and reports. All figures are computed here, on the
 * server, from governed data — the client never supplies a metric (BRD Annex B
 * §12: no manual override of computed metrics).
 *
 * Counted records are those in the approval pipeline (COUNTED_STATUSES): drafts
 * have not been submitted and rejections are not valid work.
 */
const { QueryTypes } = require('sequelize');
const { sequelize } = require('./models');
const { COUNTED_STATUSES, RULES } = require('./constants');
const { httpError } = require('./helpers');

const query = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

const asNumber = (value) => (value === null || value === undefined ? 0 : Number(value));
const round2 = (value) => Math.round(value * 100) / 100;
/** a / b rounded to 2 dp, or null when b is zero (no meaningful ratio). */
const ratio = (a, b) => (Number(b) > 0 ? round2(Number(a) / Number(b)) : null);

const parseId = (value, name) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw httpError(422, `Valid ${name} required`);
  return parsed;
};

/** Reads and validates the common location filters from a query string. */
const locationFilters = (q) => ({
  plantationId: parseId(q.plantation_id, 'plantation_id'),
  blockId: parseId(q.block_id, 'block_id'),
  lotId: parseId(q.lot_id, 'lot_id'),
});

// activity / harvest → lot → block → district → plantation
const joins = (alias, table) => `
  FROM ${table} ${alias}
  JOIN dar_lots l ON l.id = ${alias}.lot_id
  JOIN dar_blocks b ON b.id = l.block_id
  JOIN dar_districts d ON d.id = b.district_id
  JOIN dar_plantations p ON p.id = d.plantation_id`;

const FROM_ACTIVITY = joins('a', 'dar_activities');
const FROM_HARVEST = joins('h', 'dar_harvests');

/**
 * WHERE fragments shared by every query: soft-delete, counted statuses, tenant
 * and location filters. `alias` is the transaction table's alias (a / h).
 */
const baseWhere = (req, filters, alias) => {
  const parts = [`${alias}.deleted_at IS NULL`, `${alias}.approval_status IN (:statuses)`];
  const replacements = { statuses: COUNTED_STATUSES, offset: RULES.utcOffsetMinutes };
  if (req.companyId) {
    // Own company's rows plus shared (company-less) rows — see helpers.scope.
    parts.push(`(${alias}.company_id = :companyId OR ${alias}.company_id IS NULL)`);
    replacements.companyId = req.companyId;
  }
  if (filters.plantationId) { parts.push('p.id = :plantationId'); replacements.plantationId = filters.plantationId; }
  if (filters.blockId) { parts.push('b.id = :blockId'); replacements.blockId = filters.blockId; }
  if (filters.lotId) { parts.push('l.id = :lotId'); replacements.lotId = filters.lotId; }
  return { where: parts.join(' AND '), replacements };
};

/** Activity timestamps are UTC instants: filter on the half-open UTC range. */
const activityWindow = (range) => ({
  sql: 'a.date_time >= :startUtc AND a.date_time < :endUtc',
  replacements: { startUtc: range.startUtc, endUtc: range.endUtc },
});

/** Harvest dates are calendar dates already in business time. */
const harvestWindow = (range) => ({
  sql: 'h.harvest_date BETWEEN :startDate AND :endDate',
  replacements: { startDate: range.startDate, endDate: range.endDate },
});

module.exports = {
  query,
  asNumber,
  round2,
  ratio,
  parseId,
  locationFilters,
  FROM_ACTIVITY,
  FROM_HARVEST,
  baseWhere,
  activityWindow,
  harvestWindow,
};
