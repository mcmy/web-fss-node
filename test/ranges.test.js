'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  addRange,
  countCoveredBytes,
  normalizeRanges,
  parseSingleRangeHeader,
  rangeIsCovered,
} = require('../src/ranges');

test('parseSingleRangeHeader supports prefix range', () => {
  assert.deepEqual(parseSingleRangeHeader('bytes=0-9', 100), [0, 10]);
});

test('parseSingleRangeHeader supports suffix range', () => {
  assert.deepEqual(parseSingleRangeHeader('bytes=-20', 100), [80, 100]);
});

test('normalizeRanges merges overlaps and adjacency', () => {
  assert.deepEqual(normalizeRanges([[0, 10], [10, 20], [25, 30], [28, 40]], 100), [[0, 20], [25, 40]]);
});

test('addRange and helpers', () => {
  const ranges = addRange([[0, 10], [20, 30]], 10, 20, 100);
  assert.deepEqual(ranges, [[0, 30]]);
  assert.equal(countCoveredBytes([[0, 10], [20, 25]]), 15);
  assert.equal(rangeIsCovered([[0, 10], [20, 30]], 2, 8), true);
  assert.equal(rangeIsCovered([[0, 10], [20, 30]], 8, 22), false);
});
