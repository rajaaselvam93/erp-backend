const { toUnits, fromUnits } = require('../../src/dar/inventory/quantity');

describe('quantity (exact 4-decimal arithmetic)', () => {
  test.each([
    ['12', 120000n], ['12.5', 125000n], ['0.0001', 1n], ['0', 0n], [7, 70000n], ['-3.25', -32500n], ['99999999999999.9999', 999999999999999999n],
  ])('toUnits(%p)', (v, expected) => expect(toUnits(v)).toBe(expected));

  test.each(['', 'abc', '1e3', '1.00001', '--1', '1,5', ' ', '12.', '.5', '100000000000000.0'])('rejects %p', (v) => {
    expect(() => toUnits(v)).toThrow(/Quantity/);
  });
  test('rejects NaN, Infinity and numbers written with an exponent', () => {
    expect(() => toUnits(NaN)).toThrow();
    expect(() => toUnits(Infinity)).toThrow();
    expect(() => toUnits(1e21)).toThrow();
    expect(() => toUnits(null)).toThrow();
  });
  test('round trip keeps four decimals', () => {
    for (const s of ['0.0000', '1.0000', '12.5000', '-0.0001', '123456.7891']) expect(fromUnits(toUnits(s))).toBe(s);
  });
  test('sums are exact where floats are not', () => {
    // 0.1 + 0.2 !== 0.3 in floats
    expect(fromUnits(toUnits('0.1') + toUnits('0.2'))).toBe('0.3000');
    let total = 0n;
    for (let i = 0; i < 10000; i++) total += toUnits('0.0001');
    expect(fromUnits(total)).toBe('1.0000');
  });
});
