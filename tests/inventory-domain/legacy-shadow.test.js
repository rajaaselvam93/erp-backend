const { evaluate, shadow } = require('../../src/middleware/legacyInventoryShadow.middleware');

describe('legacy inventory shadow mode', () => {
  test.each([
    ['employee', 'GET', '/items', false],
    ['employee', 'POST', '/items', true],
    ['employee', 'PUT', '/items/abc', true],
    ['employee', 'DELETE', '/items/abc', true],
    ['employee', 'POST', '/items/abc/transactions', true],
    ['manager', 'DELETE', '/items/abc', true],
    ['manager', 'DELETE', '/items/abc/', true],
    ['manager', 'POST', '/items', false],
    ['manager', 'PUT', '/items/abc', false],
    ['admin', 'DELETE', '/items/abc', false],
    ['super-admin', 'POST', '/items', false],
    [undefined, 'POST', '/items', false],
  ])('%s %s %s -> wouldDeny=%s', (roleSlug, method, path, wouldDeny) => {
    expect(evaluate({ method, path, roleSlug }).wouldDeny).toBe(wouldDeny);
  });

  test('it only observes: next() is always called and the response is untouched', () => {
    let called = 0;
    const res = { status: () => { throw new Error('must not respond'); }, json: () => { throw new Error('must not respond'); } };
    shadow({ method: 'DELETE', path: '/items/1', originalUrl: '/api/v1/inventory/items/1', user: { id: 'u', role: { slug: 'employee' } } }, res, () => { called += 1; });
    shadow({ method: 'GET', path: '/items', user: { id: 'u', role: { slug: 'admin' } } }, res, () => { called += 1; });
    shadow({ method: 'POST', path: '/items' }, res, () => { called += 1; }); // no user at all
    expect(called).toBe(3);
  });
});
