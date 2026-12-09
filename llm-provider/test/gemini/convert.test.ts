import { describe, expect, it } from 'vitest';
import vscode from 'vscode';
import { convertMessages, describeContentsForLog, estimateFromContents, flattenToolTurns } from '../../src/gemini/convert';
import type { SignatureLookup } from '../../src/gemini/convert';

function signaturesOf(map: Record<string, string>): SignatureLookup {
	return {
		get(callId: string) {
			return map[callId];
		},
	};
}

function systemMessage(text: string): vscode.LanguageModelChatRequestMessage {
	return {
		role: 3 as unknown as vscode.LanguageModelChatMessageRole,
		content: [new vscode.LanguageModelTextPart(text)],
	} as vscode.LanguageModelChatRequestMessage;
}

describe('convertMessages', () => {
	it('extracts system text into systemInstruction', () => {
		const result = convertMessages(
			[systemMessage('You are helpful.'), vscode.LanguageModelChatMessage.User('hi')],
			signaturesOf({}),
		);
		expect(result.systemInstruction).toEqual({ role: 'user', parts: [{ text: 'You are helpful.' }] });
		expect(result.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
	});

	it('maps assistant turns to model role and drops empty text parts', () => {
		const result = convertMessages(
			[vscode.LanguageModelChatMessage.User('hi'), vscode.LanguageModelChatMessage.Assistant('')],
			signaturesOf({}),
		);
		expect(result.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
	});

	it('pairs tool results with function names by callId', () => {
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('call-1', 'read_file', { path: 'a.ts' })],
		} as vscode.LanguageModelChatRequestMessage;
		const toolResult = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('call-1', [new vscode.LanguageModelTextPart('contents')])],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([vscode.LanguageModelChatMessage.User('open it'), assistant, toolResult], signaturesOf({}));
		expect(result.contents).toEqual([
			{ role: 'user', parts: [{ text: 'open it' }] },
			{ role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read_file', args: { path: 'a.ts' } } }] },
			{
				role: 'user',
				parts: [{ functionResponse: { id: 'call-1', name: 'read_file', response: { result: 'contents' } } }],
			},
		]);
	});

	it('preserves structured JSON tool results as objects', () => {
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('call-2', 'lookup', {})],
		} as vscode.LanguageModelChatRequestMessage;
		const toolResult = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('call-2', [new vscode.LanguageModelTextPart('{"rows":3}')])],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([assistant, toolResult], signaturesOf({}));
		expect(result.contents[1].parts[0].functionResponse?.response).toEqual({ rows: 3 });
	});

	it('drops orphan tool results that cannot be paired', () => {
		const logged: string[] = [];
		const toolResult = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('orphanned', [new vscode.LanguageModelTextPart('x')])],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([toolResult], signaturesOf({}), (message) => logged.push(message));
		// An unmatched functionResponse is an invalid wire shape (Gemini 400) —
		// reconcile drops it, and the emptied turn goes with it.
		expect(result.contents).toEqual([]);
		expect(logged).toContain('gemini.tool_result.unpaired_call');
	});

	it('closes dangling calls with a placeholder response', () => {
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('call-1', 'search', { q: 'x' })],
		} as vscode.LanguageModelChatRequestMessage;
		const followUp = vscode.LanguageModelChatMessage.User('next question');
		const result = convertMessages(
			[vscode.LanguageModelChatMessage.User('go'), assistant, followUp],
			signaturesOf({}),
		);
		// Cancelled turn / compaction: the call never got its response. The
		// placeholder lands between the call and the following user turn.
		expect(result.contents).toEqual([
			{ role: 'user', parts: [{ text: 'go' }] },
			{ role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'search', args: { q: 'x' } } }] },
			{
				role: 'user',
				parts: [{ functionResponse: { id: 'call-1', name: 'search', response: { result: '(tool result unavailable)' } } }],
			},
			{ role: 'user', parts: [{ text: 'next question' }] },
		]);
	});

	it('pairs parallel same-name calls multiset-style and coalesces split user tool-result messages (1.5.52)', () => {
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [
				new vscode.LanguageModelToolCallPart('a:1', 'search', { q: 1 }),
				new vscode.LanguageModelToolCallPart('b/2', 'search', { q: 2 }),
			],
		} as vscode.LanguageModelChatRequestMessage;
		// VS Code delivers each parallel tool result in its own User message.
		const resultA = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('a:1', [new vscode.LanguageModelTextPart('r1')])],
		} as vscode.LanguageModelChatRequestMessage;
		const resultB = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('b/2', [new vscode.LanguageModelTextPart('r2')])],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([assistant, resultA, resultB], signaturesOf({}));
		// Coalesced into ONE user turn so Anthropic's single-turn tool_result
		// requirement holds, with sanitized matching ids (`:` and `/` → `_`).
		expect(result.contents).toHaveLength(2);
		expect(result.contents[0].parts.map((p) => p.functionCall?.id)).toEqual(['a_1', 'b_2']);
		expect(result.contents[1].parts).toHaveLength(2);
		expect(result.contents[1].parts.map((p) => p.functionResponse?.id)).toEqual(['a_1', 'b_2']);
		expect(result.contents[1].parts.every((part) => part.functionResponse?.name === 'search')).toBe(true);
	});

	it('recognizes parts delivered as plain objects (minified host classes)', () => {
		// Mirrors the VS Code 1.134 observation recorded in ../utils.ts: parts
		// can arrive off-class; structural guards must still recognize them.
		const userText = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [{ value: 'hi' }],
		} as never;
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [{ callId: 'c1', name: 'read_file', input: { path: 'a.ts' } }],
		} as never;
		const resultTurn = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [{ callId: 'c1', content: [{ value: 'plain ok' }] }],
		} as never;
		const result = convertMessages([userText, assistant, resultTurn], signaturesOf({}));
		expect(result.contents).toEqual([
			{ role: 'user', parts: [{ text: 'hi' }] },
			{ role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: { path: 'a.ts' } } }] },
			{ role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { result: 'plain ok' } } }] },
		]);
	});

	it('re-attached cached thought signatures onto matching function calls', () => {
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('call-9', 'search', { q: 'x' })],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([assistant], signaturesOf({ 'call-9': 'sig==abc' }));
		expect(result.contents[0].parts[0].thoughtSignature).toBe('sig==abc');
	});

	it('converts image data parts into inlineData', () => {
		const image = new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png');
		const message = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelTextPart('look'), image],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([message], signaturesOf({}));
		expect(result.contents[0].parts[1].inlineData).toEqual({
			data: 'AQID',
			mimeType: 'image/png',
		});
	});

	it('emits tool-result images as inlineData, never base64 inside functionResponse', () => {
		// 1.5.51 live: the door tokenizes the functionResponse payload as TEXT,
		// so base64 screenshots there pushed a 402K session past the 1M window
		// — every later turn then 400'd with "input token count exceeds the
		// maximum number of tokens allowed 1048576". Images ride as inlineData
		// siblings, which the API bills by resolution instead.
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('call-i', 'screenshot', {})],
		} as vscode.LanguageModelChatRequestMessage;
		const toolResult = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [
				new vscode.LanguageModelToolResultPart(
					'call-i',
					[new vscode.LanguageModelDataPart(new Uint8Array([9]), 'image/jpeg')] as unknown as readonly vscode.LanguageModelTextPart[],
				),
			],
		} as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([assistant, toolResult], signaturesOf({}));
		const turn = result.contents[1];
		// The structured response carries NO image bytes...
		expect(turn.parts[0].functionResponse?.response).toEqual({});
		expect(JSON.stringify(turn.parts[0].functionResponse)).not.toContain('CQ==');
		// ...they are a sibling inlineData part in the same tool-result turn.
		expect(turn.parts[1].inlineData).toEqual({ data: 'CQ==', mimeType: 'image/jpeg' });
	});

	it('drops cross-channel replay markers (stateful_marker) from history', () => {
		// Live 1.5.36: GLM-produced assistant turns carry `stateful_marker`
		// data parts; sent as inlineData they are tolerated by Gemini models
		// but 500 the door's Anthropic translation for claude-*. They must
		// not reach any request, while sibling calls/text survive.
		const assistant = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [
				new vscode.LanguageModelDataPart(new Uint8Array([7, 7]), 'stateful_marker'),
				new vscode.LanguageModelToolCallPart('call-r', 'memory', { q: 'x' }),
				new vscode.LanguageModelTextPart('done'),
			],
		} as vscode.LanguageModelChatRequestMessage;
		const user = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [
				new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'image/png'),
				// Structural fallback shape (minified host classes) is stripped too.
				{ mimeType: 'stateful_marker', data: new Uint8Array([9]) },
				new vscode.LanguageModelTextPart('hi'),
			],
		} as unknown as vscode.LanguageModelChatRequestMessage;
		const result = convertMessages([user, assistant], signaturesOf({}));
		const flatten = flattenToolTurns(result.contents);
		const inlineMimes = flatten.contents.flatMap((content) =>
			content.parts.flatMap((part) => (part.inlineData ? [part.inlineData.mimeType] : [])),
		);
		expect(inlineMimes).toEqual(['image/png']);
		expect(flatten.contents[1].parts.some((part) => part.text === 'done')).toBe(true);
	});

	it('resolves colliding BAIC call_XXXXX ids chronologically so later turns never inherit an earlier tool name (1.5.58)', () => {
		const turn1Call = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelToolCallPart('call_53332', 'multi_replace_string_in_file', {})],
		} as vscode.LanguageModelChatRequestMessage;
		const turn1Result = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('call_53332', [new vscode.LanguageModelTextPart('edited')])],
		} as vscode.LanguageModelChatRequestMessage;
		const turn2Call = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [
				new vscode.LanguageModelToolCallPart('call_10001', 'read_file', { path: 'a' }),
				new vscode.LanguageModelToolCallPart('call_53332', 'read_file', { path: 'b' }),
			],
		} as vscode.LanguageModelChatRequestMessage;
		const turn2ResultA = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('call_10001', [new vscode.LanguageModelTextPart('fa')])],
		} as vscode.LanguageModelChatRequestMessage;
		const turn2ResultB = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelToolResultPart('call_53332', [new vscode.LanguageModelTextPart('fb')])],
		} as vscode.LanguageModelChatRequestMessage;

		const { contents } = convertMessages([turn1Call, turn1Result, turn2Call, turn2ResultA, turn2ResultB], signaturesOf({}));
		expect(contents).toHaveLength(4);
		expect(contents[0].parts[0].functionCall).toMatchObject({ id: 'call_53332', name: 'multi_replace_string_in_file' });
		expect(contents[1].parts[0].functionResponse).toMatchObject({ id: 'call_53332', name: 'multi_replace_string_in_file' });
		expect(contents[2].parts.map((p) => p.functionCall?.name)).toEqual(['read_file', 'read_file']);
		expect(contents[3].parts.map((p) => p.functionResponse?.name)).toEqual(['read_file', 'read_file']);
		// And the second occurrence of call_53332 gets a distinct wire id
		expect(contents[2].parts[1].functionCall?.id).toBe('call_53332_3');
		expect(contents[3].parts[1].functionResponse?.id).toBe('call_53332_3');
	});
});

describe('describeContentsForLog', () => {
	it('summarizes parts without raw payloads', () => {
		const line = describeContentsForLog(
			[
				{ role: 'user', parts: [{ text: 'hello' }] },
				{ role: 'model', parts: [{ functionCall: { name: 'f', args: {} } }] },
			],
			{ role: 'user', parts: [{ text: 'sys' }] },
		);
		expect(line).toBe('system[text(3)] → user[text(5)] → model[call:f]');
	});

	it('labels tool-result payload size (the 1.5.51 overflow blind spot)', () => {
		// Tool results used to log as a bare `resp:name`, so a 1M-token overflow
		// could not be attributed to any part of the request from the log.
		const line = describeContentsForLog([
			{ role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { result: 'abcd' } } }] },
			{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] },
		]);
		expect(line).toContain('resp:read_file(');
		expect(line).toContain('inline:image/png(4)');
	});
});

describe('estimateFromContents', () => {
	const definition = { id: 'g', name: 'G', thinking: false, maxInputTokens: 1_000_000, maxOutputTokens: 64_000 };

	it('budgets inline images per image instead of counting their base64 length', () => {
		// 1.5.51: base64 counted as text reported gigabyte-scale estimates for a
		// few screenshots — and, before the converter fix, that really WAS the
		// context cost the door charged.
		const withImage = estimateFromContents(definition, [
			{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'A'.repeat(4_000_000) } }] },
		]);
		const withoutImage = estimateFromContents(definition, [{ role: 'user', parts: [{ text: 'x' }] }]);
		expect(withImage.estimatedToolTokens).toBe(512);
		expect(withoutImage.estimatedToolTokens).toBe(0);
		// Order of magnitude: 4MB of base64 must never read as ~1M tokens.
		expect(withImage.estimatedToolTokens).toBeLessThan(10_000);
	});
});
