import * as vscode from "vscode";
import { createEndpointVisionDescriber } from "./shared/vision/sources/endpoint";
import { VisionProxyConfigStore, onDidChangeVisionProxy } from "./shared/vision/sources/endpoint/config";
import { createVSCodeLanguageModelVisionDescriberGetter } from "./shared/vision/sources/vscode";
import { openVisionProxyPanel } from "./shared/vision/ui/panel";
import type { VisionDescriber } from "./shared/vision/types";

export type AutomaticVisionProvider = () => Promise<VisionDescriber | undefined>;

/** Public proxy source selection. Backend-specific automatic selection is injected. */
export function createSharedVisionService(context: vscode.ExtensionContext, automatic?: AutomaticVisionProvider) {
	const store = new VisionProxyConfigStore(context);
	const vscodeLm = createVSCodeLanguageModelVisionDescriberGetter();
	context.subscriptions.push(onDidChangeVisionProxy(() => vscodeLm.reset()));
	return {
		reset: () => vscodeLm.reset(),
		async get(): Promise<VisionDescriber | undefined> {
			const source = store.getSource();
			if (source === "api-endpoint") {
				const config = store.getConfig();
				return config ? createEndpointVisionDescriber(config, await store.getApiKey(config)) : undefined;
			}
			if (source === "vscode-lm") {
				return vscodeLm.get();
			}
			if (source === "auto" || source === undefined) {
				const selected = await automatic?.();
				return selected ?? vscodeLm.get();
			}
			return undefined;
		},
		openConfiguration: () => openVisionProxyPanel(context, { onDidChange: () => vscodeLm.reset() }),
	};
}
