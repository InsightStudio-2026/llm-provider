import * as vscode from "vscode";
import { classifyRequestKind, isReportableContextRequest } from "./request_kind";

/** Runtime value of the System chat role (not in the stable typings; same
 * convention as the GLM/Gemini backends' local constants). */
const SYSTEM_ROLE = 3 as vscode.LanguageModelChatMessageRole;

export interface SystemPromptPolicySettings {
	readonly systemPromptMode: "inherit" | "append" | "override";
	readonly systemPromptText: string;
	readonly advertiseTools: boolean;
	readonly environmentContextMode: EnvironmentContextMode;
}

/** How much of the host's injected environment context reaches the model.
 * The host (Copilot) injects IDE state into USER turns as XML-style tags:
 *  - per-turn dynamic tags: <editorContext>, <context> (date/terminal/todo),
 *    <reminderInstructions>, <customizationsUpdate>, <additional_skills_reminder>;
 *  - a session-opening static message (GlobalAgentContext) that begins with
 *    <environment_info> and carries OS, workspace_info (folder structure),
 *    user preferences and memory.
 * The user's own query lives in <userRequest> / untagged text and is always
 * kept. Tag formats verified against the local fork's agentPrompt.tsx. */
export type EnvironmentContextMode = "inherit" | "stripDynamic" | "stripAll";

/** Tags stripped by stripDynamic (per-turn IDE state). */
const DYNAMIC_CONTEXT_TAGS = [
	"editorContext",
	"context",
	"reminderInstructions",
	"customizationsUpdate",
	"additional_skills_reminder",
] as const;

/** Opening marker of the session-start GlobalAgentContext message. */
const GLOBAL_CONTEXT_MARKER = "<environment_info>";

function readPolicySettings(): SystemPromptPolicySettings {
	const config = vscode.workspace.getConfiguration("llmProvider");
	const mode = config.get<string>("systemPromptMode", "inherit");
	const envMode = config.get<string>("environmentContextMode", "inherit");
	return {
		systemPromptMode: mode === "append" || mode === "override" ? mode : "inherit",
		systemPromptText: config.get<string>("systemPromptText", "") ?? "",
		advertiseTools: config.get<boolean>("advertiseTools", true),
		environmentContextMode: envMode === "stripDynamic" || envMode === "stripAll" ? envMode : "inherit",
	};
}

function textOfMessage(message: vscode.LanguageModelChatRequestMessage): string {
	return ((message.content ?? []) as readonly unknown[])
		.map((part) =>
			part instanceof vscode.LanguageModelTextPart
				? part.value
				: typeof (part as { value?: unknown })?.value === "string"
					? ((part as { value: string }).value as string)
					: "",
		)
		.join("");
}

/** Text parts are rebuilt with the REAL constructor so downstream instanceof
 * checks (vision routing, GLM conversion) keep holding. */
function systemMessage(text: string): vscode.LanguageModelChatRequestMessage {
	return {
		role: SYSTEM_ROLE,
		content: [new vscode.LanguageModelTextPart(text)],
		name: undefined,
	} as unknown as vscode.LanguageModelChatRequestMessage;
}

function isSystemMessage(message: vscode.LanguageModelChatRequestMessage): boolean {
	return (
		message.role !== vscode.LanguageModelChatMessageRole.User &&
		message.role !== vscode.LanguageModelChatMessageRole.Assistant
	);
}

function firstText(messages: readonly vscode.LanguageModelChatRequestMessage[]): string {
	for (const message of messages) {
		const text = textOfMessage(message);
		if (text) {
			return text;
		}
	}
	return "";
}

function lastUserText(messages: readonly vscode.LanguageModelChatRequestMessage[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== vscode.LanguageModelChatMessageRole.User) {
			continue;
		}
		const text = textOfMessage(message);
		if (text) {
			return text;
		}
	}
	return "";
}

/** Remove every whitelisted dynamic-context tag region from a text value,
 * plus empty <attachments> shells injected when no attachment is present. */
function stripDynamicContextTags(value: string): string {
	let result = value;
	for (const tag of DYNAMIC_CONTEXT_TAGS) {
		result = result.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, "g"), "");
	}
	result = result.replace(/<attachments>\s*<\/attachments>/g, "");
	return result;
}

/** In stripAll (pristine) mode, also unwrap the host's <userRequest>...</userRequest>
 * envelope so the model receives the user's raw text without XML framing. */
function stripAllContextTags(value: string): string {
	return stripDynamicContextTags(value).replace(/<userRequest>\s*([\s\S]*?)\s*<\/userRequest>/g, "$1");
}

/** Rebuild a message with its text parts stripped; returns undefined when
 * nothing visible remains. Text parts are rebuilt with the REAL constructor
 * so downstream instanceof checks keep holding. */
function rebuildWithStrippedText(
	message: vscode.LanguageModelChatRequestMessage,
	transform: (value: string) => string,
): vscode.LanguageModelChatRequestMessage | undefined {
	let changed = false;
	const content: unknown[] = [];
	for (const part of (message.content ?? []) as readonly unknown[]) {
		const value =
			part instanceof vscode.LanguageModelTextPart
				? part.value
				: typeof (part as { value?: unknown })?.value === "string"
						? (part as { value: string }).value
						: undefined;
		if (value === undefined) {
			content.push(part);
			continue;
		}
		const stripped = transform(value);
		if (stripped === value) {
			content.push(part);
			continue;
		}
		changed = true;
		if (stripped.trim().length > 0) {
			content.push(new vscode.LanguageModelTextPart(stripped));
		}
	}
	if (!changed) {
		return message;
	}
	return content.length > 0 ? ({ ...message, content } as vscode.LanguageModelChatRequestMessage) : undefined;
}

/**
 * Host-prompt policy, applied in the unified layer so every backend shares
 * it identically. REAL conversation turns only: the classification (and the
 * auxiliary requests' own behaviour) depends on the host's original system
 * text, so auxiliary turns always pass through untouched.
 *
 * - append: keep the host system prompt, append the user's text to it (or
 *   prepend a system turn when the host sent none);
 * - override: REPLACE every host system turn with the user's text — with an
 *   empty text the system turn is dropped entirely, so the wire request
 *   carries no host preset at all;
 * - advertiseTools: false strips the VS Code tool advertisement for real
 *   turns (the "near-raw" chat scenario); auxiliary turns keep theirs
 *   because their classification and function depend on them.
 */
export function applyChatRequestPolicy(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	options: vscode.ProvideLanguageModelChatResponseOptions,
	settings: SystemPromptPolicySettings = readPolicySettings(),
): {
	messages: readonly vscode.LanguageModelChatRequestMessage[];
	options: vscode.ProvideLanguageModelChatResponseOptions;
} {
	if (settings.systemPromptMode === "inherit" && settings.advertiseTools && settings.environmentContextMode === "inherit") {
		return { messages, options };
	}
	const kind = classifyRequestKind(
		firstText(messages),
		lastUserText(messages),
		(options.tools ?? []).map((tool) => tool.name),
	);
	if (!isReportableContextRequest(kind)) {
		return { messages, options };
	}

	let nextMessages = messages;
	if (settings.environmentContextMode !== "inherit") {
		const stripped: vscode.LanguageModelChatRequestMessage[] = [];
		for (const message of messages) {
			if (message.role !== vscode.LanguageModelChatMessageRole.User) {
				stripped.push(message);
				continue;
			}
			// stripAll: the session-opening GlobalAgentContext message is pure
			// host injection (OS, workspace structure, preferences, memory) —
			// the user never typed a word of it. Recognized by its opening tag.
			if (
				settings.environmentContextMode === "stripAll" &&
				textOfMessage(message).trimStart().startsWith(GLOBAL_CONTEXT_MARKER)
			) {
				continue;
			}
			const stripFn =
				settings.environmentContextMode === "stripAll"
					? stripAllContextTags
					: stripDynamicContextTags;
			const rebuilt = rebuildWithStrippedText(message, stripFn);
			if (rebuilt) {
				stripped.push(rebuilt);
			}
		}
		nextMessages = stripped;
	}

	let nextOptions = options;
	if (!settings.advertiseTools && (options.tools ?? []).length > 0) {
		nextOptions = { ...options, tools: [] };
	}
	if (settings.systemPromptMode === "inherit") {
		return { messages: nextMessages, options: nextOptions };
	}

	if (settings.systemPromptMode === "append") {
		const text = settings.systemPromptText.trim();
		if (!text) {
			return { messages: nextMessages, options: nextOptions };
		}
		let appended = false;
		const next = nextMessages.map((message) => {
			if (!isSystemMessage(message) || appended) {
				return message;
			}
			appended = true;
			const base = textOfMessage(message);
			return systemMessage(base ? `${base}\n\n${text}` : text);
		});
		if (!appended) {
			return { messages: [systemMessage(text), ...nextMessages], options: nextOptions };
		}
		return { messages: next, options: nextOptions };
	}

	// override
	const rest = nextMessages.filter((message) => !isSystemMessage(message));
	const text = settings.systemPromptText.trim();
	return {
		messages: text ? [systemMessage(text), ...rest] : rest,
		options: nextOptions,
	};
}

export interface RuntimeModelProvider extends vscode.LanguageModelChatProvider {
	provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]>;
	ownsModel(modelId: string): Promise<boolean>;
	onDidChangeLanguageModelChatInformation: vscode.Event<void>;
	dispose(): void;
	shutdown?(): Promise<void>;
}

/** Sole vendor front: isolates catalog failures and routes only to an owning child. */
export class UnifiedChatModelProvider implements vscode.LanguageModelChatProvider {
	private readonly emitter = new vscode.EventEmitter<void>();
	private readonly subscriptions: vscode.Disposable[] = [];
	readonly onDidChangeLanguageModelChatInformation = this.emitter.event;

	constructor(private readonly children: readonly RuntimeModelProvider[]) {
		if (vscode.workspace.onDidChangeConfiguration) {
			this.subscriptions.push(
				vscode.workspace.onDidChangeConfiguration((event) => {
					if (event.affectsConfiguration("llmProvider.uiLanguage")) {
						this.emitter.fire();
					}
				})
			);
		}
		for (const child of children) {
			this.subscriptions.push(child.onDidChangeLanguageModelChatInformation(() => this.emitter.fire()));
		}
	}

	dispose(): void {
		for (const subscription of this.subscriptions.splice(0)) {
			subscription.dispose();
		}
		this.emitter.dispose();
	}

	private async childFor(modelId: string): Promise<RuntimeModelProvider> {
		for (const child of this.children) {
			if (await child.ownsModel(modelId)) {
				return child;
			}
		}
		if (/^gpt-.*-fast$/.test(modelId)) {
			throw vscode.LanguageModelError.NotFound(`Fast route ${modelId} is unavailable in the current catalog. Refresh the model picker or select Standard explicitly.`);
		}
		if (/^gpt-.*-persistent$/.test(modelId)) {
			throw vscode.LanguageModelError.NotFound(`Persistent route ${modelId} is unavailable in the current catalog. Refresh the model picker or select the standard model explicitly.`);
		}
		throw vscode.LanguageModelError.NotFound(`Unknown model: ${modelId}. Refresh the model picker.`);
	}

	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]> {
		const lists = await Promise.allSettled(
			this.children.map((child) => child.provideLanguageModelChatInformation(options, token))
		);
		return lists.flatMap((result) => {
			if (result.status === "fulfilled") {
				return result.value;
			}
			console.error("[LLM Provider] Backend model discovery failed", result.reason);
			return [];
		});
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		// Host-prompt policy (system rewrite / tool advertisement) is applied
		// HERE, ahead of dispatch, so every backend receives the same shaped
		// request and no backend needs its own copy of the logic.
		const policy = applyChatRequestPolicy(messages, options);
		await (await this.childFor(model.id)).provideLanguageModelChatResponse(model, policy.messages, policy.options, progress, token);
	}

	async provideTokenCount(
		model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		token: vscode.CancellationToken
	): Promise<number> {
		return (await this.childFor(model.id)).provideTokenCount(model, text, token);
	}
}
