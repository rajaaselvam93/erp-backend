/**
 * Startup validation of the secrets the authentication layer depends on.
 *
 * In production the server must refuse to start on a missing, built-in-default,
 * placeholder, short or duplicated secret (Stage 1 decision: production startup
 * fails on default secrets). Elsewhere the same problems are only warned about.
 *
 * The function is pure (it takes the config and returns the problems), so every
 * rule can be tested without starting a server. Problems name the variable, never
 * its value.
 */

// The fallbacks config/index.js uses when an environment variable is missing.
const BUILT_IN_DEFAULTS = new Set([
  'default_secret_change_in_production',
  'default_refresh_secret',
  'default_encryption_key_32chars!!',
]);
const PLACEHOLDER = /change_this|your_password|changeme/i;
const MIN_SECRET_LENGTH = 32;
const MIN_RING_KEY_LENGTH = 64; // 32 bytes as hex
const KID = /^[A-Za-z0-9_-]{1,16}$/;

const secretProblem = (name, value, minLength) => {
  const v = String(value || '');
  if (!v) return `${name} is missing or empty`;
  if (BUILT_IN_DEFAULTS.has(v)) return `${name} is the built-in default`;
  if (PLACEHOLDER.test(v)) return `${name} still contains placeholder text`;
  if (v.length < minLength) return `${name} is shorter than ${minLength} characters`;
  return null;
};

/** @returns {string[]} human-readable problems, empty when everything is acceptable. */
const checkSecrets = (config) => {
  const problems = [];
  const named = [
    ['JWT_SECRET', config.jwt && config.jwt.secret, MIN_SECRET_LENGTH],
    ['JWT_REFRESH_SECRET', config.jwt && config.jwt.refreshSecret, MIN_SECRET_LENGTH],
    ['ENCRYPTION_KEY', config.encryption && config.encryption.key, MIN_SECRET_LENGTH],
  ];

  const refresh = config.refresh || {};
  const ring = refresh.successorKeys || {};
  // The key ring is only required once rotation V2 is switched on, so that code can be
  // deployed (flag off) before the keys are provisioned.
  if (refresh.v2Enabled) {
    const kids = Object.keys(ring);
    if (!kids.length) problems.push('REFRESH_SUCCESSOR_KEYS is missing or empty (required while REFRESH_V2_ENABLED=true)');
    for (const kid of kids) {
      if (!KID.test(kid)) problems.push(`REFRESH_SUCCESSOR_KEYS has an invalid key id "${kid}"`);
      named.push([`REFRESH_SUCCESSOR_KEYS[${kid}]`, ring[kid], MIN_RING_KEY_LENGTH]);
    }
    if (!refresh.successorActiveKid) problems.push('REFRESH_SUCCESSOR_ACTIVE_KID is missing');
    else if (!ring[refresh.successorActiveKid]) problems.push('REFRESH_SUCCESSOR_ACTIVE_KID is not in REFRESH_SUCCESSOR_KEYS');
  }

  for (const [name, value, min] of named) {
    const p = secretProblem(name, value, min);
    if (p) problems.push(p);
  }
  // Any two secrets must differ.
  for (let i = 0; i < named.length; i += 1) {
    for (let j = i + 1; j < named.length; j += 1) {
      const a = String(named[i][1] || '');
      if (a && a === String(named[j][1] || '')) problems.push(`${named[i][0]} and ${named[j][0]} have the same value`);
    }
  }
  return problems;
};

/**
 * Production: throws when anything is wrong. Other environments: returns the problems so the
 * caller can log them. An unset NODE_ENV silently means "development", which would skip this
 * check on a container started without it, so that case is reported as a warning too.
 */
const assertSecrets = (config, env = process.env) => {
  const problems = checkSecrets(config);
  const warnings = [];
  if (!env.NODE_ENV) warnings.push('NODE_ENV is not set: the server assumes development and the production secret check is skipped');
  if (config.app && config.app.isProduction && problems.length) {
    const err = new Error(`Refusing to start in production: ${problems.join('; ')}`);
    err.problems = problems;
    throw err;
  }
  return { problems: config.app && config.app.isProduction ? [] : problems, warnings };
};

module.exports = { checkSecrets, assertSecrets, BUILT_IN_DEFAULTS };
