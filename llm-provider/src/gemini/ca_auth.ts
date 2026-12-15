/**
 * Gemini subscription (Google Code Assist) authentication.
 *
 * This module performs a loopback OAuth login with user-configured client
 * credentials and keeps the resulting tokens in SecretStorage. It never
 * reads or writes another application's credential store.
 *
 * Design rules (project discipline):
 *  - tokens live ONLY in SecretStorage; no file write-back, ever;
 *  - refresh happens in memory + SecretStorage; a failed refresh never
 *    silently falls back to the API-key channel (caller surfaces the error);
 *  - OAuth client credentials are supplied through the process environment;
 *    no client credentials are bundled with the extension.
 */

import * as vscode from 'vscode';
import * as http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { t } from '../shared/i18n';

const SECRET_VERSION = 2;
const SECRET_KEY = `llmProvider.gemini.subscription.v${SECRET_VERSION}`;
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';

export interface OAuthClientCandidate {
	readonly id: string;
	readonly secret: string;
}

export interface GeminiSubscriptionAuthOptions {
	readonly candidates?: readonly OAuthClientCandidate[];
	readonly env?: Readonly<Record<string, string | undefined>>;
}

const CLIENT_ENV_PAIRS = [
	['LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID', 'LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET'],
	['LLM_PROVIDER_GEMINI_OAUTH_ALT_CLIENT_ID', 'LLM_PROVIDER_GEMINI_OAUTH_ALT_CLIENT_SECRET'],
] as const;

/** The scopes required by the subscription authentication flow. */
const SCOPES = [
	'https://www.googleapis.com/auth/cloud-platform',
	'https://www.googleapis.com/auth/userinfo.email',
	'https://www.googleapis.com/auth/userinfo.profile',
	'https://www.googleapis.com/auth/aicode',
	'https://www.googleapis.com/auth/experimentsandconfigs',
];

export interface SubscriptionTokens {
	readonly v: number;
	readonly clientId: string;
	readonly clientSecret: string;
	accessToken: string;
	refreshToken: string;
	/** Epoch ms. */
	expiryMs: number;
	email?: string;
	obtainedAt: number;
}

export class SubscriptionAuthError extends Error {
	constructor(
		message: string,
		readonly kind: 'no-session' | 'refresh-failed' | 'login-failed' | 'next-client' | 'cancelled',
	) {
		super(message);
		this.name = 'SubscriptionAuthError';
	}
}

/** OAuth token-endpoint errors (RFC 6749 §5.2) that mean the refresh token itself is dead. */
const REVOKED_GRANT_ERRORS: ReadonlySet<string> = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

export class GeminiSubscriptionAuth {
	readonly clientCandidates: readonly OAuthClientCandidate[];
	private readonly clientConfigurationError: string | undefined = undefined;

	constructor(
		private readonly secrets: vscode.SecretStorage,
		options: GeminiSubscriptionAuthOptions = {},
	) {
		if (options.candidates !== undefined) {
			this.clientCandidates = options.candidates;
			return;
		}

		const env = options.env ?? process.env;
		const candidates: OAuthClientCandidate[] = [];
		for (const [idName, secretName] of CLIENT_ENV_PAIRS) {
			const id = env[idName]?.trim();
			const secret = env[secretName]?.trim();
			if (!id && !secret) {
				continue;
			}
			if (!id || !secret) {
				this.clientCandidates = [];
				this.clientConfigurationError = `Both ${idName} and ${secretName} must be set together.`;
				return;
			}
			candidates.push({ id, secret });
		}
		this.clientCandidates = candidates;
	}

	async read(): Promise<SubscriptionTokens | undefined> {
		const raw = await this.secrets.get(SECRET_KEY);
		if (!raw) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(raw) as SubscriptionTokens;
			return parsed && parsed.v === SECRET_VERSION && parsed.refreshToken ? parsed : undefined;
		} catch {
			return undefined;
		}
	}

	async hasSession(): Promise<boolean> {
		return (await this.read()) !== undefined;
	}

	onSessionChanged(listener: () => void): vscode.Disposable {
		return this.secrets.onDidChange((event) => {
			if (event.key === SECRET_KEY) {
				listener();
			}
		});
	}

	/** Prefix of the OAuth client the current session was issued for. */
	async sessionClientPrefix(): Promise<string | undefined> {
		const tokens = await this.read();
		return tokens?.clientId.slice(0, 12);
	}

	async logout(): Promise<void> {
		await this.secrets.delete(SECRET_KEY);
	}

	/** Valid access token, refreshing when needed. Undefined when no session
	 * or the refresh grant was rejected (caller must surface, never fall back). */
	async getAccessToken(forceRefresh = false): Promise<string | undefined> {
		const tokens = await this.read();
		if (!tokens) {
			return undefined;
		}
		if (!forceRefresh && tokens.expiryMs > Date.now() + 60_000) {
			return tokens.accessToken;
		}
		this.inflightRefresh ??= this.refresh(tokens).finally(() => {
			this.inflightRefresh = undefined;
		});
		return this.inflightRefresh;
	}

	private inflightRefresh: Promise<string | undefined> | undefined;

	private async refresh(tokens: SubscriptionTokens): Promise<string | undefined> {
		const response = await fetch(TOKEN_ENDPOINT, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: tokens.clientId,
				client_secret: tokens.clientSecret,
				refresh_token: tokens.refreshToken,
				grant_type: 'refresh_token',
			}),
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			let grantError: string | undefined;
			try {
				grantError = (JSON.parse(text) as { error?: string }).error;
			} catch {
				grantError = /invalid_grant|invalid_client|unauthorized_client/.exec(text)?.[0];
			}
			// Only a definitive grant verdict revokes the session; 5xx / proxy
			// pages are transient and must not cost the user a re-login.
			if ((response.status === 400 || response.status === 401) && REVOKED_GRANT_ERRORS.has(grantError ?? '')) {
				await this.secrets.delete(SECRET_KEY);
				return undefined;
			}
			throw new SubscriptionAuthError(`Token refresh failed (HTTP ${response.status}${grantError ? ` ${grantError}` : ''})`, 'refresh-failed');
		}
		const body = (await response.json()) as {
			access_token?: string;
			expires_in?: number;
			refresh_token?: string;
		};
		if (!body.access_token) {
			await this.secrets.delete(SECRET_KEY);
			return undefined;
		}
		const next: SubscriptionTokens = {
			...tokens,
			accessToken: body.access_token,
			refreshToken: body.refresh_token ?? tokens.refreshToken,
			expiryMs: Date.now() + (body.expires_in ?? 3600) * 1000,
		};
		await this.secrets.store(SECRET_KEY, JSON.stringify(next));
		return next.accessToken;
	}

	/** Interactive loopback login. Tries configured candidates until consent
	 * and token exchange succeed; `forceIndex` pins one candidate. */
	async login(log: (message: string, data?: unknown) => void, forceIndex?: number): Promise<SubscriptionTokens> {
		if (this.clientConfigurationError) {
			throw new SubscriptionAuthError(this.clientConfigurationError, 'login-failed');
		}
		if (this.clientCandidates.length === 0) {
			throw new SubscriptionAuthError(
				'Configure LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID and LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET before launching VS Code.',
				'login-failed',
			);
		}
		const candidates = forceIndex === undefined
			? [...this.clientCandidates].reverse()
			: this.clientCandidates[forceIndex]
				? [this.clientCandidates[forceIndex]]
				: [];
		if (candidates.length === 0) {
			throw new SubscriptionAuthError('The selected OAuth client is not configured.', 'login-failed');
		}
		let lastError = 'No client candidate succeeded.';
		for (const candidate of candidates) {
			try {
				const tokens = await this.loginWith(candidate, log);
				await this.secrets.store(SECRET_KEY, JSON.stringify(tokens));
				return tokens;
			} catch (error) {
				if (error instanceof SubscriptionAuthError && error.kind === 'cancelled') {
					throw error;
				}
				lastError = error instanceof Error ? error.message : String(error);
				log('gemini.subscription.login_candidate_failed', { client: candidate.id.slice(0, 12), error: lastError });
			}
		}
		throw new SubscriptionAuthError(lastError, 'login-failed');
	}

	private async loginWith(
		candidate: { id: string; secret: string },
		log: (message: string, data?: unknown) => void,
	): Promise<SubscriptionTokens> {
		const state = randomBytes(16).toString('hex');
		const verifier = base64Url(randomBytes(32));
		const challenge = base64Url(createHash('sha256').update(verifier).digest());
		// Captured by the loopback server so the exchange half sends the
		// byte-identical redirect_uri (OAuth requires an exact match).
		let redirectUri = '';
		let code: string;

		const codePromise = new Promise<string>((resolve, reject) => {
			const server = http.createServer((req, res) => {
				const url = new URL(req.url ?? '/', `http://127.0.0.1`);
				if (url.pathname !== '/oauth2callback') {
					res.writeHead(404).end();
					return;
				}
				const receivedState = url.searchParams.get('state');
				const receivedCode = url.searchParams.get('code');
				const error = url.searchParams.get('error');
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(error ? '<html><body>登录被取消。</body></html>' : '<html><body>登录完成，可关闭此页。</body></html>');
				server.close();
				if (error || !receivedCode || receivedState !== state) {
					reject(new SubscriptionAuthError(error ?? 'OAuth callback invalid.', 'login-failed'));
					return;
				}
				resolve(receivedCode);
			});
			server.on('error', (error) => reject(new SubscriptionAuthError(String(error), 'login-failed')));
			// listen() is asynchronous: address() is null until the 'listening'
			// callback fires, so the port read and the browser open MUST live
			// inside it (live bug: "Cannot read properties of null (reading
			// 'port')" on first login attempt).
			server.listen(0, '127.0.0.1', () => {
				const address = server.address();
				if (!address || typeof address === 'string') {
					reject(new SubscriptionAuthError('Loopback server bound without an address.', 'login-failed'));
					return;
				}
				const port = address.port;
				redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
				const authUrl = `${AUTH_ENDPOINT}?${new URLSearchParams({
					client_id: candidate.id,
					redirect_uri: redirectUri,
					response_type: 'code',
					scope: SCOPES.join(' '),
					state,
					access_type: 'offline',
					prompt: 'consent',
					code_challenge: challenge,
					code_challenge_method: 'S256',
				})}`;
				log('gemini.subscription.login_open', { client: candidate.id.slice(0, 12), port });
				void vscode.env.openExternal(vscode.Uri.parse(authUrl));
				setTimeout(() => {
					server.close();
					reject(new SubscriptionAuthError('Login timed out after 5 minutes.', 'login-failed'));
				}, 300_000).unref();
			});
		});

		// Google rejects an unregistered-scope consent IN THE BROWSER
		// (restricted_client) without ever redirecting to us, so the loopback
		// wait would hang for the full timeout. Race it against a notification
		// offering "next client" / "cancel"; clicks after settlement are ignored.
		let settled = false;
		const uiChoice = new Promise<never>((_resolve, reject) => {
			void vscode.window
				.showInformationMessage(t('gemini.ca.loginWaiting'), t('gemini.ca.loginNext'), t('gemini.ca.loginCancel'))
				.then((choice) => {
					if (settled) {
						return;
					}
					if (choice === t('gemini.ca.loginNext')) {
						reject(new SubscriptionAuthError('User advanced to the next OAuth client.', 'next-client'));
					} else if (choice === t('gemini.ca.loginCancel')) {
						reject(new SubscriptionAuthError('Login cancelled by user.', 'cancelled'));
					}
				});
		});
		try {
			code = await Promise.race([codePromise, uiChoice]);
		} finally {
			settled = true;
		}

		return this.exchange(candidate, code, verifier, redirectUri);
	}

	private async exchange(
		candidate: { id: string; secret: string },
		code: string,
		verifier: string,
		redirectUri: string,
	): Promise<SubscriptionTokens> {
		const response = await fetch(TOKEN_ENDPOINT, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: candidate.id,
				client_secret: candidate.secret,
				code,
				code_verifier: verifier,
				redirect_uri: redirectUri,
				grant_type: 'authorization_code',
			}),
		});
		if (!response.ok) {
			const text = await response.text();
			throw new SubscriptionAuthError(`Token exchange failed (${response.status}): ${text.slice(0, 200)}`, 'login-failed');
		}
		const body = (await response.json()) as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
			id_token?: string;
			scope?: string;
		};
		if (!body.access_token || !body.refresh_token) {
			throw new SubscriptionAuthError('Token exchange returned no refresh token.', 'login-failed');
		}
		// A client whose allowlist lacks the aicode scope would mint a token
		// the consumer generation door rejects later ("insufficient
		// authentication scopes"). Detect it HERE and advance candidates.
		const granted = (body.scope ?? '').split(/\s+/);
		if (!granted.some((scope) => scope.endsWith('/auth/aicode'))) {
			throw new SubscriptionAuthError(
				`Consent granted no aicode scope (client ${candidate.id.slice(0, 12)}…); trying the next OAuth client.`,
				'next-client',
			);
		}
		return {
			v: SECRET_VERSION,
			clientId: candidate.id,
			clientSecret: candidate.secret,
			accessToken: body.access_token,
			refreshToken: body.refresh_token,
			expiryMs: Date.now() + (body.expires_in ?? 3600) * 1000,
			email: emailFromIdToken(body.id_token),
			obtainedAt: Date.now(),
		};
	}
}

/** base64url without padding, per RFC 7636. */
function base64Url(buffer: Buffer): string {
	return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function emailFromIdToken(idToken: string | undefined): string | undefined {
	if (!idToken) {
		return undefined;
	}
	try {
		const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64').toString('utf8')) as { email?: string };
		return payload.email;
	} catch {
		return undefined;
	}
}
