'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSSEDataLine, ThinkFilter } = require('../out/sse.js');

// ── parseSSEDataLine ─────────────────────────────────────────────────────────

test('parseSSEDataLine: ignores non-data lines', () => {
  assert.equal(parseSSEDataLine(': comment'), null);
  assert.equal(parseSSEDataLine('event: message'), null);
  assert.equal(parseSSEDataLine(''), null);
  assert.equal(parseSSEDataLine('   '), null);
  assert.equal(parseSSEDataLine('retry: 100'), null);
});

test('parseSSEDataLine: extracts data payloads', () => {
  assert.equal(parseSSEDataLine('data: {"a":1}'), '{"a":1}');
  assert.equal(parseSSEDataLine('data:  hello '), 'hello');
  assert.equal(parseSSEDataLine('data:{"b":2}'), '{"b":2}');
});

test('parseSSEDataLine: marks the end-of-stream marker', () => {
  assert.equal(parseSSEDataLine('data: [DONE]'), '[DONE]');
  assert.equal(parseSSEDataLine('data:[DONE]'), '[DONE]');
});

// ── ThinkFilter ───────────────────────────────────────────────────────────────

test('ThinkFilter: passes plain content untouched', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('hello'), 'hello');
  assert.equal(f.feed(' world'), ' world');
});

test('ThinkFilter: strips a think block and keeps the answer', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('<think>'), null);
  assert.equal(f.feed('deep reasoning...'), null);
  assert.equal(f.feed('</think>'), null);          // nothing after the close tag
  assert.equal(f.feed('the answer'), 'the answer');
});

test('ThinkFilter: strips think block with trailing content in the same chunk', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('<think>lots of reasoning</think>\nanswer'), 'answer');
});

test('ThinkFilter: think tag split across chunks', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('<thi'), null);              // truncated — still detecting
  assert.equal(f.feed('nk>reason</think>done'), 'done');
});

test('ThinkFilter: leading whitespace before the think tag', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('  \n<think>r</think>out'), 'out');
});

test('ThinkFilter: long non-think content forces pass immediately', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('a'.repeat(31)), 'a'.repeat(31));
});

test('ThinkFilter: newline right after close tag is trimmed', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('<think>x</think>\n\nanswer'), 'answer');
});

test('ThinkFilter: interleaved plain content after thinking works', () => {
  const f = new ThinkFilter();
  assert.equal(f.feed('<think>plan</think>'), null);
  assert.equal(f.feed('step one'), 'step one');
  assert.equal(f.feed(' step two'), ' step two');
});
