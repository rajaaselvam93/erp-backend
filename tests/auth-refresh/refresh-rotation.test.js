/**
 * Refresh-token rotation V2 against the REAL application and a rehearsal database.
 *
 *   AUTHTEST_DB=evvo_erp_rehearsal npx jest tests/auth-refresh --runInBand --coverage=false
 *
 * Covers backend acceptance tests B1 to B20 of the Stage 1 plan (Revision 25 section 2.9).
 * B21 to B23 (migration up/down, duplicate pre-check, two processes) are verified by the
 * rehearsal commands recorded in the Stage 1 report, because they need schema changes and
 * several processes.
 */
const h = require('./helpers');

const suite = h.env.enabled ? describe : describe.skip;
jest.setTimeout(180000);

suite('refresh rotation V2 (real app, rehearsal database)', () => {
  const saved = {};
  beforeAll(async () => {
    await h.setup();
    await h.start();
    const c = h.config();
    saved.window = c.refresh.replayWindowSeconds;
    saved.flag = c.refresh.v2Enabled;
    saved.userMax = c.refresh.rateLimitUserMax;
    saved.keys = { ...c.refresh.successorKeys };
    saved.active = c.refresh.successorActiveKid;
    saved.secret = c.jwt.refreshSecret;
  });
  afterEach(() => {
    const c = h.config();
    c.refresh.replayWindowSeconds = saved.window;
    c.refresh.v2Enabled = saved.flag;
    c.refresh.rateLimitUserMax = saved.userMax;
    c.refresh.successorKeys = { ...saved.keys };
    c.refresh.successorActiveKid = saved.active;
    c.jwt.refreshSecret = saved.secret;
  });
  afterAll(async () => {
    await h.cleanup();
    await h.close();
  });

  test('B1/B20 normal refresh: response contract, old row revoked and linked, new row hashed', async () => {
    const u = await h.makeUser('b1');
    const t = await h.mint(u.id);
    const r = await h.refreshCall(t);
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);
    expect(r.json.message).toBe('Token refreshed');
    expect(Object.keys(r.json.data).sort()).toEqual(['accessToken', 'refreshToken']);
    expect(r.json.data.refreshToken).not.toBe(t);

    const old = await h.rowOf(t);
    const fresh = await h.rowOf(r.json.data.refreshToken);
    expect(old.is_revoked).toBe(1);
    expect(old.revoked_at).toBeTruthy();
    expect(old.replaced_by_id).toBe(fresh.id);
    expect(old.rotation_kid).toBe('k1');
    expect(Math.abs((await h.dbNowSec()) - Number(old.rotated_at_sec))).toBeLessThanOrEqual(5);
    expect(fresh.is_revoked).toBe(0);
    expect(fresh.token_hash).toBe(h.sha256(r.json.data.refreshToken));
    // the new access token works
    const profile = await h.call('GET', '/api/v1/dar/auth/profile', undefined, r.json.data.accessToken);
    expect(profile.status).toBe(200);
  });

  test('B2 immediate replay returns the identical refresh token and creates no row', async () => {
    const u = await h.makeUser('b2');
    const t = await h.mint(u.id);
    const first = await h.refreshCall(t);
    const before = (await h.rowsOf(u.id)).length;
    const again = await h.refreshCall(t);
    expect(again.status).toBe(200);
    expect(again.json.data.refreshToken).toBe(first.json.data.refreshToken);
    expect(again.json.data.accessToken).toBeTruthy();
    expect((await h.rowsOf(u.id)).length).toBe(before);
  });

  test.each([2, 4, 10])('B3 %i simultaneous refreshes of one token: all succeed with the same token, one new row', async (par) => {
    const u = await h.makeUser(`b3-${par}`);
    const trials = 25;
    for (let i = 0; i < trials; i += 1) {
      await h.wipe(u.id);
      const t = await h.mint(u.id);
      const rs = await Promise.all(Array.from({ length: par }, () => h.refreshCall(t)));
      expect(rs.map((r) => r.status)).toEqual(Array(par).fill(200));
      expect(new Set(rs.map((r) => r.json.data.refreshToken)).size).toBe(1);
      expect((await h.rowsOf(u.id)).length).toBe(2);
    }
  });

  test('B4 reuse detection: presenting an old token after its replacement was used revokes the chain', async () => {
    const u = await h.makeUser('b4');
    const t1 = await h.mint(u.id);
    const r1 = await h.refreshCall(t1);
    const r2 = await h.refreshCall(r1.json.data.refreshToken); // the replacement is used
    expect(r2.status).toBe(200);
    const reuse = await h.refreshCall(t1);
    expect(reuse.status).toBe(401);
    expect(await h.liveCount(u.id)).toBe(0);
    const audit = await h.q("SELECT status, metadata FROM audit_logs WHERE user_id = ? AND resource_type = 'refresh_token' AND description LIKE '%reuse%'", [u.id]);
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });

  test('B5 replay after the window is refused and the chain is revoked', async () => {
    const u = await h.makeUser('b5');
    const t = await h.mint(u.id);
    await h.refreshCall(t);
    h.config().refresh.replayWindowSeconds = 1;
    await h.sleep(2500);
    const late = await h.refreshCall(t);
    expect(late.status).toBe(401);
    expect(await h.liveCount(u.id)).toBe(0);
  });

  test('B6/B7 logout: a revoked token cannot be replayed; a body token revokes one session, no body revokes all', async () => {
    const u = await h.makeUser('b6');
    await h.wipe(u.id);
    const a = await h.darLogin(u.email);
    const b = await h.darLogin(u.email);
    const out1 = await h.call('POST', '/api/v1/dar/auth/logout', { refreshToken: a.refresh }, a.access);
    expect(out1.status).toBe(200);
    expect(await h.liveCount(u.id)).toBe(1); // only session a
    expect((await h.refreshCall(a.refresh)).status).toBe(401); // no replay of a logged-out session
    expect((await h.refreshCall(b.refresh)).status).toBe(200); // session b unaffected
    const c = await h.darLogin(u.email);
    const out2 = await h.call('POST', '/api/v1/dar/auth/logout', undefined, c.access);
    expect(out2.status).toBe(200);
    expect(await h.liveCount(u.id)).toBe(0); // legacy behaviour kept for old builds
  });

  test('B8 password change: with the refresh token the session continues and the others end; without it all end', async () => {
    const u = await h.makeUser('b8');
    await h.wipe(u.id);
    const cur = await h.darLogin(u.email);
    const other = await h.darLogin(u.email);
    const pc = await h.call('PUT', '/api/v1/dar/auth/change-password', { currentPassword: h.PASSWORD, newPassword: 'ArfNew#Pass2', refreshToken: cur.refresh }, cur.access);
    expect(pc.status).toBe(200);
    expect(pc.json.data.accessToken).toBeTruthy();
    expect(pc.json.data.refreshToken).toBeTruthy();
    expect((await h.refreshCall(other.refresh)).status).toBe(401);
    const cont = await h.refreshCall(pc.json.data.refreshToken);
    expect(cont.status).toBe(200);

    // old builds: no refresh token in the body, so every session is revoked and no pair is returned
    const x = await h.makeUser('b8-legacy');
    await h.wipe(x.id);
    const s1 = await h.darLogin(x.email);
    await h.darLogin(x.email);
    const legacy = await h.call('PUT', '/api/v1/dar/auth/change-password', { currentPassword: h.PASSWORD, newPassword: 'ArfNew#Pass2' }, s1.access);
    expect(legacy.status).toBe(200);
    expect(legacy.json.data).toBeUndefined();
    expect(await h.liveCount(x.id)).toBe(0);
  });

  test('B9 an MFA user presenting a non-MFA refresh token gets mfa_required and nothing rotates', async () => {
    const u = await h.makeUser('b9');
    const t = await h.mint(u.id, { mfa: false });
    await h.q("INSERT INTO dar_user_mfa (user_id, secret_encrypted, confirmed_at, failed_attempts, created_at, updated_at) VALUES (?, 'x', NOW(), 0, NOW(), NOW())", [u.id]);
    const r = await h.refreshCall(t);
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('mfa_required');
    expect((await h.rowOf(t)).is_revoked).toBe(0);
  });

  test('B10 an inactive user is refused and nothing rotates', async () => {
    const u = await h.makeUser('b10', { status: 'inactive' });
    const t = await h.mint(u.id);
    const r = await h.refreshCall(t);
    expect(r.status).toBe(401);
    expect(r.json.message).toMatch(/inactive/);
    expect((await h.rowOf(t)).is_revoked).toBe(0);
  });

  test('B11 invalid, tampered and expired tokens are refused and the table is unchanged', async () => {
    const jwt = require('jsonwebtoken');
    const u = await h.makeUser('b11');
    const t = await h.mint(u.id);
    const snapshot = JSON.stringify(await h.rowsOf(u.id));
    expect((await h.refreshCall('not-a-jwt')).status).toBe(401);
    expect((await h.refreshCall(`${t.slice(0, -3)}${t.endsWith('AAA') ? 'BBB' : 'AAA'}`)).status).toBe(401);
    const expired = jwt.sign({ id: u.id, jti: h.uuid() }, h.config().jwt.refreshSecret, { expiresIn: -10, issuer: 'evvo-erp', audience: 'evvo-erp-client' });
    expect((await h.refreshCall(expired)).status).toBe(401);
    expect(JSON.stringify(await h.rowsOf(u.id))).toBe(snapshot);
  });

  test('B12 a regeneration mismatch and an unknown key both refuse WITHOUT revoking the chain', async () => {
    const u = await h.makeUser('b12');
    const t = await h.mint(u.id);
    const first = await h.refreshCall(t);
    const old = await h.rowOf(t);
    await h.q('UPDATE refresh_tokens SET token = ? WHERE id = ?', [`${first.json.data.refreshToken}X`, old.replaced_by_id]);
    const mismatch = await h.refreshCall(t);
    expect(mismatch.status).toBe(401);
    expect((await h.q('SELECT is_revoked FROM refresh_tokens WHERE id = ?', [old.replaced_by_id]))[0].is_revoked).toBe(0);

    const u2 = await h.makeUser('b12-key');
    const t2 = await h.mint(u2.id);
    await h.refreshCall(t2);
    const c = h.config();
    delete c.refresh.successorKeys.k1;
    const unknown = await h.refreshCall(t2);
    expect(unknown.status).toBe(401);
    expect(await h.liveCount(u2.id)).toBe(1); // replacement still live
  });

  test('B13 known-answer vector for the derived successor token', async () => {
    const c = h.config();
    c.jwt.refreshSecret = 'kat-refresh-secret-0123456789abcdef0123456789';
    c.refresh.successorKeys = { k1: 'a'.repeat(64) };
    const { successorToken, sha256 } = require('../../src/dar/refreshRotation');
    const token = successorToken({ userId: 'user-1', seed: 'seed-for-kat', kid: 'k1', iat: 1800000000 });
    expect(token).toBe(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6InVzZXItMSIsImp0aSI6IjVhZTE2NjhiMzk5NGU2ZWJhNzJiYzYwOWQ5ZGIxZGQxMDBmZTljMWU2ZTc1OTViODdkMmRiNjNkYjk3ZWVhOWIiLCJpYXQiOjE4MDAwMDAwMDAsImV4cCI6MTgwMDYwNDgwMCwiYXVkIjoiZXZ2by1lcnAtY2xpZW50IiwiaXNzIjoiZXZ2by1lcnAifQ.5PpJA25P6N9uigfu6oUSU4Gw1Xn1QtZitxsyaM6N1pU'
    );
    expect(sha256(token)).toBe('120b5d7bd3010288ba4cc44f3ae5b04f37eb5f891aeba071bc04dc8fddf03900');
  });

  test('B14 a token without a jti (legacy shape) rotates and replays identically', async () => {
    const u = await h.makeUser('b14');
    const t = await h.mint(u.id, { jti: false });
    const a = await h.refreshCall(t);
    const b = await h.refreshCall(t);
    expect(a.status).toBe(200);
    expect(b.json.data.refreshToken).toBe(a.json.data.refreshToken);
  });

  test('B15 a token from the legacy ERP login is refreshable by the DAR handler, and now carries a jti', async () => {
    const jwt = require('jsonwebtoken');
    const u = await h.makeUser('b15');
    await h.wipe(u.id);
    const login = await h.erpLogin(u.email);
    expect(login.status).toBe(200);
    expect(jwt.decode(login.refresh).jti).toBeTruthy();
    const r = await h.refreshCall(login.refresh);
    expect(r.status).toBe(200);
  });

  test('B16 with the flag off the DAR refresh behaves as before: rotates once, no replay', async () => {
    const u = await h.makeUser('b16');
    const t = await h.mint(u.id);
    h.config().refresh.v2Enabled = false;
    const a = await h.refreshCall(t);
    expect(a.status).toBe(200);
    expect(Object.keys(a.json.data).sort()).toEqual(['accessToken', 'refreshToken']);
    const again = await h.refreshCall(t);
    expect(again.status).toBe(401);
    expect(again.json.message).toBe('Refresh token expired or revoked');
  });

  test('B17 application clock 2 h ahead and behind: decisions come from the database clock', async () => {
    const u = await h.makeUser('b17');
    const real = Date.now;
    try {
      for (const skew of [7200000, -7200000]) {
        Date.now = () => real() + skew;
        await h.wipe(u.id);
        const t = await h.mint(u.id);
        const a = await h.refreshCall(t);
        const b = await h.refreshCall(t);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(b.json.data.refreshToken).toBe(a.json.data.refreshToken);
      }
    } finally {
      Date.now = real;
    }
  });

  test('B18 two different tokens of one user refreshing together never fail', async () => {
    const u = await h.makeUser('b18');
    for (let i = 0; i < 25; i += 1) {
      await h.wipe(u.id);
      const a = await h.mint(u.id);
      const b = await h.mint(u.id);
      const rs = await Promise.all([h.refreshCall(a), h.refreshCall(b)]);
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
    }
  });

  test('B19 the per-user limit answers 429 with Retry-After', async () => {
    const u = await h.makeUser('b19');
    h.config().refresh.rateLimitUserMax = 3;
    const tokens = [await h.mint(u.id), await h.mint(u.id), await h.mint(u.id), await h.mint(u.id)];
    const results = [];
    for (const t of tokens) results.push(await h.refreshCall(t));
    expect(results.slice(0, 3).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results[3].status).toBe(429);
    expect(results[3].json.code).toBe('rate_limited');
    expect(Number(results[3].headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });
});
