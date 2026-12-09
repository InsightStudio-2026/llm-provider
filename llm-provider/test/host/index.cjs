const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async function () {
  const evidence = { version: vscode.version, node: process.versions.node, mode: process.env.LLM_ADAPTER_HOST_MODE, checks: [] };
  evidence.locales = { editor: vscode.env.language, host: JSON.parse(process.env.VSCODE_NLS_CONFIG || '{}').osLocale };
  const resultPath = process.env.LLM_ADAPTER_HOST_RESULT;
  const originalFetch = globalThis.fetch;
  let externalRequests = 0;
  // Real extension-host APIs; explicitly deny all provider network requests.
  globalThis.fetch = async () => { externalRequests++; throw new Error('Host acceptance forbids external requests'); };
  try {
    const extension = vscode.extensions.getExtension('InsightStudio-2026.llm-provider');
    assert.ok(extension, 'development extension discovered');
    evidence.extensionVersion = extension.packageJSON.version;
    evidence.engines = extension.packageJSON.engines;
	const chinese = text => typeof text === 'string' && /\p{Script=Han}/u.test(text);
	assert.ok(chinese(extension.packageJSON.description), 'extension summary is Chinese in this editor locale');
	for (const command of extension.packageJSON.contributes.commands) assert.ok(chinese(command.title), `localized command ${command.command}`);
	const settings = extension.packageJSON.contributes.configuration.properties;
	for (const [key, value] of Object.entries(settings)) assert.ok(chinese(value.markdownDescription || value.description), `localized setting ${key}`);
	evidence.localization = { commands: extension.packageJSON.contributes.commands.length, settings: Object.keys(settings).length, chinese: true };
    evidence.hostCapabilities = {
      languageModelProvider: typeof vscode.lm.registerLanguageModelChatProvider === 'function',
      dataPart: typeof vscode.LanguageModelDataPart === 'function',
      mcpProvider: typeof vscode.lm.registerMcpServerDefinitionProvider === 'function',
      thinkingPart: typeof vscode.LanguageModelThinkingPart === 'function',
    };
    await extension.activate();
    assert.equal(extension.isActive, true);
    evidence.checks.push('actual extension activation');
    // Execute the packaged auth implementation in the real host with synthetic
    // files and transport. Neither the profile's nor the user's OAuth is used.
    const { ChatGptAuthManager } = require(path.join(extension.extensionPath, 'out/chatgpt_auth.js'));
    const fixturePath = path.join(path.dirname(resultPath), 'oauth-race-fixture.json');
    const jwt = exp => `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`;
    const nowSeconds = Math.floor(Date.now() / 1000);
    fs.writeFileSync(fixturePath, JSON.stringify({ tokens: { access_token: jwt(nowSeconds - 1), refresh_token: 'fixture-old', account_id: 'fixture-account' } }));
    let releaseRefresh, refreshStarted;
    const started = new Promise(resolve => { refreshStarted = resolve; });
    const finish = new Promise(resolve => { releaseRefresh = resolve; });
    let refreshCalls = 0;
    const options = { authPath: fixturePath, autoRefresh: () => true, log() {}, refreshTransport: async () => {
      refreshCalls++; refreshStarted(); await finish;
      return { status: 200, body: JSON.stringify({ access_token: jwt(nowSeconds + 86400), refresh_token: 'fixture-new' }) };
    } };
    const authA = new ChatGptAuthManager(options), authB = new ChatGptAuthManager(options);
    const firstRefresh = authA.ensureFreshAsync(); await started;
    const waiter = authB.ensureFreshAsync();
    releaseRefresh();
    const refreshedTokens = await Promise.all([firstRefresh, waiter, authA.recoverFrom401Async()]);
    assert.equal(refreshCalls, 1);
    assert.ok(refreshedTokens.every(snapshot => snapshot.refreshToken === 'fixture-new'));
    assert.equal(fs.existsSync(fixturePath + '.insight-lock'), false);
    evidence.checks.push('packaged GPT proactive/401 refresh coordination uses one synthetic HTTP exchange and releases its lock');
    const commands = new Set(await vscode.commands.getCommands(true));
    for (const command of extension.packageJSON.contributes.commands) assert.ok(commands.has(command.command), command.command);
    evidence.checks.push('all contributed commands registered');
	for (const filename of ['README.en.md', 'CHANGELOG.en.md']) assert.ok(fs.existsSync(path.join(extension.extensionPath, filename)), `packaged English option ${filename}`);
	assert.match(fs.readFileSync(path.join(extension.extensionPath, 'README.md'), 'utf8'), /开始使用与重新打开设置/);
	assert.match(fs.readFileSync(path.join(extension.extensionPath, 'CHANGELOG.md'), 'utf8'), /更改日志/);
	await vscode.commands.executeCommand('llmProvider.openEnglishReadme');
	await vscode.commands.executeCommand('llmProvider.openEnglishChangelog');
	evidence.checks.push('Chinese manifest/settings loaded in English editor; Chinese release documents and offline English preview commands available');
	const { publicQwenModelId, parseQwenModelId } = require(path.join(extension.extensionPath, 'out/qwen/identity.js'));
	const collisionFixture = [publicQwenModelId('default', false, 'qwen/team/model'), publicQwenModelId('team', false, 'model')];
	assert.equal(new Set(collisionFixture).size, 2);
	assert.equal(parseQwenModelId(collisionFixture[0]).raw, 'qwen/team/model');
	const { QwenStreamNormalizer } = require(path.join(extension.extensionPath, 'out/qwen/stream.js'));
	const normalizer = new QwenStreamNormalizer();
	normalizer.normalize({ choices: [{ delta: { content: '<thi' } }] });
	const normalized = normalizer.normalize({ choices: [{ delta: { content: 'nk>reason</think>visible' }, finish_reason: 'stop' }] });
	assert.equal(normalized.choices[0].delta.reasoning_content, 'reason');
	assert.equal(normalized.choices[0].delta.content, 'visible');
	const { AuthManager } = require(path.join(extension.extensionPath, 'out/glm/auth.js'));
	const { buildServerDefinitions } = require(path.join(extension.extensionPath, 'out/glm/mcp/build.js'));
	const { resolveServerDefinition } = require(path.join(extension.extensionPath, 'out/glm/mcp/resolve.js'));
	const { BUILTIN_MCP_SERVERS } = require(path.join(extension.extensionPath, 'out/glm/mcp/builtin.js'));
	const fixtureSecrets = new Map();
	const fixtureAuth = new AuthManager({ secrets: { get: async key => fixtureSecrets.get(key), store: async (key, value) => fixtureSecrets.set(key, value) } });
	await fixtureAuth.setApiKey('china-coding', 'fixture-official-mcp');
	const [mcpFixture] = buildServerDefinitions({ reader: { ...BUILTIN_MCP_SERVERS['web-reader'], enabled: true } });
	const mcpCancellation = new vscode.CancellationTokenSource();
	const resolvedMcp = await resolveServerDefinition(mcpFixture, fixtureAuth, mcpCancellation.token);
	mcpCancellation.dispose();
	assert.equal(resolvedMcp.headers.Authorization, 'Bearer fixture-official-mcp');
	evidence.checks.push('packaged Qwen identity and split-thinking decoder; real-host MCP definition with synthetic official credential');
    await vscode.commands.executeCommand('llmProvider.setup');
    evidence.checks.push('unified setup webview opens in actual host');
    const models = await vscode.lm.selectChatModels({ vendor: 'llm-provider' });
    const ids = models.map(model => model.id);
    assert.ok(ids.includes('deepseek-v4-pro'), JSON.stringify(ids));
    assert.ok(ids.includes('gpt-host-fixture'), 'GPT uses the isolated synthetic catalog');
    const enabled = process.env.LLM_ADAPTER_HOST_MODE === 'enabled';
    assert.equal(ids.includes('qwen3.8-max'), enabled);
    assert.equal(ids.includes('glm-5.3'), enabled);
    evidence.models = ids;
    evidence.checks.push('real LM API model discovery and enabled/disabled defaults');
    await vscode.commands.executeCommand('llmProvider.qwen.clearApiKey');
    await vscode.commands.executeCommand('deepseekv4.clearSession');
    await vscode.commands.executeCommand('deepseekv4.clearReasoningCache');
    evidence.checks.push('non-interactive clear commands in isolated SecretStorage/Memento');
    if (enabled) {
      const qwen = models.find(model => model.id === 'qwen3.8-max');
      await assert.rejects(async () => {
        const response = await qwen.sendRequest([vscode.LanguageModelChatMessage.User('No credentials fixture')]);
        for await (const _part of response.stream) { /* Consume deferred host-side failures. */ }
      }, /key|permission|configured|access/i);
      await vscode.workspace.getConfiguration('llmProvider.qwen').update('models', [], vscode.ConfigurationTarget.Global);
      let refreshed = [];
      for (let attempt = 0; attempt < 20; attempt++) {
        refreshed = await vscode.lm.selectChatModels({ vendor: 'llm-provider' });
        if (!refreshed.some(model => model.id.startsWith('qwen'))) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(!refreshed.some(model => model.id.startsWith('qwen')));
      assert.ok(refreshed.some(model => model.id === 'glm-5.3'));
      evidence.checks.push('missing credentials rejected; live config refresh preserves other backends');
      await vscode.workspace.getConfiguration('llmProvider.qwen').update('models', null, vscode.ConfigurationTarget.Global);
      await vscode.workspace.getConfiguration('llmProvider.qwen').update('channel', 'codingChina', vscode.ConfigurationTarget.Global);
      for (let attempt = 0; attempt < 20; attempt++) {
        refreshed = await vscode.lm.selectChatModels({ vendor: 'llm-provider' });
        if (refreshed.some(model => model.id === 'qwen3.7-plus')) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(refreshed.some(model => model.id === 'qwen3.7-plus'));
      assert.ok(!refreshed.some(model => model.id === 'qwen3.8-max'));
      evidence.checks.push('actual channel switch refreshes channel-specific catalog');

      const rawGlmIds = ['team-coder', 'glm/team-coder', '~glm%2Fteam-coder', '~', 'org/模型😀'];
      const expectedIds = ['glm/team-coder', 'glm/~glm%2Fteam-coder', 'glm/~~glm%252Fteam-coder', 'glm/~~', 'glm/org/模型😀'];
      await vscode.workspace.getConfiguration('llmProvider.glm').update('modelManagement', {
        version: 1,
        customModels: Object.fromEntries(rawGlmIds.map((id, i) => [id, { name: `Identity fixture ${i}`, thinking: false, maxInputTokens: 10000, maxOutputTokens: 1000 }])),
      }, vscode.ConfigurationTarget.Global);
      for (let attempt = 0; attempt < 30; attempt++) {
        refreshed = await vscode.lm.selectChatModels({ vendor: 'llm-provider' });
        if (expectedIds.every(id => refreshed.some(model => model.id === id))) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      for (const id of expectedIds) {
        const matching = refreshed.filter(model => model.id === id);
        assert.equal(matching.length, 1, `unique GLM identity: ${id}`);
        assert.ok(await matching[0].countTokens('identity probe') > 0, `token route: ${id}`);
        await assert.rejects(async () => {
          const response = await matching[0].sendRequest([vscode.LanguageModelChatMessage.User('No credentials fixture')]);
          for await (const _part of response.stream) { /* Fully consume errors. */ }
        }, /key|permission|configured|access|密钥/i, `auth rejection rather than NotFound: ${id}`);
      }
      assert.ok(refreshed.some(model => model.id === 'gpt-host-fixture'));
      assert.ok(refreshed.some(model => model.id === 'deepseek-v4-pro'));
      evidence.glmIdentityFixtures = expectedIds;
      evidence.checks.push('GLM reserved-marker and Unicode IDs coexist; actual token and missing-key request routing succeeds for each');
      const glmConfig = vscode.workspace.getConfiguration('llmProvider.glm');
      const management = glmConfig.get('modelManagement');
      await glmConfig.update('modelManagement', { ...management, defaultConnection: { endpoint: 'international-standard', baseUrl: 'https://setup-fixture.example/v1' } }, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('llmProvider.setup');
      await glmConfig.update('modelManagement', management, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('llmProvider.setup');
      evidence.checks.push('setup rerenders under international/custom GLM connection and after restoring the default without provider requests');

      // Exercise actual old/new host request serialization, not just activation.
      // Only this reserved fixture URL is accepted; there is no network or key.
      const qwenConfig = vscode.workspace.getConfiguration('llmProvider.qwen');
      const oldAuthMode = qwenConfig.inspect('authMode')?.globalValue;
      const oldBaseUrls = qwenConfig.inspect('baseUrls')?.globalValue;
      const deniedFetch = globalThis.fetch;
      let fixtureRequests = 0;
      try {
        await qwenConfig.update('baseUrls', { ...(oldBaseUrls || {}), codingChina: 'https://qwen-compatibility.invalid/v1' }, vscode.ConfigurationTarget.Global);
        await qwenConfig.update('authMode', 'none', vscode.ConfigurationTarget.Global);
        globalThis.fetch = async (url, init) => {
          if (String(url) !== 'https://qwen-compatibility.invalid/v1/chat/completions') return deniedFetch(url, init);
          fixtureRequests++;
          assert.equal(new Headers(init.headers).has('Authorization'), false);
          const body = JSON.parse(init.body);
          assert.ok(body.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')));
          assert.equal(body.tools[0].function.name, 'fixture_tool');
          const chunks = [
            { choices: [{ delta: { reasoning_content: 'fixture reasoning' } }] },
            { choices: [{ delta: { content: 'compatibility reply' } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'compat-call', function: { name: 'fixture_tool', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
            { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } } },
          ];
          return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        };
        const [model] = await vscode.lm.selectChatModels({ vendor: 'llm-provider', id: 'qwen3.7-plus' });
        const response = await model.sendRequest([vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelTextPart('Use the fixture tool to inspect this image.'),
          new vscode.LanguageModelDataPart(new Uint8Array(fs.readFileSync(path.join(extension.extensionPath, 'assets/icon.png'))), 'image/png'),
        ])], { tools: [{ name: 'fixture_tool', description: 'Fixture only', inputSchema: { type: 'object', properties: {} } }] });
        const parts = [];
        for await (const part of response.stream) parts.push(part);
        assert.ok(parts.some(part => part instanceof vscode.LanguageModelTextPart && part.value.includes('compatibility reply')));
        assert.ok(parts.some(part => part instanceof vscode.LanguageModelToolCallPart && part.callId === 'compat-call'));
        const thinkingParts = evidence.hostCapabilities.thinkingPart ? parts.filter(part => part instanceof vscode.LanguageModelThinkingPart).length : 0;
        const usageParts = parts.filter(part => part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage').length;
        if (evidence.hostCapabilities.thinkingPart) assert.ok(thinkingParts > 0, 'host receives native thinking parts');
        else assert.ok(parts.some(part => part instanceof vscode.LanguageModelTextPart && part.value.includes('Thinking...')), 'host receives the thinking fallback');
        assert.ok(usageParts > 0, 'host receives usage data parts');
        assert.equal(fixtureRequests, 1);
        evidence.requestFixture = { requests: fixtureRequests, thinkingParts, usageParts, partTypes: [...new Set(parts.map(part => part.constructor.name))] };
        evidence.checks.push('actual LM request API transports image input, streamed text, thinking parts or fallback, tool call and usage through a synthetic Qwen endpoint');
      } finally {
        globalThis.fetch = deniedFetch;
        await qwenConfig.update('authMode', oldAuthMode, vscode.ConfigurationTarget.Global);
        await qwenConfig.update('baseUrls', oldBaseUrls, vscode.ConfigurationTarget.Global);
      }
    }
    assert.equal(externalRequests, 0, 'activation and missing-key paths make no provider requests');
	await require(path.join(extension.extensionPath, 'out/extension.js')).deactivate();
	assert.equal(externalRequests, 0, 'shutdown makes no provider requests');
	evidence.checks.push('awaited packaged extension deactivate completes');
    evidence.passed = true;
  } catch (error) {
    evidence.passed = false;
    evidence.error = String(error?.stack || error?.message || JSON.stringify(error));
    throw error;
  } finally {
    globalThis.fetch = originalFetch;
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, JSON.stringify(evidence, null, 2));
  }
};
