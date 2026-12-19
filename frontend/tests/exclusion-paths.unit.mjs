import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INVALID_EXCLUSION_PATTERN_MESSAGE,
  createExclusionEntry,
  exclusionPatternError,
  filterExclusionEntries,
  hasOnlyValidExclusionPatterns,
  toExclusionEntries,
  toExclusionPatterns,
} from '../src/utilization/exclusionPaths.js';

test('createExclusionEntry gives every block its own id and an empty pattern by default', () => {
  const first = createExclusionEntry();
  const second = createExclusionEntry('Temporary Files');
  assert.equal(first.pattern, '');
  assert.equal(second.pattern, 'Temporary Files');
  assert.notEqual(first.id, second.id);
});

test('toExclusionEntries keeps saved arrays as one block per entry, including regular expression alternation', () => {
  assert.deepEqual(
    toExclusionEntries([' Temporary Files ', '(tmp|cache)$', '', null]).map((entry) => entry.pattern),
    ['Temporary Files', '(tmp|cache)$'],
  );
});

test('toExclusionEntries splits the legacy pipe or newline string into blocks', () => {
  assert.deepEqual(
    toExclusionEntries('Temporary Files|Ignore This Folder\r\nCache').map((entry) => entry.pattern),
    ['Temporary Files', 'Ignore This Folder', 'Cache'],
  );
  assert.deepEqual(toExclusionEntries(undefined), []);
  assert.deepEqual(toExclusionEntries(null), []);
});

test('toExclusionPatterns trims blocks and drops empty ones before saving', () => {
  assert.deepEqual(
    toExclusionPatterns([{ pattern: ' Temporary Files ' }, { pattern: '' }, { pattern: undefined }, { pattern: 'a|b' }]),
    ['Temporary Files', 'a|b'],
  );
});

test('exclusionPatternError accepts empty and usable patterns and explains unusable ones', () => {
  assert.equal(exclusionPatternError(''), '');
  assert.equal(exclusionPatternError(undefined), '');
  assert.equal(exclusionPatternError('^/music/(tmp|cache)/'), '');
  assert.equal(exclusionPatternError(' ( '), INVALID_EXCLUSION_PATTERN_MESSAGE);
  assert.equal(exclusionPatternError('['), INVALID_EXCLUSION_PATTERN_MESSAGE);
});

test('hasOnlyValidExclusionPatterns blocks saving while any block is unusable', () => {
  assert.equal(hasOnlyValidExclusionPatterns([]), true);
  assert.equal(hasOnlyValidExclusionPatterns([{ pattern: 'ok' }, { pattern: '' }]), true);
  assert.equal(hasOnlyValidExclusionPatterns([{ pattern: 'ok' }, { pattern: '(' }]), false);
});

test('filterExclusionEntries keeps the original numbers and ignores letter case', () => {
  const entries = [{ id: 1, pattern: 'Temporary Files' }, { id: 2, pattern: '(tmp|cache)$' }, { id: 3, pattern: 'Cache Folder' }, { id: 4, pattern: undefined }];
  assert.deepEqual(filterExclusionEntries(entries, ' cache ').map(({ entry, position }) => [entry.id, position]), [[2, 2], [3, 3]]);
  assert.deepEqual(filterExclusionEntries(entries, 'missing'), []);
});

test('filterExclusionEntries shows every block when the search is empty', () => {
  const entries = [{ id: 1, pattern: 'a' }, { id: 2, pattern: '' }];
  assert.deepEqual(filterExclusionEntries(entries, '').map(({ position }) => position), [1, 2]);
  assert.deepEqual(filterExclusionEntries(entries, null).map(({ position }) => position), [1, 2]);
});

test('filterExclusionEntries keeps a block that was edited during the search even when it no longer matches', () => {
  const entries = [{ id: 1, pattern: 'Temporary Files' }, { id: 2, pattern: '^x' }];
  assert.deepEqual(filterExclusionEntries(entries, 'cache', [2]).map(({ entry, position }) => [entry.id, position]), [[2, 2]]);
});
