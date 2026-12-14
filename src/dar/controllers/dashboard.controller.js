/**
 * Executive and operational dashboards (BRD 4.6).
 *
 * The response keys are exactly what the mobile app's models read:
 *  - executive: snake_case throughout
 *  - operational: camelCase top-level keys, snake_case inside each item
 */
const { User } = require('../../models'); // the ERP User model (not the DAR models)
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
const { COUNTED_STATUSES, CATEGORY_LABELS, RULES } = require('../constants');
const time = require('../time');
const { ok, httpError, iso } = require('../helpers');

// ─── Executive ───────────────────────────────────────────────────────────────

const executive = async (req, res) => {
  const period = time.resolvePeriod(req.query.period || 'month');
  if (!period) throw httpError(422, `Valid period required (${time.PERIODS.join(', ')})`);
  const filters = locationFilters(req.query);

  const act = baseWhere(req, filters, 'a');
  const aWin = activityWindow(period);
  const aWhere = `${act.where} AND ${aWin.sql}`;
  const aRepl = { ...act.replacements, ...aWin.replacements };

  const har = baseWhere(req, filters, 'h');
  const hWin = harvestWindow(period);
  const hWhere = `${har.where} AND ${hWin.sql}`;
  const hRepl = { ...har.replacements, ...hWin.replacements };

  // Day buckets for short periods, month buckets for a year view.
  const bucketExpr = period.bucket === 'month' ? "DATE_FORMAT(h.harvest_date, '%Y-%m')" : 'DATE(h.harvest_date)';

  const [[activityTotals], [harvestTotals], [harvestedArea], trend, byDistrict, byCategory] = await Promise.all([
    query(
      `SELECT COUNT(*) AS activities, COALESCE(SUM(a.area_covered),0) AS area,
              COALESCE(SUM(a.quantity),0) AS quantity, COALESCE(SUM(a.labor_count),0) AS labor
       ${FROM_ACTIVITY} WHERE ${aWhere}`,
      aRepl
    ),
    query(
      `SELECT COALESCE(SUM(h.total_weight),0) AS weight, COALESCE(SUM(h.rejected_weight),0) AS rejected
       ${FROM_HARVEST} WHERE ${hWhere}`,
      hRepl
    ),
    // Yield per hectare divides by the OFFICIAL area of the lots that were
    // actually harvested in the period (each lot counted once).
    query(
      `SELECT COALESCE(SUM(x.area),0) AS area FROM (
         SELECT DISTINCT l.id, l.total_area_hectares AS area ${FROM_HARVEST} WHERE ${hWhere}
       ) x`,
      hRepl
    ),
    query(
      `SELECT ${bucketExpr} AS label, SUM(h.total_weight) AS value
       ${FROM_HARVEST} WHERE ${hWhere} GROUP BY label ORDER BY label`,
      hRepl
    ),
    query(
      `SELECT d.district_name AS label, SUM(a.area_covered) AS value
       ${FROM_ACTIVITY} WHERE ${aWhere} GROUP BY d.id, d.district_name ORDER BY value DESC`,
      aRepl
    ),
    query(
      `SELECT a.activity_category AS category, COUNT(*) AS value
       ${FROM_ACTIVITY} WHERE ${aWhere} GROUP BY a.activity_category ORDER BY value DESC`,
      aRepl
    ),
  ]);

  const totalWeight = asNumber(harvestTotals.weight);
  const point = (label, value, extra = {}) => ({ label: String(label), value: round2(asNumber(value)), ...extra });

  return ok(res, {
    total_yield_kg: round2(totalWeight),
    yield_per_ha: ratio(totalWeight, harvestedArea.area) ?? 0,
    total_activities: asNumber(activityTotals.activities),
    total_area_covered: round2(asNumber(activityTotals.area)),
    // Labor productivity = quantity / labor_count (BRD Annex B §4.3).
    labor_productivity: ratio(activityTotals.quantity, activityTotals.labor) ?? 0,
    reject_rate: ratio(asNumber(harvestTotals.rejected) * 100, totalWeight) ?? 0,
    yield_trend: trend.map((r) => point(r.label instanceof Date ? r.label.toISOString().slice(0, 10) : r.label, r.value)),
    area_by_district: byDistrict.map((r) => point(r.label, r.value)),
    activity_breakdown: byCategory.map((r) => point(CATEGORY_LABELS[r.category] || r.category, r.value)),
    // No cost data exists in the DAR model (labour rates, inputs, SAP), so
    // "cost vs output" cannot be computed honestly yet. It is returned empty
    // rather than invented; the app renders an empty chart.
    cost_vs_output: [],
    period: period.token,
    from: period.startDate,
    to: period.endDate,
  });
};

// ─── Operational ─────────────────────────────────────────────────────────────

const activityRows = (req, filters, window, limit) => {
  const base = baseWhere(req, filters, 'a');
  const where = window ? `${base.where} AND ${window.sql}` : base.where;
  return query(
    `SELECT a.activity_code, a.date_time, a.activity_type, a.activity_category, a.area_covered,
            a.labor_count, a.approval_status, a.created_by, l.lot_code AS lot_ref, b.block_name
     ${FROM_ACTIVITY} WHERE ${where} ORDER BY a.date_time DESC, a.id DESC LIMIT ${Number(limit)}`,
    { ...base.replacements, ...(window ? window.replacements : {}) }
  );
};

const withWorkerNames = async (rows) => {
  const ids = [...new Set(rows.map((r) => r.created_by).filter(Boolean))];
  const users = ids.length
    ? await User.findAll({ where: { id: ids }, attributes: ['id', 'firstName', 'lastName', 'email'] })
    : [];
  const names = new Map(
    users.map((u) => [u.id, `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email])
  );
  return rows.map((r) => ({
    activity_id: r.activity_code,
    date_time: iso(r.date_time),
    activity_type: r.activity_type,
    activity_category: r.activity_category,
    area_covered: asNumber(r.area_covered),
    labor_count: asNumber(r.labor_count),
    approval_status: r.approval_status,
    lot_ref: r.lot_ref,
    block_name: r.block_name,
    worker_name: names.get(r.created_by) || null,
  }));
};

const operational = async (req, res) => {
  const day = req.query.date || time.today();
  if (!time.isValidDate(day)) throw httpError(422, 'Valid date required (YYYY-MM-DD)');
  const filters = locationFilters(req.query);
  const range = time.rangeFor(day, day);
  const win = activityWindow(range);

  const base = baseWhere(req, filters, 'a');
  const dayRepl = { ...base.replacements, ...win.replacements };

  // Block-level performance for the day. LEFT JOINs keep blocks with no activity.
  const blockFilters = [];
  const blockRepl = { statuses: COUNTED_STATUSES, ...win.replacements };
  if (req.companyId) {
    blockFilters.push('(b.company_id = :companyId OR b.company_id IS NULL)');
    blockRepl.companyId = req.companyId;
  }
  if (filters.plantationId) { blockFilters.push('p.id = :plantationId'); blockRepl.plantationId = filters.plantationId; }
  if (filters.blockId) { blockFilters.push('b.id = :blockId'); blockRepl.blockId = filters.blockId; }

  const lotFilters = ['l.deleted_at IS NULL', "l.status = 'active'"];
  const lotRepl = { ...win.replacements };
  if (req.companyId) {
    lotFilters.push('(l.company_id = :companyId OR l.company_id IS NULL)');
    lotRepl.companyId = req.companyId;
  }
  if (filters.plantationId) { lotFilters.push('p.id = :plantationId'); lotRepl.plantationId = filters.plantationId; }
  if (filters.blockId) { lotFilters.push('b.id = :blockId'); lotRepl.blockId = filters.blockId; }

  const [dayActivities, recent, pending, blocks, labor, idle] = await Promise.all([
    activityRows(req, filters, win, 100),
    activityRows(req, filters, null, 10),
    query(
      `SELECT a.approval_status, COUNT(*) AS count, MIN(a.submitted_at) AS oldest
       ${FROM_ACTIVITY}
       WHERE a.deleted_at IS NULL AND a.approval_status IN ('submitted','supervisor_approved')
         ${req.companyId ? 'AND (a.company_id = :companyId OR a.company_id IS NULL)' : ''}
         ${filters.plantationId ? 'AND p.id = :plantationId' : ''}
         ${filters.blockId ? 'AND b.id = :blockId' : ''}
       GROUP BY a.approval_status`,
      Object.fromEntries(Object.entries(base.replacements).filter(([k]) => ['companyId', 'plantationId', 'blockId'].includes(k)))
    ),
    query(
      `SELECT b.id AS block_id, b.block_name, d.district_name,
              (SELECT COUNT(*) FROM dar_lots l2
                WHERE l2.block_id = b.id AND l2.status = 'active' AND l2.deleted_at IS NULL) AS active_lots,
              COUNT(a.id) AS activity_count,
              COALESCE(SUM(a.area_covered), 0) AS total_area_covered,
              COALESCE(SUM(a.labor_count), 0) AS total_labor
       FROM dar_blocks b
       JOIN dar_districts d ON d.id = b.district_id
       JOIN dar_plantations p ON p.id = d.plantation_id
       LEFT JOIN dar_lots l ON l.block_id = b.id AND l.deleted_at IS NULL
       LEFT JOIN dar_activities a ON a.lot_id = l.id AND a.deleted_at IS NULL
            AND a.approval_status IN (:statuses) AND a.date_time >= :startUtc AND a.date_time < :endUtc
       WHERE b.deleted_at IS NULL AND b.is_active = 1
         ${blockFilters.length ? 'AND ' + blockFilters.join(' AND ') : ''}
       GROUP BY b.id, b.block_name, d.district_name
       ORDER BY d.district_name, b.block_name`,
      blockRepl
    ),
    query(
      `SELECT COALESCE(SUM(a.quantity),0) AS quantity, COALESCE(SUM(a.area_covered),0) AS area,
              COALESCE(SUM(a.labor_count),0) AS labor, COALESCE(SUM(a.duration_hours),0) AS hours
       ${FROM_ACTIVITY} WHERE ${base.where} AND ${win.sql}`,
      dayRepl
    ),
    // Heuristic for "missed" work: there is no work schedule in the model, so a
    // lot with no activity at all on the day is the closest honest signal.
    query(
      `SELECT l.id, l.lot_code, l.lot_name, b.block_name
       FROM dar_lots l
       JOIN dar_blocks b ON b.id = l.block_id
       JOIN dar_districts d ON d.id = b.district_id
       JOIN dar_plantations p ON p.id = d.plantation_id
       WHERE ${lotFilters.join(' AND ')}
         AND NOT EXISTS (
           SELECT 1 FROM dar_activities a
           WHERE a.lot_id = l.id AND a.deleted_at IS NULL AND a.approval_status <> 'rejected'
             AND a.date_time >= :startUtc AND a.date_time < :endUtc)
       ORDER BY b.block_name, l.lot_code LIMIT 200`,
      lotRepl
    ),
  ]);

  const [dayNamed, recentNamed] = await Promise.all([withWorkerNames(dayActivities), withWorkerNames(recent)]);
  const totals = labor[0];

  return ok(res, {
    todayActivities: dayNamed,
    // The app types these counts as strings.
    pendingApprovals: pending.map((r) => ({
      approval_status: r.approval_status,
      count: String(r.count),
      oldest_submission: iso(r.oldest),
    })),
    blocksStatus: blocks.map((r) => ({
      block_id: r.block_id,
      block_name: r.block_name,
      district_name: r.district_name,
      active_lots: String(r.active_lots),
      activity_count: String(r.activity_count),
      total_area_covered: round2(asNumber(r.total_area_covered)),
      total_labor: asNumber(r.total_labor),
    })),
    laborMetrics: {
      avg_quantity_per_worker: ratio(totals.quantity, totals.labor) ?? 0,
      avg_area_per_worker: ratio(totals.area, totals.labor) ?? 0,
      avg_area_per_hour: ratio(totals.area, totals.hours) ?? 0,
      total_labor_today: asNumber(totals.labor),
    },
    recentActivities: recentNamed,
    reportDate: day,
    // Beyond the app's current model: lots with no activity on the day.
    lotsWithoutActivity: idle.map((r) => ({ lot_id: r.id, lot_ref: r.lot_code, lot_name: r.lot_name, block_name: r.block_name })),
    timezone_offset_minutes: RULES.utcOffsetMinutes,
  });
};

module.exports = { executive, operational };
