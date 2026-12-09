'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateTokens, estimateImageTokens, estimateMessageTokens } = require('../out/tokens.js');

test('estimateTokens: ASCII is ~4 chars per token', () => {
  assert.equal(estimateTokens('hello world'), 3);   // 11 × 0.25 = 2.75 → 3
  assert.equal(estimateTokens(''), 0);
});

test('estimateTokens: CJK costs several times more than ASCII', () => {
  const ascii = estimateTokens('abcdefgh');          // 8 × 0.25 = 2
  const cjk = estimateTokens('中文测试文本');          // 6 × 1.5 = 9
  assert.ok(cjk > ascii * 2, `expected CJK (${cjk}) >> ASCII (${ascii})`);
  assert.equal(cjk, 9);
});

test('estimateTokens: never returns zero for non-empty input', () => {
  assert.equal(estimateTokens(' '), 1);
  assert.equal(estimateTokens('a'), 1);
});

test('estimateImageTokens: floors at 1024 so images are never free', () => {
  assert.equal(estimateImageTokens(0), 1024);
  assert.equal(estimateImageTokens(100), 1024);
  assert.equal(estimateImageTokens(1536), 1024);      // ceil(1536/768)=2 < floor
});

test('estimateImageTokens: scales with payload size', () => {
  assert.equal(estimateImageTokens(768 * 2000), 2000);
  assert.equal(estimateImageTokens(768 * 5000), 5000);
});

test('estimateMessageTokens: combines text and images', () => {
  const t = estimateMessageTokens('hello', [0, 0]);
  assert.ok(t >= 1024 + 1024, `expected at least two image budgets, got ${t}`);
  // Adding a large image raises the estimate further.
  const bigger = estimateMessageTokens('hello', [0, 768 * 3000]);
  assert.ok(bigger > t);
});
