import * as vscode from "vscode";
import type { BackendDescriptor } from "./backend";

// Menu contributions are static. The clicked command identifies the source model
// even on hosts which strip the chat widget from extension command arguments.
export function registerSpeedButtons(context: vscode.ExtensionContext, gpt: BackendDescriptor, log: (s: string) => void): void {
	const prefix = 'llmProvider.speed.';
	const commands: { command: string }[] = context.extension.packageJSON.contributes.commands;
	for (const { command } of commands.filter(c => c.command.startsWith(prefix))) {
		const [surface, direction, slug] = command.slice(prefix.length).split(':');
		context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
			const fast = (await gpt.listModels()).find(m => m.apiModel === slug && m.serviceTier === 'priority');
			if (!fast) { throw new Error(`当前目录不再支持 ${slug} Fast。`); }
			const id = direction === 'on' ? fast.id : slug;
			const modelSelector = surface === 'agent'
				? { vendor: 'agent-host-copilotcli', id: `llm-provider/${id}` }
				: { vendor: 'llm-provider', family: gpt.vendor, id };
			// changeModel broadcasts to every widget; open with only a selector
			// selects in the active composer without a query, picker or submission.
			await vscode.commands.executeCommand('workbench.action.chat.open', { modelSelector });
		}));
	}
	const refresh = async () => {
		const ids = (await gpt.listModels()).filter(m => m.serviceTier === 'priority')
			.flatMap(m => [m.id, m.apiModel, `llm-provider/${m.id}`, `llm-provider/${m.apiModel}`]);
		await vscode.commands.executeCommand('setContext', 'llmProvider.fastPickerModels', ids);
	};
	const update = () => { void refresh().catch(e => log(`[fast button] ${String(e)}`)); };
	update();
	if (gpt.onCatalogChange) { context.subscriptions.push(gpt.onCatalogChange(update)); }
}
