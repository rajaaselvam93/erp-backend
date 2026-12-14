/**
 * System-generated reports (BRD 4.5 / Annex B §8). Every figure is computed on
 * the server from governed lot data; derived metrics follow Annex B §4.3:
 *
 *   yield per hectare   = total_weight / lot total_area_hectares
 *   labor productivity  = quantity / labor_count
 *   activity efficiency = area_covered / duration
 *
 * Each report returns JSON by default, or a download with ?format=csv|xlsx.
 * (The mobile app currently builds its own reports locally and does not call
 * these; they serve the web portal, BI and audit use.)
 */
const XLSX = require('xlsx');
const {
  query,
  asNumber,
  round2,
  ratio,
  locationFilters,
  FROM_ACTIVITY,
  FROM_HARVEST,
  baseWhere,
  activityWindow,
  harvestWindow,
} = require('../analytics');
const { COUNTED_STATUSES, RULES } = require('../constants');
const { toCsv } = require('../csv');
const time = require('../time');
const { ok, httpError, iso } = require('../helpers');

// ─── Query parsing ───────────────────────────────────────────────────────────

/** from/to default to the last 30 days; the span is capped. */
const parseRange = (q) => {
  const to = q.to || time.today();
  const from = q.from || time.addDays(to, -29);
  if (!time.isValidDate(from)) throw httpError(422, 'Valid from date required (YYYY-MM-DD)');
  if (!time.isValidDate(to)) throw httpError(422, 'Valid to date required (YYYY-MM-DD)');
  if (from > to) throw httpError(422, 'from must not be after to');
  if (time.daysBetween(from, to) + 1 > RULES.reportMaxDays) {
    throw httpError(422, `Date range cannot exceed ${RULES.reportMaxDays} days`);
  }
  return time.rangeFor(from, to);
};

// ─── Output ──────────────────────────────────────────────────────────────────

const FORMATS = ['json', 'csv', 'xlsx'];

const send = (res, { name, columns, rows, summary, meta }, format) => {
  if (!FORMATS.includes(format)) throw httpError(422, `format must be one of: ${FORMATS.join(', ')}`);
  if (format === 'json') return ok(res, { report: name, ...meta, summary, columns, rows });

  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `${name}-${stamp}.${format}`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    return res.status(200).send(`﻿${toCsv(columns, rows)}`);
  }
  // xlsx: strings are written as text cells, never formulas, so no escaping is needed.
  const sheet = XLSX.utils.aoa_to_sheet([
    columns.map((c) => c.label),
    ...rows.map((r) => columns.map((c) => (r[c.key] === undefined ? null : r[c.key]))),
  ]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, name.slice(0, 31));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  return res.status(200).send(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
};

const col = (key, label) => ({ key, label });

// ─── Daily DAR (8.1) ─────────────────────────────────────────────────────────

const dailyDar = async (req, res) => {
  const day = req.query.date || time.today();
  if (!time.isValidDate(day)) throw httpError(422, 'Valid date required (YYYY-MM-DD)');
  const filters = locationFilters(req.query);
  const range = time.rangeFor(day, day);
  const win = activityWindow(range);
  const base = baseWhere(req, filters, 'a');

  const data = await query(
    `SELECT p.plantation_name, d.district_name, b.block_name, l.lot_code, l.lot_name,
            a.activity_category, a.activity_type, COUNT(*) AS activities,
            SUM(a.area_covered) AS area_covered, SUM(a.quantity) AS output,
            SUM(a.labor_count) AS labor_count, SUM(a.duration_hours) AS duration_hours
     ${FROM_ACTIVITY} WHERE ${base.where} AND ${win.sql}
     GROUP BY p.id, p.plantation_name, d.id, d.district_name, b.id, b.block_name, l.id, l.lot_code,
              l.lot_name, a.activity_category, a.activity_type
     ORDER BY p.plantation_name, d.district_name, b.block_name, l.lot_code, a.activity_type`,
    { ...base.replacements, ...win.replacements }
  );

  const rows = data.map((r) => ({
    date: day,
    plantation: r.plantation_name,
    district: r.district_name,
    block: r.block_name,
    lot: r.lot_code,
    activity_category: r.activity_category,
    activity_type: r.activity_type,
    activities: asNumber(r.activities),
    area_covered_ha: round2(asNumber(r.area_covered)),
    output: round2(asNumber(r.output)),
    labor_count: asNumber(r.labor_count),
    duration_hours: round2(asNumber(r.duration_hours)),
  }));
  const sum = (key) => round2(rows.reduce((t, r) => t + r[key], 0));

  return send(
    res,
    {
      name: 'daily-dar',
      meta: { date: day },
      summary: {
        activities: sum('activities'),
        area_covered_ha: sum('area_covered_ha'),
        output: sum('output'),
        labor_count: sum('labor_count'),
      },
      columns: [
        col('date', 'Date'), col('plantation', 'Plantation'), col('district', 'District'),
        col('block', 'Block'), col('lot', 'Lot'), col('activity_category', 'Category'),
        col('activity_type', 'Activity'), col('activities', 'Activities'),
        col('area_covered_ha', 'Area covered (ha)'), col('output', 'Output'),
        col('labor_count', 'Labor count'), col('duration_hours', 'Duration (h)'),
      ],
      rows,
    },
    req.query.format || 'json'
  );
};

// ─── Productivity (8.2) ──────────────────────────────────────────────────────

const productivity = async (req, res) => {
  const range = parseRange(req.query);
  const filters = locationFilters(req.query);

  const lotWhere = ['l.deleted_at IS NULL'];
  const repl = {
    statuses: COUNTED_STATUSES,
    startUtc: range.startUtc,
    endUtc: range.endUtc,
    startDate: range.startDate,
    endDate: range.endDate,
  };
  if (req.companyId) {
    lotWhere.push('(l.company_id = :companyId OR l.company_id IS NULL)');
    repl.companyId = req.companyId;
  }
  if (filters.plantationId) { lotWhere.push('p.id = :plantationId'); repl.plantationId = filters.plantationId; }
  if (filters.blockId) { lotWhere.push('b.id = :blockId'); repl.blockId = filters.blockId; }
  if (filters.lotId) { lotWhere.push('l.id = :lotId'); repl.lotId = filters.lotId; }

  const data = await query(
    `SELECT l.lot_code, l.lot_name, b.block_name, d.district_name, p.plantation_name,
            l.total_area_hectares AS area_ha,
            h.total_weight, ac.area_covered, ac.quantity, ac.labor_count, ac.duration_hours
     FROM dar_lots l
     JOIN dar_blocks b ON b.id = l.block_id
     JOIN dar_districts d ON d.id = b.district_id
     JOIN dar_plantations p ON p.id = d.plantation_id
     LEFT JOIN (
       SELECT lot_id, SUM(total_weight) AS total_weight FROM dar_harvests
       WHERE deleted_at IS NULL AND approval_status IN (:statuses) AND harvest_date BETWEEN :startDate AND :endDate
       GROUP BY lot_id) h ON h.lot_id = l.id
     LEFT JOIN (
       SELECT lot_id, SUM(area_covered) AS area_covered, SUM(quantity) AS quantity,
              SUM(labor_count) AS labor_count, SUM(duration_hours) AS duration_hours
       FROM dar_activities
       WHERE deleted_at IS NULL AND approval_status IN (:statuses) AND date_time >= :startUtc AND date_time < :endUtc
       GROUP BY lot_id) ac ON ac.lot_id = l.id
     WHERE ${lotWhere.join(' AND ')} AND (h.lot_id IS NOT NULL OR ac.lot_id IS NOT NULL)
     ORDER BY p.plantation_name, b.block_name, l.lot_code`,
    repl
  );

  const rows = data.map((r) => ({
    plantation: r.plantation_name,
    block: r.block_name,
    lot: r.lot_code,
    lot_area_ha: round2(asNumber(r.area_ha)),
    total_weight_kg: round2(asNumber(r.total_weight)),
    yield_per_ha: ratio(r.total_weight, r.area_ha),
    area_covered_ha: round2(asNumber(r.area_covered)),
    duration_hours: round2(asNumber(r.duration_hours)),
    activity_efficiency_ha_per_hour: ratio(r.area_covered, r.duration_hours),
    output: round2(asNumber(r.quantity)),
    labor_count: asNumber(r.labor_count),
    labor_productivity: ratio(r.quantity, r.labor_count),
  }));

  const totalWeight = rows.reduce((t, r) => t + r.total_weight_kg, 0);
  const harvestedArea = rows.filter((r) => r.total_weight_kg > 0).reduce((t, r) => t + r.lot_area_ha, 0);
  return send(
    res,
    {
      name: 'productivity',
      meta: { from: range.startDate, to: range.endDate },
      summary: { lots: rows.length, total_weight_kg: round2(totalWeight), yield_per_ha: ratio(totalWeight, harvestedArea) },
      columns: [
        col('plantation', 'Plantation'), col('block', 'Block'), col('lot', 'Lot'),
        col('lot_area_ha', 'Lot area (ha)'), col('total_weight_kg', 'Harvest weight (kg)'),
        col('yield_per_ha', 'Yield per ha (kg)'), col('area_covered_ha', 'Area covered (ha)'),
        col('duration_hours', 'Duration (h)'), col('activity_efficiency_ha_per_hour', 'Efficiency (ha/h)'),
        col('output', 'Output'), col('labor_count', 'Labor count'), col('labor_productivity', 'Labor productivity'),
      ],
      rows,
    },
    req.query.format || 'json'
  );
};

// ─── Harvest (8.3) ───────────────────────────────────────────────────────────

const harvest = async (req, res) => {
  const range = parseRange(req.query);
  const filters = locationFilters(req.query);
  const win = harvestWindow(range);
  const base = baseWhere(req, filters, 'h');

  const data = await query(
    `SELECT p.plantation_name, b.block_name, l.lot_code, COUNT(*) AS harvests,
            SUM(h.number_of_bunches) AS bunches, SUM(h.total_weight) AS weight,
            SUM(h.rejected_weight) AS rejected
     ${FROM_HARVEST} WHERE ${base.where} AND ${win.sql}
     GROUP BY p.id, p.plantation_name, b.id, b.block_name, l.id, l.lot_code
     ORDER BY p.plantation_name, b.block_name, l.lot_code`,
    { ...base.replacements, ...win.replacements }
  );

  const rows = data.map((r) => ({
    plantation: r.plantation_name,
    block: r.block_name,
    lot: r.lot_code,
    harvests: asNumber(r.harvests),
    total_bunches: asNumber(r.bunches),
    total_weight_kg: round2(asNumber(r.weight)),
    avg_weight_kg: ratio(r.weight, r.bunches),
    rejected_weight_kg: round2(asNumber(r.rejected)),
    rejection_rate_pct: ratio(asNumber(r.rejected) * 100, r.weight),
  }));
  const tw = rows.reduce((t, r) => t + r.total_weight_kg, 0);
  const tr = rows.reduce((t, r) => t + r.rejected_weight_kg, 0);
  const tb = rows.reduce((t, r) => t + r.total_bunches, 0);

  return send(
    res,
    {
      name: 'harvest',
      meta: { from: range.startDate, to: range.endDate },
      summary: {
        total_bunches: tb,
        total_weight_kg: round2(tw),
        avg_weight_kg: ratio(tw, tb),
        rejection_rate_pct: ratio(tr * 100, tw),
      },
      columns: [
        col('plantation', 'Plantation'), col('block', 'Block'), col('lot', 'Lot'),
        col('harvests', 'Harvests'), col('total_bunches', 'Total bunches'),
        col('total_weight_kg', 'Total weight (kg)'), col('avg_weight_kg', 'Avg weight (kg)'),
        col('rejected_weight_kg', 'Rejected (kg)'), col('rejection_rate_pct', 'Rejection rate (%)'),
      ],
      rows,
    },
    req.query.format || 'json'
  );
};

// ─── Labor efficiency ────────────────────────────────────────────────────────

const labor = async (req, res) => {
  const range = parseRange(req.query);
  const filters = locationFilters(req.query);
  const win = activityWindow(range);
  const base = baseWhere(req, filters, 'a');

  const data = await query(
    `SELECT p.plantation_name, d.district_name, b.block_name, COUNT(*) AS activities,
            SUM(a.labor_count) AS labor, SUM(a.duration_hours) AS hours,
            SUM(a.area_covered) AS area, SUM(a.quantity) AS quantity
     ${FROM_ACTIVITY} WHERE ${base.where} AND ${win.sql}
     GROUP BY p.id, p.plantation_name, d.id, d.district_name, b.id, b.block_name
     ORDER BY p.plantation_name, d.district_name, b.block_name`,
    { ...base.replacements, ...win.replacements }
  );

  const rows = data.map((r) => ({
    plantation: r.plantation_name,
    district: r.district_name,
    block: r.block_name,
    activities: asNumber(r.activities),
    labor_count: asNumber(r.labor),
    duration_hours: round2(asNumber(r.hours)),
    area_covered_ha: round2(asNumber(r.area)),
    output: round2(asNumber(r.quantity)),
    area_per_worker_ha: ratio(r.area, r.labor),
    output_per_worker: ratio(r.quantity, r.labor),
    area_per_hour_ha: ratio(r.area, r.hours),
  }));
  const tl = rows.reduce((t, r) => t + r.labor_count, 0);
  const ta = rows.reduce((t, r) => t + r.area_covered_ha, 0);
  const tq = rows.reduce((t, r) => t + r.output, 0);

  return send(
    res,
    {
      name: 'labor',
      meta: { from: range.startDate, to: range.endDate, generated_at: iso(new Date()) },
      summary: {
        labor_count: tl,
        area_per_worker_ha: ratio(ta, tl),
        output_per_worker: ratio(tq, tl),
      },
      columns: [
        col('plantation', 'Plantation'), col('district', 'District'), col('block', 'Block'),
        col('activities', 'Activities'), col('labor_count', 'Labor count'),
        col('duration_hours', 'Duration (h)'), col('area_covered_ha', 'Area covered (ha)'),
        col('output', 'Output'), col('area_per_worker_ha', 'Area per worker (ha)'),
        col('output_per_worker', 'Output per worker'), col('area_per_hour_ha', 'Area per hour (ha)'),
      ],
      rows,
    },
    req.query.format || 'json'
  );
};

module.exports = { dailyDar, productivity, harvest, labor };
