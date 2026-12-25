import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAllowedOriginHandlers, createAllowedOrigins, normalizeOrigins } from '../src/api/allowedOrigins.js';
import { createApiHandlers } from '../src/api/handlers.js';
import { createHttpServer } from '../src/api/httpServer.js';

async function tempFile(name = 'allowed-origins.json') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-allowed-origins-'));
  return path.join(directory, 'nested', name);
}

test('normalizeOrigins keeps http(s) origins once and separates invalid values', () => {
  assert.deepEqual(normalizeOrigins(['http://soundowl.lan', 'https://SoundOwl.LAN:8443/', 'http://soundowl.lan', '', null, undefined]), {
    origins: ['http://soundowl.lan', 'https://soundowl.lan:8443'],
    invalid: [],
  });
  assert.deepEqual(normalizeOrigins('http://a.lan, http://b.lan:8081\nhttp://c.lan|http://d.lan'), {
    origins: ['http://a.lan', 'http://b.lan:8081', 'http://c.lan', 'http://d.lan'],
    invalid: [],
  });
  assert.deepEqual(normalizeOrigins(undefined), { origins: [], invalid: [] });
  assert.deepEqual(normalizeOrigins([
    '*',
    'soundowl.lan',
    'ftp://soundowl.lan',
    'http://soundowl.lan/app',
    'http://soundowl.lan/?a=1',
    'http://soundowl.lan/#top',
    'http://user@soundowl.lan',
    'http://:secret@soundowl.lan',
  ]).invalid, [
    '*',
    'soundowl.lan',
    'ftp://soundowl.lan',
    'http://soundowl.lan/app',
    'http://soundowl.lan/?a=1',
    'http://soundowl.lan/#top',
    'http://user@soundowl.lan',
    'http://:secret@soundowl.lan',
  ]);
});

test('createAllowedOrigins combines environment origins with saved origins and persists them', async () => {
  const filePath = await tempFile();
  const allowedOrigins = createAllowedOrigins({ envOrigins: ['*'], filePath });
  await allowedOrigins.load();
  assert.deepEqual(allowedOrigins.allowOrigins, ['*']);
  assert.deepEqual(allowedOrigins.describe(), { environment: ['*'], saved: [] });

  assert.deepEqual(await allowedOrigins.save(['http://soundowl.lan/', 'http://soundowl.lan']), { ok: true, invalid: [] });
  assert.deepEqual(allowedOrigins.allowOrigins, ['*', 'http://soundowl.lan']);
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, 'utf8')), { origins: ['http://soundowl.lan'] });

  const reloaded = createAllowedOrigins({ envOrigins: ['http://192.168.0.10'], filePath });
  await reloaded.load();
  assert.deepEqual(reloaded.allowOrigins, ['http://192.168.0.10', 'http://soundowl.lan']);

  assert.deepEqual(await allowedOrigins.save(['http://other.lan', 'not an origin']), { ok: false, invalid: ['not an origin'] });
  assert.deepEqual(allowedOrigins.allowOrigins, ['*', 'http://soundowl.lan']);

  assert.deepEqual(await allowedOrigins.save(undefined), { ok: true, invalid: [] });
  assert.deepEqual(allowedOrigins.allowOrigins, ['*']);
});

test('createAllowedOrigins starts with no saved origins when the file is missing, unreadable or holds no list', async () => {
  const filePath = await tempFile();
  const defaults = createAllowedOrigins({ filePath });
  await defaults.load();
  assert.deepEqual(defaults.allowOrigins, ['*']);

  const errors = [];
  const logger = { error: (...args) => errors.push(args) };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, '{ broken');
  const broken = createAllowedOrigins({ envOrigins: ['*'], filePath, logger });
  await broken.load();
  assert.deepEqual(broken.allowOrigins, ['*']);
  assert.equal(errors.length, 1);

  await fs.writeFile(filePath, 'null');
  const empty = createAllowedOrigins({ envOrigins: ['*'], filePath, logger });
  await empty.load();
  assert.deepEqual(empty.allowOrigins, ['*']);

  await fs.writeFile(filePath, JSON.stringify({ origins: ['http://kept.lan', 'bad value'] }));
  const partly = createAllowedOrigins({ envOrigins: ['*'], filePath, logger });
  await partly.load();
  assert.deepEqual(partly.allowOrigins, ['*', 'http://kept.lan']);
  assert.equal(errors.length, 1);
});

test('concurrent saves are written one at a time and leave the last list in a valid file', async () => {
  const filePath = await tempFile();
  const allowedOrigins = createAllowedOrigins({ envOrigins: ['*'], filePath });
  const shortList = ['http://a.lan'];
  const longList = Array.from({ length: 40 }, (_, index) => `http://host-${index}.soundowl.lan:${8000 + index}`);
  for (let round = 0; round < 20; round += 1) {
    const results = await Promise.all([allowedOrigins.save(longList), allowedOrigins.save(shortList)]);
    assert.deepEqual(results, [{ ok: true, invalid: [] }, { ok: true, invalid: [] }]);
    assert.deepEqual(JSON.parse(await fs.readFile(filePath, 'utf8')), { origins: shortList });
    assert.deepEqual(allowedOrigins.describe().saved, shortList);
  }
  assert.deepEqual((await fs.readdir(path.dirname(filePath))).filter((name) => name.endsWith('.tmp')), []);
});

test('a failed save is reported, keeps the previous list, and later saves still work', async () => {
  const filePath = await tempFile();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const blocked = path.join(path.dirname(filePath), 'not-a-directory');
  await fs.writeFile(blocked, 'file');
  const failing = createAllowedOrigins({ envOrigins: ['*'], filePath: path.join(blocked, 'allowed-origins.json') });
  await assert.rejects(failing.save(['http://a.lan']));
  assert.deepEqual(failing.describe().saved, []);

  // 保存先と同じ名前のディレクトリがあると、一時ファイルを書いた後の置き換えが失敗する。
  const directoryAtSavePath = path.join(path.dirname(filePath), 'occupied.json');
  await fs.mkdir(directoryAtSavePath);
  await fs.writeFile(path.join(directoryAtSavePath, 'keep'), 'x');
  const replaceFailing = createAllowedOrigins({ envOrigins: ['*'], filePath: directoryAtSavePath });
  await assert.rejects(replaceFailing.save(['http://lost.lan']));
  assert.deepEqual(replaceFailing.describe().saved, []);
  assert.deepEqual((await fs.readdir(path.dirname(filePath))).filter((name) => name.endsWith('.tmp')), []);
  await fs.rm(directoryAtSavePath, { recursive: true });
  assert.deepEqual(await replaceFailing.save(['http://after-failure.lan']), { ok: true, invalid: [] });
  assert.deepEqual(replaceFailing.describe().saved, ['http://after-failure.lan']);

  const allowedOrigins = createAllowedOrigins({ envOrigins: ['*'], filePath });
  assert.deepEqual(await allowedOrigins.save(['http://next.lan']), { ok: true, invalid: [] });
  assert.deepEqual(allowedOrigins.describe().saved, ['http://next.lan']);
});

test('allowed origin handlers describe, replace, refuse invalid values and accept only POST', async () => {
  const filePath = await tempFile();
  const allowedOrigins = createAllowedOrigins({ envOrigins: ['*'], filePath });
  const handlers = createAllowedOriginHandlers(allowedOrigins);

  assert.deepEqual((await handlers.allowedOrigins()).body, { environment: ['*'], saved: [] });

  const notPost = await handlers.updateAllowedOrigins();
  assert.equal(notPost.status, 405);
  assert.equal(notPost.headers.allow, 'POST');

  const saved = await handlers.updateAllowedOrigins({ method: 'POST', form: { origins: ['http://soundowl.lan'] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { status: 'success', environment: ['*'], saved: ['http://soundowl.lan'] });

  const refused = await handlers.updateAllowedOrigins({ method: 'POST', form: { origins: 'http://soundowl.lan/path' } });
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body.invalid, ['http://soundowl.lan/path']);
  assert.deepEqual(allowedOrigins.describe().saved, ['http://soundowl.lan']);

  const cleared = await handlers.updateAllowedOrigins({ method: 'POST' });
  assert.deepEqual(cleared.body.saved, []);
});

test('createApiHandlers adds the allowed origin handlers only when an allow list is given', () => {
  assert.equal(createApiHandlers({}).allowedOrigins, undefined);
  const handlers = createApiHandlers({ allowedOrigins: createAllowedOrigins({ filePath: '/unused.json' }) });
  assert.equal(typeof handlers.allowedOrigins, 'function');
  assert.equal(typeof handlers.updateAllowedOrigins, 'function');
});

test('an origin saved through the API is accepted at once, and other sites cannot change the list', async () => {
  const filePath = await tempFile();
  const allowedOrigins = createAllowedOrigins({ envOrigins: ['*'], filePath });
  const server = createHttpServer(createApiHandlers({ allowedOrigins }), { cors: allowedOrigins });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const otherSite = 'http://soundowl.lan';
  try {
    const before = await fetch(`${baseUrl}/api/allowed_origins`, { headers: { origin: otherSite } });
    assert.equal(before.status, 403);

    const fromOtherSite = await fetch(`${baseUrl}/api/update_allowed_origins`, {
      method: 'POST',
      headers: { origin: otherSite, 'content-type': 'application/x-www-form-urlencoded' },
      body: `origins%5B%5D=${encodeURIComponent(otherSite)}`,
    });
    assert.equal(fromOtherSite.status, 403);
    assert.deepEqual(allowedOrigins.describe().saved, []);

    const fromSameHost = await fetch(`${baseUrl}/api/update_allowed_origins`, {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:8081', 'content-type': 'application/x-www-form-urlencoded' },
      body: `origins%5B%5D=${encodeURIComponent(otherSite)}`,
    });
    assert.equal(fromSameHost.status, 200);
    assert.deepEqual((await fromSameHost.json()).saved, [otherSite]);

    const after = await fetch(`${baseUrl}/api/allowed_origins`, { headers: { origin: otherSite } });
    assert.equal(after.status, 200);
    assert.equal(after.headers.get('access-control-allow-origin'), otherSite);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('a page that removes its own origin can still read the response of that save', async () => {
  const filePath = await tempFile();
  const pageOrigin = 'http://soundowl.lan';
  const allowedOrigins = createAllowedOrigins({ envOrigins: [], filePath });
  await allowedOrigins.save([pageOrigin]);
  const server = createHttpServer(createApiHandlers({ allowedOrigins }), { cors: allowedOrigins });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const removed = await fetch(`${baseUrl}/api/update_allowed_origins`, {
      method: 'POST',
      headers: { origin: pageOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    assert.equal(removed.status, 200);
    // 受け付けた要求の応答は、保存前の許可一覧で CORS header を付けるので、そのページで読める。
    assert.equal(removed.headers.get('access-control-allow-origin'), pageOrigin);
    assert.deepEqual((await removed.json()).saved, []);
    const next = await fetch(`${baseUrl}/api/allowed_origins`, { headers: { origin: pageOrigin } });
    assert.equal(next.status, 403);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
