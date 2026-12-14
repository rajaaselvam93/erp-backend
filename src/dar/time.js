/**
 * Business-calendar helpers. Dates are 'YYYY-MM-DD' strings in the plantation's
 * timezone (a fixed UTC offset, see RULES.utcOffsetMinutes); the helpers convert
 * them to the UTC instants the database stores.
 */
const { RULES } = require('./constants');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const two = (n) => String(n).padStart(2, '0');
const ymdOf = (date) => `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
const midnightUtcOf = (ymd) => Date.parse(`${ymd}T00:00:00Z`);

/** True for a real calendar date in 'YYYY-MM-DD' form (rejects 2026-02-30). */
const isValidDate = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(midnightUtcOf(value)) &&
  ymdOf(new Date(midnightUtcOf(value))) === value;

/** Today's date in the plantation's timezone. */
const today = (now = Date.now()) => ymdOf(new Date(now + RULES.utcOffsetMinutes * MINUTE));

const addDays = (ymd, days) => ymdOf(new Date(midnightUtcOf(ymd) + days * DAY));

const daysBetween = (fromYmd, toYmd) => Math.round((midnightUtcOf(toYmd) - midnightUtcOf(fromYmd)) / DAY);

/** The UTC instant at which a business-local date begins. */
const startOfDayUtc = (ymd) => new Date(midnightUtcOf(ymd) - RULES.utcOffsetMinutes * MINUTE);

/** Half-open UTC range [startUtc, endUtc) covering fromYmd..toYmd inclusive. */
const rangeFor = (fromYmd, toYmd) => ({
  startDate: fromYmd,
  endDate: toYmd,
  startUtc: startOfDayUtc(fromYmd),
  endUtc: startOfDayUtc(addDays(toYmd, 1)),
});

const PERIODS = ['today', 'week', 'month', 'quarter', 'year'];

/** Resolves a dashboard period token to a date range ending today, or null if invalid. */
const resolvePeriod = (token, now = Date.now()) => {
  const end = today(now);
  const year = Number(end.slice(0, 4));
  const month = Number(end.slice(5, 7));
  let start;
  switch (token) {
    case 'today': start = end; break;
    case 'week': start = addDays(end, -6); break;
    case 'month': start = `${year}-${two(month)}-01`; break;
    case 'quarter': start = `${year}-${two(Math.floor((month - 1) / 3) * 3 + 1)}-01`; break;
    case 'year': start = `${year}-01-01`; break;
    default: return null;
  }
  return { token, ...rangeFor(start, end), bucket: token === 'year' ? 'month' : 'day' };
};

module.exports = {
  PERIODS,
  isValidDate,
  today,
  addDays,
  daysBetween,
  startOfDayUtc,
  rangeFor,
  resolvePeriod,
};
