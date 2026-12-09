// UI language resolution.
//
// The EDITOR locale is authoritative: a user reading an English VS Code on a
// Chinese OS must get English extension text. The OS locale is only the
// fallback for hosts that report no editor language. An explicit
// `llmProvider.uiLanguage` choice overrides both.
import assert from 'node:assert/strict';
import { resolveUiLanguage, readOsLocale } from '../out/ui_language.js';

// Editor wins over OS.
assert.equal(resolveUiLanguage('auto', 'zh-CN', 'en'), 'en', 'English editor on Chinese OS → English');
assert.equal(resolveUiLanguage('auto', 'en-US', 'zh-cn'), 'zh-CN', 'Chinese editor on English OS → Chinese');
assert.equal(resolveUiLanguage('auto', 'en-US', 'zh-hans'), 'zh-CN', 'zh-hans editor locale');
assert.equal(resolveUiLanguage('auto', 'ja-JP', 'en'), 'en', 'unsupported editor locale → English');

// OS locale is the fallback when the host reports no editor language.
assert.equal(resolveUiLanguage('auto', undefined, 'zh-cn'), 'zh-CN');
assert.equal(resolveUiLanguage('auto', 'zh-CN', ''), 'zh-CN', 'blank editor locale falls back to OS');
assert.equal(resolveUiLanguage('auto', 'zh-CN', undefined), 'zh-CN');
assert.equal(resolveUiLanguage('auto', undefined, undefined), 'en');

// Explicit preference overrides both inputs.
assert.equal(resolveUiLanguage('en', 'zh-CN', 'zh-cn'), 'en');
assert.equal(resolveUiLanguage('zh-CN', 'en-US', 'en'), 'zh-CN');
assert.equal(resolveUiLanguage('auto', 'en-US', 'en'), 'en');

assert.equal(readOsLocale('{"osLocale":"zh-CN","userLocale":"en","resolvedLanguage":"en"}', 'en-US'), 'zh-CN');
assert.equal(readOsLocale('broken', 'zh-CN'), 'zh-CN');
console.log('UI language: editor-first resolution, OS fallback, explicit overrides PASS');
