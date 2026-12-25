import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INVALID_ORIGIN_MESSAGE,
  createOriginEntry,
  hasOnlyValidOrigins,
  isPageOriginAllowed,
  isPrivateHostname,
  locksOutPage,
  originInputError,
  toOrigin,
  toOriginEntries,
  toOriginValues,
} from '../src/utilization/allowedOrigins.js';

const SAME_HOST = { pageOrigin: 'http://192.168.0.10', backendUrl: 'http://192.168.0.10:3000/' };
const OTHER_HOST = { pageOrigin: 'http://soundowl.lan', backendUrl: 'http://192.168.0.10:3000/' };

test('createOriginEntry gives every field its own id and an empty origin by default', () => {
  const first = createOriginEntry();
  const second = createOriginEntry('http://soundowl.lan');
  assert.equal(first.origin, '');
  assert.equal(second.origin, 'http://soundowl.lan');
  assert.notEqual(first.id, second.id);
});

test('toOriginEntries makes one field per saved origin and treats a non-array as none', () => {
  assert.deepEqual(toOriginEntries(['http://a.lan', 'http://b.lan']).map((entry) => entry.origin), ['http://a.lan', 'http://b.lan']);
  assert.deepEqual(toOriginEntries(undefined), []);
  assert.deepEqual(toOriginEntries('http://a.lan'), []);
});

test('toOriginValues trims the fields and drops empty ones', () => {
  assert.deepEqual(toOriginValues([{ origin: ' http://a.lan ' }, { origin: '' }, { origin: '   ' }, { origin: undefined }]), ['http://a.lan']);
});

test('toOrigin accepts http and https origins with a port or a trailing slash', () => {
  assert.equal(toOrigin('http://soundowl.lan'), 'http://soundowl.lan');
  assert.equal(toOrigin(' https://soundowl.lan:8443/ '), 'https://soundowl.lan:8443');
  assert.equal(toOrigin('HTTP://SoundOwl.LAN'), 'http://soundowl.lan');
});

test('toOrigin rejects values that are not an origin', () => {
  for (const value of ['soundowl.lan', 'ftp://soundowl.lan', 'http://soundowl.lan/settings', 'http://soundowl.lan/?a=1',
    'http://soundowl.lan/#top', 'http://user:pass@soundowl.lan', 'http://user@soundowl.lan', '*', '', undefined]) {
    assert.equal(toOrigin(value), '', String(value));
  }
});

test('originInputError explains an invalid field and says nothing for a valid or empty one', () => {
  assert.equal(originInputError('soundowl.lan'), INVALID_ORIGIN_MESSAGE);
  assert.equal(originInputError('http://soundowl.lan'), '');
  assert.equal(originInputError('  '), '');
  assert.equal(originInputError(undefined), '');
});

test('hasOnlyValidOrigins is false when any field is invalid', () => {
  assert.equal(hasOnlyValidOrigins([{ origin: 'http://a.lan' }, { origin: '' }]), true);
  assert.equal(hasOnlyValidOrigins([{ origin: 'http://a.lan' }, { origin: 'a.lan' }]), false);
  assert.equal(hasOnlyValidOrigins([]), true);
});

test('isPageOriginAllowed allows a listed origin, from the environment or from the saved list', () => {
  assert.equal(isPageOriginAllowed({ ...OTHER_HOST, environment: ['http://soundowl.lan'], saved: [] }), true);
  assert.equal(isPageOriginAllowed({ ...OTHER_HOST, environment: [], saved: ['http://soundowl.lan/'] }), true);
});

test('isPageOriginAllowed with * allows only the same host name as the backend', () => {
  assert.equal(isPageOriginAllowed({ ...SAME_HOST, environment: ['*'], saved: [] }), true);
  assert.equal(isPageOriginAllowed({ ...OTHER_HOST, environment: ['*'], saved: [] }), false);
});

test('isPageOriginAllowed without * refuses an unlisted origin, even on the same host name', () => {
  assert.equal(isPageOriginAllowed({ ...SAME_HOST, environment: ['http://other.lan'], saved: [] }), false);
});

test('isPageOriginAllowed refuses when the page or the backend URL cannot be read', () => {
  assert.equal(isPageOriginAllowed({ pageOrigin: 'null', backendUrl: 'http://192.168.0.10:3000/', environment: ['*'], saved: [] }), false);
  assert.equal(isPageOriginAllowed({ pageOrigin: 'http://192.168.0.10', backendUrl: 'not a url', environment: ['*'], saved: [] }), false);
});

test('locksOutPage is true only when the save removes the origin that lets this page in', () => {
  const current = { ...OTHER_HOST, environment: ['*'], saved: ['http://soundowl.lan'] };
  assert.equal(locksOutPage(current, []), true);
  assert.equal(locksOutPage(current, ['http://soundowl.lan', 'http://other.lan']), false);
  // 同じホスト名のページは * で受け付けられるので、追加分を消しても締め出されない。
  assert.equal(locksOutPage({ ...SAME_HOST, environment: ['*'], saved: ['http://soundowl.lan'] }, []), false);
  // 今すでに受け付けられていないページ（判定が食い違う場合）は、保存で締め出されるとは言わない。
  assert.equal(locksOutPage({ ...OTHER_HOST, environment: ['*'], saved: [] }, []), false);
});

test('isPrivateHostname accepts the names the backend accepts without a setting (#561)', () => {
  for (const name of ['192.168.0.10', '[::1]', 'localhost', 'nas', 'soundowl.lan', 'soundowl.lan.', 'box.home.arpa', 'app.test']) {
    assert.equal(isPrivateHostname(name), true, name);
  }
  for (const name of ['soundowl.example.com', 'lan.example.com', '']) {
    assert.equal(isPrivateHostname(name), false, name);
  }
});

test('isPageOriginAllowed refuses a backend opened by a domain name that is not in the list (#561)', () => {
  const domain = { pageOrigin: 'http://app.example.com', backendUrl: 'http://api.example.com/' };
  assert.equal(isPageOriginAllowed({ ...domain, environment: ['*'], saved: ['http://app.example.com'] }), false);
  assert.equal(isPageOriginAllowed({ ...domain, environment: ['*'], saved: ['http://app.example.com'] }, { checkHost: false }), true);
  assert.equal(isPageOriginAllowed({ ...domain, environment: ['http://api.example.com'], saved: ['http://app.example.com'] }), true);
});

test('locksOutPage asks when removing the backend domain name would refuse this page (#561), and under the older rule', () => {
  // ページとバックエンドが同じ公開のドメイン名で、* があり、そのドメイン名を消す。
  const sameDomain = { pageOrigin: 'http://soundowl.example.com', backendUrl: 'http://soundowl.example.com:3000/', environment: ['*'] };
  assert.equal(locksOutPage({ ...sameDomain, saved: ['http://soundowl.example.com'] }, []), true);
  // ページとバックエンドが別のドメイン名で、バックエンドの名前を消す。
  const twoDomains = { pageOrigin: 'http://app.example.com', backendUrl: 'http://api.example.com/', environment: ['*'] };
  assert.equal(locksOutPage({ ...twoDomains, saved: ['http://app.example.com', 'http://api.example.com'] }, ['http://app.example.com']), true);
  // #561 より前の規則でだけ締め出しになる（あて先の名前は今も一覧に無い）場合も確認する。
  const olderRule = { pageOrigin: 'http://app.example.com', backendUrl: 'http://api.example.com/', environment: [] };
  assert.equal(locksOutPage({ ...olderRule, saved: ['http://app.example.com'] }, []), true);
});
