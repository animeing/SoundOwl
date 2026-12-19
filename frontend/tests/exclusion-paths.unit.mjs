import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INVALID_EXCLUSION_PATTERN_MESSAGE,
  createExclusionEntry,
  exclusionPatternError,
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
