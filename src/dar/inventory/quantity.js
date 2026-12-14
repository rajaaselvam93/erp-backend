/**
 * Exact quantity arithmetic. Quantities are stored as DECIMAL(18,4); doing sums in JavaScript
 * floats would let a balance drift from the ledger. Everything here works on BigInt "units"
 * (1 unit = 0.0001), and converts to and from decimal strings only at the edges.
 *
 * More than four decimal places is REJECTED, never rounded: silently changing a stock quantity
 * would break "balance equals ledger" for the user who typed it.
 */
const SCALE = 4;
const FACTOR = 10000n;
const MAX_UNITS = 10n ** 18n - 1n; // DECIMAL(18,4) holds at most 14 integer digits; keep a wide margin below this

class QuantityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuantityError';
    this.code = 'invalid_quantity';
  }
}

/** '12.5' | 12.5 | '12' -> 125000n. Rejects NaN, exponents, signs other than a leading '-', and > 4 dp. */
const toUnits = (value) => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new QuantityError('Quantity is not a number');
    value = String(value);
    if (/e/i.test(value)) throw new QuantityError('Quantity is too large or too small');
  }
  if (typeof value !== 'string') throw new QuantityError('Quantity must be a number');
  const text = value.trim();
  const m = /^(-)?(\d{1,14})(?:\.(\d{1,}))?$/.exec(text);
  if (!m) throw new QuantityError('Quantity must be a plain decimal number');
  const frac = m[3] || '';
  if (frac.length > SCALE) throw new QuantityError(`Quantity allows at most ${SCALE} decimal places`);
  const units = BigInt(m[2]) * FACTOR + BigInt(frac.padEnd(SCALE, '0') || '0');
  const signed = m[1] ? -units : units;
  if (signed > MAX_UNITS || signed < -MAX_UNITS) throw new QuantityError('Quantity is too large');
  return signed;
};

/** 125000n -> '12.5000'. Always four decimals so values compare as text and round-trip. */
const fromUnits = (units) => {
  const u = BigInt(units);
  const neg = u < 0n;
  const abs = neg ? -u : u;
  const whole = abs / FACTOR;
  const frac = (abs % FACTOR).toString().padStart(SCALE, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
};

module.exports = { SCALE, toUnits, fromUnits, QuantityError };
