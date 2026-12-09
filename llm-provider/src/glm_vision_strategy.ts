import type * as vscode from "vscode";
import { AuthManager } from "./glm/auth";
import { createVisionService } from "./glm/vision_auto_service";
import type { AutomaticVisionStrategy } from "./shared/vision/processor";

/** GLM-only automatic model/connection/credential strategy injected into the public processor. */
export function createGlmAutomaticVisionStrategy(context: vscode.ExtensionContext): AutomaticVisionStrategy {
	const service = createVisionService(context, new AuthManager(context));
	return { get: (request) => service.get(request.context?.resource), reset: () => service.reset() };
}
