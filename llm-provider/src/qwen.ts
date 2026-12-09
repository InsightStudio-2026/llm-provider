import * as vscode from "vscode";
import { DeepSeekV4ChatModelProvider } from "./provider";
import {
	createQwenDescriptor,
	QWEN_CONFIG,
	QWEN_MANAGE_COMMAND,
	QWEN_CLEAR_COMMAND,
	storeQwenKey,
} from "./qwen_backend";
import { selectedQwenChannel } from "./qwen_channels";
import { QwenRegistry } from "./qwen/registry";
import { registerQwenManagement } from "./qwen/management";
import type { VisionProcessor } from "./vision_plugin";

/** Commands remain discoverable when disabled; enabling takes effect on reload. */
export function registerQwen(
	context: vscode.ExtensionContext,
	userAgent: string,
	output: vscode.LogOutputChannel,
	vision?: VisionProcessor
): DeepSeekV4ChatModelProvider | undefined {
	const registry = new QwenRegistry(context);
	context.subscriptions.push(registry);
	registerQwenManagement(context, registry);
	context.subscriptions.push(
		vscode.commands.registerCommand(QWEN_MANAGE_COMMAND, () => storeQwenKey(context.secrets)),
		vscode.commands.registerCommand(QWEN_CLEAR_COMMAND, () => context.secrets.delete(selectedQwenChannel().secretKey))
	);
	if (!vscode.workspace.getConfiguration(QWEN_CONFIG).get<boolean>("enabled", false)) {
		return undefined;
	}
	const changes = new vscode.EventEmitter<void>();
	const provider = new DeepSeekV4ChatModelProvider(
		createQwenDescriptor(context.secrets, changes.event, registry),
		context.secrets,
		userAgent,
		output,
		context.globalState,
		undefined,
		vision,
		context.globalStorageUri?.fsPath,
	);
	context.subscriptions.push(
		changes,
		provider,
		registry.onDidChange(() => {
			provider.contextUsage.clear("catalog-or-credential-change");
			changes.fire();
		}),
		context.secrets.onDidChange((event) => {
			if (event.key.startsWith("llmProvider.qwen.") && event.key !== selectedQwenChannel().secretKey) {
				provider.contextUsage.clear("connection-credential-change");
				changes.fire();
			}
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (
				event.affectsConfiguration(`${QWEN_CONFIG}.channel`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.baseUrls`)
			) {
				provider.contextUsage.clear("channel-change");
			}
			if (
				event.affectsConfiguration(`${QWEN_CONFIG}.authMode`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.transport`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.defaultThinking`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.models`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.reasoningEffort`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.channel`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.baseUrls`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.customModels`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.connections`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.modelDefinitions`) ||
				event.affectsConfiguration(`${QWEN_CONFIG}.modelOverrides`)
			) {
				changes.fire();
			}
		})
	);
	if (vscode.workspace.getConfiguration(QWEN_CONFIG).get<boolean>("discoverOnStartup", false)) {
		void registry
			.refresh(new AbortController().signal)
			.then((result) => {
				if (vscode.workspace.getConfiguration(QWEN_CONFIG).get("notifyOnDiscovery", true)) {
					void vscode.window.showInformationMessage(
						result.map((item) => `${item.connection}: ${item.error ?? item.count}`).join(" · ")
					);
				}
			})
			.catch((error) => output.appendLine(`Qwen discovery: ${error instanceof Error ? error.message : String(error)}`));
	}
	return provider;
}
