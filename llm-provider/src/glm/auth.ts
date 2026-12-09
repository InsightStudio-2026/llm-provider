import vscode from "vscode";
import { createHash } from "node:crypto";
import { resolveDefaultConnection } from "./config";
import { resolveEndpointBaseUrl } from "./endpoint";
import { API_KEY_SECRETS } from "./consts";
import { t } from "../shared/i18n";
import type { CredentialChannel } from "./types";

export const CREDENTIAL_CHANNELS: readonly CredentialChannel[] = [
	"china-coding",
	"china-standard",
	"international-coding",
	"international-standard",
];

/** Immutable destination selected before an asynchronous credential interaction. */
export interface CredentialTarget {
	readonly channel: CredentialChannel;
	readonly resource?: vscode.Uri;
	readonly baseUrl: string;
	readonly secretKey: string;
	readonly followsDefaultConnection: boolean;
}

/** SecretStorage only. Each custom endpoint has a separate credential identity. */
export class AuthManager {
	constructor(private readonly context: vscode.ExtensionContext) {}
	captureTarget(channel: CredentialChannel, resource?: vscode.Uri, destination?: string): CredentialTarget {
		const primary = destination === undefined ? resolveDefaultConnection(resource) : undefined;
		const base = (
			destination ?? (primary?.credentialChannel === channel ? primary.baseUrl : resolveEndpointBaseUrl(channel))
		).replace(/\/+$/, "");
		const canonical = resolveEndpointBaseUrl(channel);
		const anthropic = channel.endsWith("-coding")
			? resolveEndpointBaseUrl(channel.startsWith("china") ? "china-anthropic" : "international-anthropic")
			: "";
		const url = new URL(base);
		if (
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			(url.protocol !== "https:" &&
				!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
		) {
			throw new Error("Invalid GLM endpoint URL");
		}
		const secretKey =
			base === canonical || base === anthropic
				? API_KEY_SECRETS[channel]
				: `${API_KEY_SECRETS[channel]}.${createHash("sha256").update(base).digest("hex").slice(0, 24)}`;
		return Object.freeze({ channel, resource, baseUrl: base, secretKey, followsDefaultConnection: destination === undefined });
	}
	assertCurrentTarget(target: CredentialTarget): void {
		const current = this.captureTarget(target.channel, target.resource, target.followsDefaultConnection ? undefined : target.baseUrl);
		if (current.baseUrl !== target.baseUrl || current.secretKey !== target.secretKey) {
			throw new Error(t("auth.connectionChanged"));
		}
	}
	async getApiKey(
		channel: CredentialChannel,
		resource?: vscode.Uri,
		destination?: string
	): Promise<string | undefined> {
		return (
			(await this.context.secrets.get(this.captureTarget(channel, resource, destination).secretKey))?.trim() ||
			undefined
		);
	}
	async setApiKey(channel: CredentialChannel, apiKey: string, resource?: vscode.Uri): Promise<void> {
		await this.setApiKeyAtTarget(this.captureTarget(channel, resource), apiKey);
	}
	async setApiKeyAtTarget(target: CredentialTarget, apiKey: string): Promise<void> {
		this.assertCurrentTarget(target);
		// No await between the final check and invoking storage with the captured key.
		await this.context.secrets.store(target.secretKey, apiKey.trim());
	}
	async deleteApiKey(channel: CredentialChannel, resource?: vscode.Uri): Promise<void> {
		await this.deleteApiKeyAtTarget(this.captureTarget(channel, resource));
	}
	async deleteApiKeyAtTarget(target: CredentialTarget): Promise<void> {
		this.assertCurrentTarget(target);
		await this.context.secrets.delete(target.secretKey);
	}
	async hasApiKey(channel: CredentialChannel, resource?: vscode.Uri, destination?: string): Promise<boolean> {
		return !!(await this.getApiKey(channel, resource, destination));
	}
	async promptForApiKey(channel: CredentialChannel, resource?: vscode.Uri): Promise<boolean> {
		return this.promptForTarget(this.captureTarget(channel, resource));
	}
	async promptForTarget(target: CredentialTarget): Promise<boolean> {
		this.assertCurrentTarget(target);
		const key = await vscode.window.showInputBox({
			title: target.baseUrl,
			prompt: t("auth.promptForChannel", formatCredentialChannel(target.channel)),
			password: true,
			ignoreFocusOut: true,
			validateInput: (value) => (value.trim() ? undefined : t("auth.emptyValidation")),
		});
		if (!key?.trim()) {
			return false;
		}
		await this.setApiKeyAtTarget(target, key);
		void vscode.window.showInformationMessage(
			`${t("auth.savedForChannel", formatCredentialChannel(target.channel))} ${target.baseUrl}`
		);
		return true;
	}
}
export function formatCredentialChannel(channel: CredentialChannel): string {
	return t(`auth.channel.${channel}`);
}
