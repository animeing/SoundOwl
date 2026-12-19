import assert from 'node:assert/strict';
import { createApiHandlers } from '../src/api/handlers.js';
import { describeInvalidExclusionPatterns, findInvalidExclusionPatterns } from '../src/services/exclusionPatterns.js';

test('findInvalidExclusionPatterns accepts usable regular expressions and an empty list', () => {
  assert.deepEqual(findInvalidExclusionPatterns([]), []);
  assert.deepEqual(findInvalidExclusionPatterns(['Temporary Files', '^/music/(tmp|cache)/', 'a|b']), []);
});

test('findInvalidExclusionPatterns reports each unusable pattern with its 1-based position', () => {
  assert.deepEqual(findInvalidExclusionPatterns(['ok', '(', 'also-ok', '[']), [
    { position: 2, pattern: '(' },
    { position: 4, pattern: '[' },
  ]);
});

test('describeInvalidExclusionPatterns names one or several positions', () => {
  assert.equal(
    describeInvalidExclusionPatterns([{ position: 2, pattern: '(' }]),
    'Exclusion path 2 is not a valid regular expression. Fix it in Settings.',
  );
  assert.equal(
    describeInvalidExclusionPatterns([{ position: 1, pattern: '(' }, { position: 3, pattern: '[' }]),
    'Exclusion paths 1, 3 are not valid regular expressions. Fix them in Settings.',
  );
});

/**
 * 設定の保存と曲登録だけを使うハンドラを作る。
 * @param {Record<string, unknown>} savedSettings 設定ファイルに保存済みの値。
 * @returns {{handlers:Object, settingsStore:Object, registrar:Object}} ハンドラと呼び出しを確かめるモック。
 */
function settingHandlers(savedSettings) {
  const settingsStore = { read: vi.fn(async () => savedSettings), write: vi.fn(async () => {}) };
  const registrar = { registerDirectory: vi.fn(async () => ({ count: 1 })), refreshByHash: vi.fn() };
  const handlers = createApiHandlers({
    settingsStore,
    registrar,
    lockService: { beginStep1: vi.fn(() => vi.fn()) },
  });
  return { handlers, settingsStore, registrar };
}

test('updateSetting saves usable exclusion paths, including regular expression alternation', async () => {
  const { handlers, settingsStore } = settingHandlers({});
  const form = { sound_directory: '/music', exclusionPaths: ['Temporary Files', '(tmp|cache)$'] };
  const response = await handlers.updateSetting({ form });
  assert.equal(response.status, 200);
  assert.equal(response.body, '');
  assert.deepEqual(settingsStore.write.mock.calls[0][0], form);
});

test('updateSetting saves settings that have no exclusion paths', async () => {
  const { handlers, settingsStore } = settingHandlers({});
  const response = await handlers.updateSetting({ form: { sound_directory: '/music' } });
  assert.equal(response.status, 200);
  assert.equal(settingsStore.write.mock.calls.length, 1);
});

test('updateSetting rejects an unusable exclusion path without saving anything', async () => {
  const { handlers, settingsStore } = settingHandlers({});
  const response = await handlers.updateSetting({ form: { sound_directory: '/music', exclusionPaths: ['ok', ' ( '] } });
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, {
    status: 'error',
    detail: 'Exclusion path 2 is not a valid regular expression. Fix it in Settings.',
    invalidExclusionPaths: [{ position: 2, pattern: '(' }],
  });
  assert.equal(settingsStore.write.mock.calls.length, 0);
});

test('soundRegist stops before scanning when a saved exclusion path is unusable', async () => {
  const { handlers, registrar } = settingHandlers({ sound_directory: '/music', exclusionPaths: ['[', 'ok'] });
  const response = await handlers.soundRegist({ query: {} });
  assert.equal(response.status, 400);
  assert.equal(response.body.detail, 'Exclusion path 1 is not a valid regular expression. Fix it in Settings.');
  assert.equal(registrar.registerDirectory.mock.calls.length, 0);
});

test('soundRegist scans with usable saved exclusion paths', async () => {
  const { handlers, registrar } = settingHandlers({ sound_directory: '/music', exclusionPaths: ['(tmp|cache)$'] });
  const response = await handlers.soundRegist({ query: {} });
  assert.equal(response.status, 200);
  assert.deepEqual(registrar.registerDirectory.mock.calls[0], ['/music', ['(tmp|cache)$']]);
});
