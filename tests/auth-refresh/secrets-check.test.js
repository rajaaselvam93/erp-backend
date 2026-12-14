/**
 * Startup secret validation (Stage 1 decision: production startup fails on default secrets).
 * Pure: no database, no server.
 */
const { checkSecrets, assertSecrets } = require('../../src/config/secretsCheck');

const good = () => ({
  app: { isProduction: true },
  jwt: { secret: 'a'.repeat(40), refreshSecret: 'b'.repeat(40) },
  encryption: { key: 'c'.repeat(40) },
  refresh: { v2Enabled: true, successorKeys: { k1: 'd'.repeat(64), k2: 'e'.repeat(64) }, successorActiveKid: 'k1' },
});

describe('secrets check', () => {
  test('a good configuration has no problems', () => {
    expect(checkSecrets(good())).toEqual([]);
    expect(() => assertSecrets(good(), { NODE_ENV: 'production' })).not.toThrow();
  });

  test.each([
    ['JWT_SECRET missing', (c) => { c.jwt.secret = ''; }, /JWT_SECRET is missing/],
    ['JWT_REFRESH_SECRET built-in default', (c) => { c.jwt.refreshSecret = 'default_refresh_secret'; }, /JWT_REFRESH_SECRET is the built-in default/],
    ['JWT_SECRET built-in default', (c) => { c.jwt.secret = 'default_secret_change_in_production'; }, /JWT_SECRET is the built-in default/],
    ['ENCRYPTION_KEY built-in default', (c) => { c.encryption.key = 'default_encryption_key_32chars!!'; }, /ENCRYPTION_KEY is the built-in default/],
    ['placeholder text', (c) => { c.jwt.secret = `change_this_${'x'.repeat(40)}`; }, /placeholder/],
    ['too short', (c) => { c.encryption.key = 'short'; }, /ENCRYPTION_KEY is shorter than 32/],
    ['two secrets equal', (c) => { c.jwt.refreshSecret = c.jwt.secret; }, /same value/],
    ['key ring empty while V2 is on', (c) => { c.refresh.successorKeys = {}; }, /REFRESH_SUCCESSOR_KEYS is missing/],
    ['ring key too short', (c) => { c.refresh.successorKeys.k1 = 'f'.repeat(20); }, /shorter than 64/],
    ['ring key equals a JWT secret', (c) => { c.refresh.successorKeys.k1 = c.jwt.secret; }, /same value/],
    ['active kid not in the ring', (c) => { c.refresh.successorActiveKid = 'k9'; }, /not in REFRESH_SUCCESSOR_KEYS/],
    ['active kid missing', (c) => { c.refresh.successorActiveKid = ''; }, /REFRESH_SUCCESSOR_ACTIVE_KID is missing/],
    ['invalid kid characters', (c) => { c.refresh.successorKeys['bad kid!'] = 'g'.repeat(64); }, /invalid key id/],
  ])('%s stops a production start, naming the variable and never its value', (name, mutate, pattern) => {
    const c = good();
    mutate(c);
    const problems = checkSecrets(c);
    expect(problems.join(' | ')).toMatch(pattern);
    let error;
    try {
      assertSecrets(c, { NODE_ENV: 'production' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(error.message).toMatch(/Refusing to start in production/);
    for (const secret of [c.jwt.secret, c.jwt.refreshSecret, c.encryption.key]) {
      if (secret && secret.length >= 20) expect(error.message).not.toContain(secret);
    }
  });

  test('the key ring is not required while V2 is off, so code can ship before the keys exist', () => {
    const c = good();
    c.refresh.v2Enabled = false;
    c.refresh.successorKeys = {};
    c.refresh.successorActiveKid = '';
    expect(checkSecrets(c)).toEqual([]);
  });

  test('outside production the same problems are returned, not thrown', () => {
    const c = good();
    c.app.isProduction = false;
    c.jwt.secret = 'default_secret_change_in_production';
    const out = assertSecrets(c, { NODE_ENV: 'development' });
    expect(out.problems.length).toBeGreaterThan(0);
    expect(out.warnings).toEqual([]);
  });

  test('an unset NODE_ENV is reported as a warning', () => {
    const c = good();
    c.app.isProduction = false;
    expect(assertSecrets(c, {}).warnings.join(' ')).toMatch(/NODE_ENV is not set/);
  });
});
