import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { createHttpServer } from '../src/api/httpServer.js';
import { forbiddenOriginResponse, isAllowedHost, isAllowedOrigin } from '../src/api/originPolicy.js';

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

test('isAllowedHost accepts the names used to open SoundOwl at home without any setting', () => {
  for (const host of ['192.168.0.10:3000', '127.0.0.1', '[::1]:3000', '[fe80::1]', 'localhost:3000', 'soundowl.localhost',
    'nas:3000', 'soundowl.lan', 'SoundOwl.LAN:3000', 'soundowl.lan.', 'music.local', 'soundowl.home.arpa', 'soundowl.internal',
    'soundowl-other-site.test']) {
    assert.equal(isAllowedHost(request({ host })), true, host);
  }
});

test('isAllowedHost refuses other domain names unless the allow list names them', () => {
  for (const host of ['soundowl.example.com', 'soundowl.example.com:3000', 'lan.example.com', 'local.example.', 'bad host']) {
    assert.equal(isAllowedHost(request({ host })), false, host);
  }
  const allowOrigins = ['*', 'https://soundowl.example.com'];
  assert.equal(isAllowedHost(request({ host: 'soundowl.example.com:3000' }), allowOrigins), true);
  assert.equal(isAllowedHost(request({ host: 'other.example.com' }), allowOrigins), false);
  assert.equal(isAllowedHost(request({ host: ['soundowl.example.com'] }), allowOrigins), true);
  assert.equal(isAllowedHost(request({ host: [] }), allowOrigins), false);
});

test('isAllowedHost does not judge requests without a Host header', () => {
  assert.equal(isAllowedHost(request({})), true);
  assert.equal(isAllowedHost(undefined), true);
});

test('isAllowedOrigin refuses a domain name host even when the page has the same host name', () => {
  assert.equal(isAllowedOrigin(request({ origin: 'http://soundowl.example.com:3000', host: 'soundowl.example.com:3000' })), false);
  assert.equal(isAllowedOrigin(request({ host: 'soundowl.example.com:3000' })), false);
  assert.equal(isAllowedOrigin(request({ origin: 'http://soundowl.example.com', host: 'soundowl.example.com:3000' }),
    ['*', 'http://soundowl.example.com']), true);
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

test('createHttpServer refuses requests addressed to a domain name that is not allowed', async () => {
  let calls = 0;
  const handler = async () => {
    calls += 1;
    return { status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true } };
  };
  const server = createHttpServer({ getSetting: handler }, { cors: { allowOrigins: ['*'] } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const status = (host) => new Promise((resolve, reject) => {
      // fetch は Host ヘッダーを変えられないため、http.request で送る。
      const req = httpRequest({ host: '127.0.0.1', port, path: '/api/get_setting.php', headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(await status(`soundowl.example.com:${port}`), 403);
    assert.equal(calls, 0);
    assert.equal(await status(`soundowl.lan:${port}`), 200);
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
