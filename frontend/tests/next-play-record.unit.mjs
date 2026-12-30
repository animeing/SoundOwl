import assert from 'node:assert/strict';
import test from 'node:test';
import { NextPlayRecord } from '../src/audio/nextPlayRecord.js';

test('nothing has a previous sound before any sound was played to the end', () => {
  const record = new NextPlayRecord();
  record.clipDeployed('a');
  assert.equal(record.played('a'), null);
});

test('the first sound put in after a sound ended gets that sound as its previous sound', () => {
  const record = new NextPlayRecord();
  record.clipDeployed('a');
  record.played('a');
  record.clipDeployed('b');
  assert.equal(record.played('b'), 'a');
  // b はそのまま c の前の曲になる。
  record.clipDeployed('c');
  assert.equal(record.played('c'), 'b');
});

test('a sound chosen later, even after the list stopped, still follows the sound that ended', () => {
  const record = new NextPlayRecord();
  record.played('a');
  record.clipDeployed('d');
  assert.equal(record.played('d'), 'a');
});

test('putting the same sound in again keeps the link to the previous sound', () => {
  const record = new NextPlayRecord();
  record.played('a');
  record.clipDeployed('b');
  record.clipDeployed('b');
  assert.equal(record.played('b'), 'a');
});

test('a sound that was skipped is not counted, and neither is the sound chosen instead', () => {
  const record = new NextPlayRecord();
  record.played('a');
  record.clipDeployed('b');
  record.clipDeployed('c');
  assert.equal(record.played('c'), null);
  // c は最後まで再生したので、次の曲の前の曲になる。
  record.clipDeployed('d');
  assert.equal(record.played('d'), 'c');
});

test('a sound played to the end that was not the one following the previous sound gets no previous sound', () => {
  const record = new NextPlayRecord();
  record.played('a');
  record.clipDeployed('b');
  assert.equal(record.played('x'), null);
});

test('playing the same sound again after it ended is not counted', () => {
  const record = new NextPlayRecord();
  record.played('a');
  record.clipDeployed('a');
  assert.equal(record.played('a'), null);
  record.clipDeployed('b');
  assert.equal(record.played('b'), 'a');
});
