import * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import { ActiveRequests, registerShutdown, shutdownRuntime } from '../../src/runtime_lifecycle';

describe('awaited shutdown', () => {
	it('cancels concurrent work, waits for its cleanup, and refuses new work', async () => {
		const requests = new ActiveRequests(); const parent = new vscode.CancellationTokenSource();
		const completed: string[] = [];
		const work = (name: string) => requests.run(parent.token, token => new Promise<void>(resolve => {
			token.onCancellationRequested(() => { queueMicrotask(() => { completed.push(name); resolve(); }); });
		}));
		const a = work('a'); const b = work('b'); await Promise.resolve();
		await requests.shutdown(); await Promise.all([a, b]); expect(completed.sort()).toEqual(['a', 'b']);
		await expect(work('late')).rejects.toHaveProperty('name', 'AbortError'); parent.dispose();
	});
	it('uses the same shutdown promise for synchronous dispose and deactivate', async () => {
		const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
		let calls = 0; let complete: (() => void) | undefined;
		registerShutdown(context, () => { calls++; return new Promise<void>(resolve => { complete = resolve; }); });
		context.subscriptions[0].dispose(); const shutdown = shutdownRuntime(); await Promise.resolve();
		expect(calls).toBe(1); complete!(); await shutdown; expect(calls).toBe(1);
	});
});
