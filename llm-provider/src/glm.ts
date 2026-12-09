import { registerShutdown } from "./runtime_lifecycle";
import { getDebugMode } from "./glm/config";
import * as vscode from "vscode";
import { GlmAdapter } from "./glm_adapter";
import { GLMChatProvider } from "./glm/provider";
import { registerCommands } from "./glm/runtime/commands";
import { registerActionUrls } from "./glm/runtime/actions";
import { registerMcp } from "./glm/runtime/mcp";
import { initImageStore } from "./shared/vision/image-store";
import { logger } from "./shared/logger";
import { getInstalledModelStatusBar } from "./model_status_bar";
import type { VisionProcessor } from "./vision_plugin";

/** A single GLM backend, including management, protocol, usage and optional vision/MCP. */
export function registerGlm(context: vscode.ExtensionContext, _userAgent: string, _output: vscode.LogOutputChannel, vision?: VisionProcessor): GlmAdapter | undefined {
  const owned: vscode.Disposable[] = [];
  const scope = createOwnedContext(context, owned);
  let adapter: GlmAdapter | undefined;
  const get = () => {
    if (!adapter) {
      adapter = new GlmAdapter(new GLMChatProvider(scope), owned, vision);
      void initImageStore(context.globalStorageUri).catch(error => logger.warn('Image store initialization failed', error));
      if (vscode.workspace.getConfiguration("llmProvider.glm").get<boolean>("mcp.enabled", false)) {registerMcp(scope, adapter.provider.authManager);}
    }
    return adapter.provider;
  };
  let debugMode = getDebugMode();
  _output.info(`GLM integration: version=${context.extension.packageJSON.version} vscode=${vscode.version} debugMode=${debugMode} extensionKind=${context.extension.extensionKind} remoteName=${vscode.env.remoteName ?? "none"} uiKind=${vscode.env.uiKind} platform=${process.platform} arch=${process.arch}`);
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('llmProvider.glm.debugMode')) { const previous = debugMode; debugMode = getDebugMode(); _output.info(`GLM debugMode: ${previous} -> ${debugMode}`); }
  }));
  registerShutdown(context, async () => { await adapter?.shutdown(); logger.dispose(); });
  registerCommands(context);
  registerActionUrls(context);
  const commands: Record<string, () => unknown> = {
    "llmProvider.glm.setApiKey": () => get().configureApiKey(),
    "llmProvider.glm.clearApiKey": () => get().clearApiKey(),
    "llmProvider.glm.queryUsage": () => get().queryUsage(),
    "llmProvider.glm.manageModels": () => get().manageModels(),
    "llmProvider.glm.setVisionModel": () => get().setVisionModel(),
  };
  for (const [command, callback] of Object.entries(commands)) {context.subscriptions.push(vscode.commands.registerCommand(command, callback));}
  getInstalledModelStatusBar()?.registerRefresher("glm", () => get().queryUsage());
  context.subscriptions.push({ dispose() { adapter?.dispose(); logger.dispose(); } });
  if (!vscode.workspace.getConfiguration("llmProvider.glm").get<boolean>("enabled", false)) {return undefined;}
  get();
  return adapter;
}

/** Clone the host context descriptors while owning an independent disposable list. */
function createOwnedContext(context: vscode.ExtensionContext, subscriptions: vscode.Disposable[]): vscode.ExtensionContext {
  const scope = Object.create(Object.getPrototypeOf(context)) as vscode.ExtensionContext;
  const descriptors = Object.fromEntries(
    Object.entries(Object.getOwnPropertyDescriptors(context)).filter(([key]) => key !== "subscriptions"),
  );
  Object.defineProperties(scope, descriptors);
  Object.defineProperty(scope, "subscriptions", {
    value: subscriptions,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  return scope;
}
