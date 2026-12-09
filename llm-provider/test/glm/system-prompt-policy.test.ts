import { afterEach, describe, expect, it } from 'vitest';
import * as vscode from 'vscode';
import { __clearConfigurationValues, __setConfigurationValue } from './support/vscode.mock';
import { applyChatRequestPolicy, type SystemPromptPolicySettings } from '../../src/unified_provider';

const SYSTEM = 3 as vscode.LanguageModelChatMessageRole;

function system(text: string): vscode.LanguageModelChatRequestMessage {
	return { role: SYSTEM, content: [new vscode.LanguageModelTextPart(text)], name: undefined } as never;
}
function user(text: string): vscode.LanguageModelChatRequestMessage {
	return vscode.LanguageModelChatMessage.User(text);
}
const HOST_SYSTEM = 'You are GitHub Copilot. Keep your answers short and impersonal.';
const CHAT_TITLE_SYSTEM = 'You are an expert in crafting ultra-compact titles for conversations.';

const settings = (overrides: Partial<SystemPromptPolicySettings>): SystemPromptPolicySettings => ({
	systemPromptMode: 'inherit',
	systemPromptText: '',
	advertiseTools: true,
	environmentContextMode: 'inherit',
	...overrides,
});

const tools = [{ name: 'read_file', description: 'd', inputSchema: { type: 'object' } }];

afterEach(() => {
	__clearConfigurationValues();
});

describe('applyChatRequestPolicy', () => {
	it('passes through untouched in inherit mode with tools advertised', () => {
		const messages = [system(HOST_SYSTEM), user('hi')];
		const options = { tools } as never;
		const result = applyChatRequestPolicy(messages, options, settings({}));
		expect(result.messages).toBe(messages);
		expect(result.options).toBe(options);
	});

	it('override replaces the host system turn and keeps user turns', () => {
		const result = applyChatRequestPolicy(
			[system(HOST_SYSTEM), user('hi')],
			{} as never,
			settings({ systemPromptMode: 'override', systemPromptText: 'Be yourself.' }),
		);
		expect(result.messages).toHaveLength(2);
		expect(result.messages[0].role).toBe(SYSTEM);
		expect(vscode.LanguageModelChatMessage as unknown).toBeTruthy();
		const text = (result.messages[0].content[0] as vscode.LanguageModelTextPart).value;
		expect(text).toBe('Be yourself.');
		expect((result.messages[1].content[0] as vscode.LanguageModelTextPart).value).toBe('hi');
	});

	it('override with empty text sends NO system turn at all', () => {
		const result = applyChatRequestPolicy(
			[system(HOST_SYSTEM), user('hi')],
			{} as never,
			settings({ systemPromptMode: 'override', systemPromptText: '   ' }),
		);
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0].role).toBe(vscode.LanguageModelChatMessageRole.User);
	});

	it('append joins the host system text and the custom text', () => {
		const result = applyChatRequestPolicy(
			[system(HOST_SYSTEM), user('hi')],
			{} as never,
			settings({ systemPromptMode: 'append', systemPromptText: 'Loosen up off-topic.' }),
		);
		const text = (result.messages[0].content[0] as vscode.LanguageModelTextPart).value;
		expect(text).toBe(`${HOST_SYSTEM}\n\nLoosen up off-topic.`);
	});

	it('append prepends a system turn when the host sent none', () => {
		const result = applyChatRequestPolicy(
			[user('hi')],
			{} as never,
			settings({ systemPromptMode: 'append', systemPromptText: 'extra' }),
		);
		expect(result.messages).toHaveLength(2);
		expect((result.messages[0].content[0] as vscode.LanguageModelTextPart).value).toBe('extra');
	});

	it('never rewrites auxiliary requests (chat-title keeps its host prompt)', () => {
		const messages = [system(CHAT_TITLE_SYSTEM), user(' convo')];
		const result = applyChatRequestPolicy(
			messages,
			{ tools } as never,
			settings({ systemPromptMode: 'override', systemPromptText: '', advertiseTools: false }),
		);
		expect(result.messages).toBe(messages);
		expect((result.options as { tools: unknown[] }).tools).toHaveLength(1);
	});

	it('strips the tool advertisement for real turns only', () => {
		const result = applyChatRequestPolicy(
			[user('hi')],
			{ tools } as never,
			settings({ advertiseTools: false }),
		);
		expect((result.options as { tools: unknown[] }).tools).toHaveLength(0);
	});

	it('reads the effective settings from configuration when omitted', () => {
		__setConfigurationValue('llmProvider.systemPromptMode', 'override');
		__setConfigurationValue('llmProvider.systemPromptText', 'from config');
		const result = applyChatRequestPolicy([system(HOST_SYSTEM), user('hi')], {} as never);
		expect((result.messages[0].content[0] as vscode.LanguageModelTextPart).value).toBe('from config');
	});
});

describe('applyChatRequestPolicy environment context', () => {
	const globalContext = user(
		'<environment_info>\nThe user\'s current OS is: Windows.\n</environment_info>\n<workspace_info>\n- LLM adapter/\n</workspace_info>\nUser prefers Chinese.',
	);
	const turnWithContext = user(
		'<context>\nThe current date is 2026-10-14.\n</context>\n<editorContext>\nThe user\'s current file is c:\\tmp\\a.ts. \n</editorContext>\n<reminderInstructions>\nBe terse.\n</reminderInstructions>\n<userRequest>\n你好呀\n</userRequest>',
	);

	it('stripDynamic removes per-turn tags but keeps the user query and the session-opening message', () => {
		const result = applyChatRequestPolicy(
			[globalContext, turnWithContext],
			{} as never,
			settings({ environmentContextMode: 'stripDynamic' }),
		);
		expect(result.messages).toHaveLength(2);
		expect((result.messages[0].content[0] as vscode.LanguageModelTextPart).value).toContain('Windows');
		const text = (result.messages[1].content[0] as vscode.LanguageModelTextPart).value;
		expect(text).not.toContain('editorContext');
		expect(text).not.toContain('current date');
		expect(text).not.toContain('Be terse');
		expect(text).toContain('<userRequest>');
		expect(text).toContain('你好呀');
	});

	it('stripAll also drops the session-opening environment message and unwraps <userRequest>', () => {
		const turnWithEmptyAttachments = user(
			'<attachments>\n</attachments>\n<context>\nThe current date is 2026-10-14.\n</context>\n<userRequest>\n你好呀\n</userRequest>',
		);
		const result = applyChatRequestPolicy(
			[globalContext, turnWithEmptyAttachments],
			{} as never,
			settings({ environmentContextMode: 'stripAll' }),
		);
		expect(result.messages).toHaveLength(1);
		const text = (result.messages[0].content[0] as vscode.LanguageModelTextPart).value.trim();
		expect(text).toBe('你好呀');
		expect(text).not.toContain('<userRequest>');
		expect(text).not.toContain('<attachments>');
	});

	it('keeps explicit file attachments (unknown tags are never touched)', () => {
		const withAttachment = user('<file path="x.ts">const a = 1;</file>\n<userRequest>看看这个</userRequest>');
		const result = applyChatRequestPolicy(
			[withAttachment],
			{} as never,
			settings({ environmentContextMode: 'stripAll' }),
		);
		const text = (result.messages[0].content[0] as vscode.LanguageModelTextPart).value;
		expect(text).toContain('<file path="x.ts">');
		expect(text).toContain('看看这个');
	});

	it('never strips auxiliary requests', () => {
		const titleTurn = user('<editorContext>file</editorContext> title this');
		const messages = [system(CHAT_TITLE_SYSTEM), titleTurn];
		const result = applyChatRequestPolicy(
			messages,
			{} as never,
			settings({ environmentContextMode: 'stripAll' }),
		);
		expect(result.messages).toBe(messages);
	});

	it('drops a turn that becomes empty after stripping', () => {
		const onlyContext = user('<editorContext>file</editorContext>');
		const result = applyChatRequestPolicy(
			[onlyContext, user('next')],
			{} as never,
			settings({ environmentContextMode: 'stripDynamic' }),
		);
		expect(result.messages).toHaveLength(1);
		expect((result.messages[0].content[0] as vscode.LanguageModelTextPart).value).toBe('next');
	});

	it('combines with systemPromptMode override for the near-raw scenario', () => {
		const result = applyChatRequestPolicy(
			[system(HOST_SYSTEM), globalContext, turnWithContext],
			{ tools } as never,
			settings({ systemPromptMode: 'override', systemPromptText: '', advertiseTools: false, environmentContextMode: 'stripAll' }),
		);
		expect(result.messages).toHaveLength(1);
		expect((result.messages[0].content[0] as vscode.LanguageModelTextPart).value).toContain('你好呀');
		expect((result.options as { tools: unknown[] }).tools).toHaveLength(0);
	});
});
