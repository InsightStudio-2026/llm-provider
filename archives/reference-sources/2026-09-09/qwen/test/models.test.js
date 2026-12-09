'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isNonChatModel, supportsExplicitCache, applyExplicitCacheMarkers } = require('../out/models.js');

// Simple deterministic estimator for the tests: 4 chars ≈ 1 token.
const est = s => Math.ceil(s.length / 4);

// ── Families that can never serve a chat completion ──────────────────────────

test('isNonChatModel: image models (Wan / Qwen-Image / Z-Image)', () => {
  for (const id of ['wan2.7-image', 'wan2.7-image-pro', 'wan2.6-t2i', 'qwen-image-3.0-pro', 'z-image-turbo']) {
    assert.equal(isNonChatModel(id), true, id);
  }
});

test('isNonChatModel: video models (HappyHorse, task suffixes)', () => {
  for (const id of ['happyhorse-1.1-i2v', 'happyhorse-1.1-t2v', 'happyhorse-1.1-r2v']) {
    assert.equal(isNonChatModel(id), true, id);
  }
});

test('isNonChatModel: speech models (ASR / TTS / realtime)', () => {
  for (const id of ['qwen-audio-3.0-asr-flash', 'qwen-audio-3.0-tts-plus', 'qwen-audio-3.0-realtime-plus', 'cosyvoice-v2', 'paraformer-v2']) {
    assert.equal(isNonChatModel(id), true, id);
  }
});

test('isNonChatModel: namespaced proxy ids match on the last segment', () => {
  assert.equal(isNonChatModel('tensorix/wan2.6-t2i'), true);
  assert.equal(isNonChatModel('provider/qwen-audio-3.0-tts-plus'), true);
});

test('isNonChatModel: task-suffixed ids on unexpected families', () => {
  assert.equal(isNonChatModel('somevendor-1.0-i2v'), true);
  assert.equal(isNonChatModel('deepseek-v4-pro-0731-t2i'), true);
});

// ── Chat models must NEVER be caught ─────────────────────────────────────────

test('isNonChatModel: Qwen chat families are kept', () => {
  for (const id of ['qwen3.8-max', 'qwen3.8-max-0902', 'qwen3.8-max-2026-09-02', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.6-flash', 'qwen3.7-max', 'qwen3.5-plus', 'qwen3-coder-plus', 'qwen3-coder-next', 'qwen3-max']) {
    assert.equal(isNonChatModel(id), false, id);
  }
});

test('isNonChatModel: omni and VL chat models are kept', () => {
  // qwen3-omni speaks the OpenAI-compatible protocol; qwen-vl* takes image
  // INPUT (vision) — both are legitimate chat models.
  for (const id of ['qwen3-omni-flash', 'qwen-omni-turbo', 'qwen-vl-max', 'qwen3-vl-plus']) {
    assert.equal(isNonChatModel(id), false, id);
  }
});

test('isNonChatModel: third-party chat families are kept', () => {
  for (const id of ['deepseek-v4-pro', 'deepseek-v4-flash', 'glm-5.3', 'glm-4.7', 'kimi-k2.6', 'MiniMax-M2.5', 'openai/gpt-4o', 'anthropic/claude-sonnet-4']) {
    assert.equal(isNonChatModel(id), false, id);
  }
});

// ── supportsExplicitCache ──────────────────────────────────────────────────────

test('supportsExplicitCache: documented model families', () => {
  for (const id of ['qwen3.8-max', 'qwen3.8-max-0902', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3-coder-plus', 'qwen3-max', 'deepseek-v3.2', 'kimi-k2.6', 'glm-5.2']) {
    assert.equal(supportsExplicitCache(id), true, id);
  }
});

test('supportsExplicitCache: undocumented models are refused', () => {
  for (const id of ['deepseek-v4-pro', 'MiniMax-M2.5', 'glm-4.7', 'openai/gpt-4o', 'qwen-turbo']) {
    assert.equal(supportsExplicitCache(id), false, id);
  }
});

// ── applyExplicitCacheMarkers ──────────────────────────────────────────────────

const big = 'x'.repeat(4096); // 1024 tokens under the test estimator

test('applyExplicitCacheMarkers: off is a no-op', () => {
  const msgs = [{ role: 'system', content: big }, { role: 'user', content: 'hi' }];
  const r = applyExplicitCacheMarkers(msgs, 'off', est);
  assert.equal(r.markers, 0);
  assert.equal(r.messages, msgs); // same reference — untouched
});

test('applyExplicitCacheMarkers: system mode marks only the system message', () => {
  const msgs = [
    { role: 'system', content: big },
    { role: 'user', content: 'first question' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'second question' },
  ];
  const r = applyExplicitCacheMarkers(msgs, 'system', est);
  assert.equal(r.markers, 1);
  assert.ok(Array.isArray(r.messages[0].content));
  assert.deepEqual(r.messages[0].content[0].cache_control, { type: 'ephemeral' });
  // Input must not be mutated.
  assert.equal(typeof msgs[0].content, 'string');
  for (let i = 1; i < r.messages.length; i++) {
    assert.equal(typeof r.messages[i].content, 'string');
  }
});

test('applyExplicitCacheMarkers: auto adds a rolling marker on the last plain message', () => {
  const msgs = [
    { role: 'system', content: big },
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' },
  ];
  const r = applyExplicitCacheMarkers(msgs, 'auto', est);
  assert.equal(r.markers, 2);
  assert.ok(r.messages[0].content[0].cache_control);
  assert.ok(Array.isArray(r.messages[3].content));
  assert.deepEqual(r.messages[3].content[0].cache_control, { type: 'ephemeral' });
});

test('applyExplicitCacheMarkers: rolling marker skips assistant-with-tool_calls and tool messages', () => {
  const msgs = [
    { role: 'system', content: big },
    { role: 'user', content: 'run a tool' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] },
    { role: 'tool', content: 'tool output', tool_call_id: 'c1' },
  ];
  const r = applyExplicitCacheMarkers(msgs, 'auto', est);
  // System marked; the trailing tool/assistant-with-calls messages cannot host
  // a marker, so the rolling marker lands on the user message instead.
  assert.equal(r.markers, 2);
  assert.ok(r.messages[0].content[0].cache_control);
  assert.ok(Array.isArray(r.messages[1].content));
  assert.ok(r.messages[1].content[0].cache_control);
  // The tool message and the tool-call assistant stay untouched.
  assert.equal(typeof r.messages[2].content, 'object'); // still null
  assert.equal(typeof r.messages[3].content, 'string');
});

test('applyExplicitCacheMarkers: small prefixes get no marker (<1024 tokens)', () => {
  const msgs = [
    { role: 'system', content: 'short' },
    { role: 'user', content: 'hi' },
  ];
  const r = applyExplicitCacheMarkers(msgs, 'auto', est);
  assert.equal(r.markers, 0);
  assert.equal(typeof r.messages[0].content, 'string');
});

test('applyExplicitCacheMarkers: array content gets the marker on its last text block', () => {
  const msgs = [
    { role: 'system', content: big },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:...' } }] },
  ];
  const r = applyExplicitCacheMarkers(msgs, 'auto', est);
  assert.equal(r.markers, 2);
  assert.ok(r.messages[1].content[0].cache_control);
  assert.equal(r.messages[1].content[1].cache_control, undefined); // image block untouched
});

test('applyExplicitCacheMarkers: no system message — auto still marks the prefix end', () => {
  const msgs = [
    { role: 'user', content: big },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'again' },
  ];
  const r = applyExplicitCacheMarkers(msgs, 'auto', est);
  assert.equal(r.markers, 1);
  assert.ok(r.messages[2].content[0].cache_control);
});
