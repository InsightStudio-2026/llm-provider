import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const out = fileURLToPath(new URL('../out/', import.meta.url));
const callbacks = [];
const config = new Map();
const calls = [];
const commands = new Map();
let panel, handler, viewProviderId, viewProvider, sidebarView, sidebarHandler;
const disposable = () => ({ dispose() {} });
const vscode = {
  env: { language: 'en' }, ViewColumn: { One: 1 }, ConfigurationTarget: { Global: 1 },
  workspace: { getConfiguration: namespace => ({
    get: (key, fallback) => config.get(`${namespace}.${key}`) ?? fallback,
    inspect: key => ({ globalValue: config.get(`${namespace}.${key}`) }),
    update: async (key, value) => { config.set(`${namespace}.${key}`, value); callbacks.forEach(fn => fn()); },
  }), onDidChangeConfiguration: callback => { callbacks.push(callback); return disposable(); }, onDidChangeWorkspaceFolders: disposable },
  window: {
    onDidChangeActiveTextEditor: disposable,
    registerWebviewViewProvider: (id, provider) => {
      viewProviderId = id;
      viewProvider = provider;
      return disposable();
    },
    createWebviewPanel: (id, title, column, options) => {
      assert.equal(options.enableScripts, true); assert.deepEqual(options.localResourceRoots, []);
      panel = { title, reveal() {}, dispose() {}, onDidDispose: disposable, webview: {
        html: '', onDidReceiveMessage: callback => { handler = callback; return disposable(); }, postMessage: async message => calls.push(message),
      } }; return panel;
    },
  },
  commands: { registerCommand: (id, callback) => { commands.set(id, callback); return disposable(); }, executeCommand: async (...args) => calls.push(args) },
};
const modules = new Map();
function load(name) {
  if (modules.has(name)) return modules.get(name).exports;
  const module = { exports: {} }; modules.set(name, module);
  const localRequire = id => {
    if (id === 'vscode') return vscode;
    if (id === './chatgpt_auth') return { ChatGptAuthManager: class { async tryReadAsync() { return undefined; } }, defaultAuthFilePath: () => 'fixture' };
    if (id === './chatgpt_catalog') return { defaultCodexHome: () => 'fixture' };
    return id.startsWith('.') ? load(path.posix.normalize(path.posix.join(path.posix.dirname(name), id))) : require(id);
  };
  vm.runInThisContext(`(function(require,module,exports,process){${fs.readFileSync(path.join(out, name + '.js'),'utf8')}\n})`)(localRequire,module,module.exports,{env:{VSCODE_NLS_CONFIG:'{"osLocale":"zh-CN","userLocale":"en"}'}});
  return module.exports;
}
const secrets = { get: async () => 'secret-not-output', onDidChange: disposable };
const setup = load('setup').registerSetup({ secrets, subscriptions: [] });
await setup.show();
// The EDITOR language is authoritative (see ui_language.ts): the injected
// VSCODE_NLS_CONFIG still reports osLocale zh-CN, but vscode.env.language is
// 'en' — a Chinese OS must not drag an English editor into Chinese.
assert.match(panel.webview.html, /Set up your models/);
assert.ok(!panel.webview.html.includes('设置你的模型'), 'Chinese OS must not override an English editor');
// Flipping the editor language is what switches the page.
vscode.env.language = 'zh-cn';
await handler({ action: 'refresh' });
assert.match(panel.webview.html, /设置你的模型/);
for (const name of ['DeepSeek', 'GPT / ChatGPT', 'Qwen', 'GLM']) assert.ok(panel.webview.html.includes(name));
assert.match(panel.webview.html, /OAuth/);
assert.match(panel.webview.html, /不是 API Key 后端/);
assert.match(panel.webview.html, /未启用/);
assert.ok(!panel.webview.html.includes('secret-not-output'));
assert.ok(!panel.webview.html.includes('data-backend="chatgpt" data-action="apiKey"'));
await handler({ action:'configure', backend:'chatgpt' });
assert.deepEqual(calls.at(-1), ['workbench.action.openSettings','llmProvider.chatgpt']);
await handler({ action:'configure', backend:'qwen' });
assert.deepEqual(calls.at(-1), ['llmProvider.qwen.setApiKey']);
config.set('llmProvider.qwen.authMode', 'none');
await handler({ action: 'refresh' });
assert.match(panel.webview.html, /无需凭据/);
await handler({ action: 'configure', backend: 'qwen' });
assert.deepEqual(calls.at(-1), ['llmProvider.qwen.manageConnections']);
config.delete('llmProvider.qwen.authMode');
await handler({ action:'enable', backend:'qwen', enabled:true });
assert.equal(config.get('llmProvider.qwen.enabled'), true);
assert.match(panel.webview.html, /需要重新加载/);
await handler({ action:'language', value:'en' });
assert.match(panel.webview.html, /Set up your models/);
await handler({ action:'language', value:'zh-CN' });
assert.match(panel.webview.html, /设置你的模型/);
const count = calls.length;
await handler({ action:'configure', backend:'untrusted-command' });
assert.equal(calls.length, count);
assert.ok(commands.has('llmProvider.setup'));
assert.equal(viewProviderId, 'llmProvider.sidebarView');
assert.ok(viewProvider && typeof viewProvider.resolveWebviewView === 'function');
sidebarView = {
  title: '',
  onDidDispose: disposable,
  webview: {
    options: {},
    html: '',
    onDidReceiveMessage: callback => { sidebarHandler = callback; return disposable(); },
    postMessage: async message => calls.push(message),
  },
};
await viewProvider.resolveWebviewView(sidebarView);
assert.match(sidebarView.webview.html, /纯净对话策略（全后端）/);
assert.match(sidebarView.webview.html, /Gemini 订阅 \(Code Assist\)/);
await sidebarHandler({ action: 'presetStripDynamic' });
assert.equal(config.get('llmProvider.environmentContextMode'), 'stripDynamic');
assert.match(sidebarView.webview.html, /环境注入：已剥离动态标签/);
await sidebarHandler({ action: 'pristine' });
assert.equal(config.get('llmProvider.systemPromptMode'), 'override');
assert.equal(config.get('llmProvider.advertiseTools'), false);
assert.equal(config.get('llmProvider.environmentContextMode'), 'stripAll');
assert.match(sidebarView.webview.html, /纯净模式已开启/);
await sidebarHandler({ action: 'resetPolicy' });
assert.equal(config.get('llmProvider.systemPromptMode'), 'inherit');
assert.equal(config.get('llmProvider.advertiseTools'), true);
assert.equal(config.get('llmProvider.environmentContextMode'), 'inherit');
await sidebarHandler({ action: 'configure', backend: 'geminiCa' });
assert.deepEqual(calls.at(-1), ['llmProvider.gemini.subscription.login']);
const artifact = fileURLToPath(new URL('../../artifacts/acceptance/setup-zh.html', import.meta.url));
fs.mkdirSync(path.dirname(artifact),{recursive:true}); fs.writeFileSync(artifact,panel.webview.html);
console.log('Unified setup & sidebar view: editor-first language rule, prompt injection control, all auth flows, opt-in, overrides and command allowlist PASS');
