import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import hostPolicy from '../hostPolicy.js';
import serverModule from '../server.js';

const { isAllowedHost, parseAllowedHostnames } = hostPolicy;

test('parseAllowedHostnames takes the host names from a CORS_ALLOW_ORIGINS value', () => {
  assert.deepEqual(parseAllowedHostnames('*, https://SoundOwl.example.com ,http://music.example.net:8080,not a url,'), ['soundowl.example.com', 'music.example.net']);
  assert.deepEqual(parseAllowedHostnames(undefined), []);
});

test('isAllowedHost accepts the names used to open SoundOwl at home without any setting', () => {
  for (const host of ['192.168.0.10', '127.0.0.1:8081', '[::1]:8081', 'localhost', 'soundowl.localhost', 'nas',
    'soundowl.lan', 'SoundOwl.LAN:80', 'soundowl.lan.', 'music.local', 'soundowl.home.arpa', 'soundowl.internal', 'soundowl-other-site.test']) {
    assert.equal(isAllowedHost(host), true, host);
  }
});

test('isAllowedHost refuses other domain names unless the allow list names them', () => {
  for (const host of ['soundowl.example.com', 'lan.example.com:80', 'bad host']) {
    assert.equal(isAllowedHost(host), false, host);
  }
  assert.equal(isAllowedHost('soundowl.example.com', ['soundowl.example.com']), true);
  assert.equal(isAllowedHost('other.example.com', ['soundowl.example.com']), false);
});

test('isAllowedHost does not judge requests without a Host header', () => {
  assert.equal(isAllowedHost(undefined), true);
});

test('the frontend server refuses a request addressed to a domain name that is not allowed', async (t) => {
  const server = serverModule.createApp({ allowedHostnames: ['soundowl.example.com'] }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const { port } = server.address();
  // fetch は Host ヘッダーを変えられないため、http.request で送る。
  const status = (host) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/manifest.json', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await status('attacker.example.org'), 403);
  assert.equal(await status('soundowl.lan'), 200);
  assert.equal(await status('soundowl.example.com'), 200);
});
