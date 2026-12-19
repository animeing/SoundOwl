import assert from 'node:assert/strict';
import { createHttpServer } from '../src/api/httpServer.js';
import { forbiddenOriginResponse, isAllowedOrigin } from '../src/api/originPolicy.js';

const request = (headers) => ({ headers });

test('isAllowedOrigin allows requests without Origin and same-host origins on any port by default', () => {
  assert.equal(isAllowedOrigin(request({})), true);
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin({}), true);
  assert.equal(isAllowedOrigin(request({ origin: '', host: '192.168.0.10:3000' })), true);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.10', host: '192.168.0.10:3000' })), true);
  assert.equal(isAllowedOrigin(request({ origin: 'http://SoundOwl.LAN:8081', host: 'soundowl.lan:3000' }), ['*']), true);
  assert.equal(isAllowedOrigin(request({ origin: 'http://[::1]:8081', host: '[::1]:3000' })), true);
  assert.equal(isAllowedOrigin(request({ origin: ['http://192.168.0.10'], host: ['192.168.0.10:3000'] })), true);
});

test('isAllowedOrigin rejects other sites, opaque origins and requests it cannot compare', () => {
  assert.equal(isAllowedOrigin(request({ origin: 'https://example.com', host: '192.168.0.10:3000' })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.11', host: '192.168.0.10:3000' })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'null', host: '192.168.0.10:3000' })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'file:///tmp/page.html', host: 'localhost:3000' })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.10' })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.10', host: 'bad host' })), false);
  assert.equal(isAllowedOrigin(request({ origin: ['http://192.168.0.10'], host: [] })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.10', host: 42 })), false);
});

test('isAllowedOrigin follows an explicit allow list instead of the host comparison', () => {
  const allowOrigins = ['http://soundowl.lan'];
  assert.equal(isAllowedOrigin(request({ origin: 'http://soundowl.lan', host: '192.168.0.10:3000' }), allowOrigins), true);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.10', host: '192.168.0.10:3000' }), allowOrigins), false);
  assert.equal(isAllowedOrigin(request({ origin: 'http://192.168.0.10', host: '192.168.0.10:3000' }), ['*', 'http://soundowl.lan']), true);
  assert.equal(isAllowedOrigin(request({}), allowOrigins), true);
});

test('forbiddenOriginResponse has no CORS headers', () => {
  const response = forbiddenOriginResponse();
  assert.equal(response.status, 403);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  assert.equal(response.body.status, 'error');
});

test('createHttpServer refuses cross-site requests before calling any handler', async () => {
  let calls = 0;
  const handler = async () => {
    calls += 1;
    return { status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true } };
  };
  const server = createHttpServer({ setupDatabaseTable: handler, getSetting: handler }, { cors: { allowOrigins: ['*'] } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const crossSitePost = await fetch(`${baseUrl}/api/setup_database_table.php`, {
      method: 'POST',
      headers: { origin: 'https://example.com', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'a=1',
    });
    assert.equal(crossSitePost.status, 403);
    assert.equal(crossSitePost.headers.get('access-control-allow-origin'), null);

    const crossSiteRead = await fetch(`${baseUrl}/api/get_setting.php`, { headers: { origin: 'https://example.com' } });
    assert.equal(crossSiteRead.status, 403);
    assert.equal(crossSiteRead.headers.get('access-control-allow-origin'), null);

    const crossSitePreflight = await fetch(`${baseUrl}/api/get_setting.php`, {
      method: 'OPTIONS',
      headers: { origin: 'https://example.com', 'access-control-request-method': 'POST' },
    });
    assert.equal(crossSitePreflight.status, 403);
    assert.equal(calls, 0);

    const sameHost = await fetch(`${baseUrl}/api/get_setting.php`, { headers: { origin: 'http://127.0.0.1:8081' } });
    assert.equal(sameHost.status, 200);
    assert.equal(sameHost.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8081');

    const noOrigin = await fetch(`${baseUrl}/api/setup_database_table.php`, { method: 'POST' });
    assert.equal(noOrigin.status, 200);
    assert.equal(calls, 2);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
