/** Official CLI only. Scope CODEX_HOME to the child; never capture its OAuth output. */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from 'node:util';
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type CodexLoginAction = "login" | "catalog" | "logout";

export type CodexLoginErrorCode =
	| "invalid-home"
	| "default-home"
	| "unmanaged-home"
	| "not-empty"
	| "busy"
	| "not-found"
	| "spawn"
	| "exit"
	| "cache-invalid"
	| "aborted"
	| "timeout";

/** Sanitized error: never carries stdout/stderr, env values or credentials. */
export class CodexLoginError extends Error {
	constructor(
		readonly code: CodexLoginErrorCode,
		message: string
	) {
		super(message);
		this.name = "CodexLoginError";
	}
}

/** Resolved CLI launch: an absolute executable plus fixed prefix args. */
export interface CodexCommand {
	readonly command: string;
	readonly args: readonly string[];
}

/** @internal Test seam replacing the real spawn (tests pass fake children). */
export type CodexLauncher = (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;

/** @internal Test seams; production callers use only (home, action, signal). */
export interface CodexRunOptions {
	readonly launcher?: CodexLauncher;
	readonly kill?: (child: ChildProcess) => void;
	readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS: Record<CodexLoginAction, number> = {
	login: 300_000, // browser OAuth flow needs human time
	catalog: 120_000,
	logout: 30_000,
};

/** Homes created by createCodexHome() in this process (normalized keys). */
const freshHomes = new Set<string>();
/** One in-flight CLI run per home. */
const runningHomes = new Set<string>();

function homeKey(home: string): string {
	const resolved = path.resolve(home);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
	const value = key ? env[key] : undefined;
	return typeof value === "string" && value ? value : undefined;
}

function managedRoot() {
	const home = os.homedir();
	let base: string;
	if (process.platform === "win32") {
		const local = envValue(process.env, "LOCALAPPDATA");
		base = local && path.isAbsolute(local) ? local : path.join(home, "AppData", "Local");
	} else {
		base = path.join(home, ".local", "share");
	}
	return path.join(base, "llm-provider", "codex-homes");
}

export async function createCodexHome(): Promise<string> {
	const root = managedRoot();
	await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
	const dir = path.join(root, `acct-${randomUUID()}`);
	// Non-recursive mkdir: fails if the random name somehow already exists.
	await fs.promises.mkdir(dir, { mode: 0o700 });
	const real = await fs.promises.realpath(dir);
	if (homeKey(real) !== homeKey(dir)) { throw new CodexLoginError("invalid-home", "Unexpected Codex home redirection."); }
	freshHomes.add(homeKey(real));
	return real;
}

/** The default home(s) that must never be logged in/out through this module. */
function defaultHomeKeys(): string[] {
	const dotCodex = path.join(os.homedir(), ".codex");
	const candidates = [envValue(process.env, "CODEX_HOME") || dotCodex, dotCodex];
	return candidates.map((p) => {
		try {
			return homeKey(fs.realpathSync(p));
		} catch {
			return homeKey(p);
		}
	});
}

function defaultFileExists(file: string): boolean {
	try {
		if (!fs.statSync(file).isFile()) {
			return false;
		}
		if (process.platform !== "win32") {
			fs.accessSync(file, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

export function resolveCodexCommand(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	exists: (file: string) => boolean = defaultFileExists
): CodexCommand {
	const p = platform === "win32" ? path.win32 : path.posix;
	const pathDirs = (envValue(env, "PATH") || "")
		.split(platform === "win32" ? ";" : ":")
		.map((d) => d.trim().replace(/^"|"$/g, ""))
		.filter((d) => d && p.isAbsolute(d));

	if (platform === "win32") {
		const local = envValue(env, "LOCALAPPDATA");
		const exeCandidates: string[] = [];
		if (local && p.isAbsolute(local)) {
			exeCandidates.push(p.join(local, "codex", "codex.exe"), p.join(local, "Programs", "codex", "codex.exe"));
		}
		for (const dir of pathDirs) {
			exeCandidates.push(p.join(dir, "codex.exe"));
		}
		for (const exe of exeCandidates) {
			if (exists(exe)) {
				return { command: exe, args: [] };
			}
		}
		const jsCandidates: string[] = [];
		const appData = envValue(env, "APPDATA");
		if (appData && p.isAbsolute(appData)) {
			jsCandidates.push(p.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js"));
		}
		for (const dir of pathDirs) {
			if (exists(p.join(dir, "codex.cmd"))) {
				jsCandidates.push(p.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js"));
			}
		}
		for (const js of jsCandidates) {
			if (!exists(js)) { continue; }
			// Prefer the actual CLI over a wrapper so cancelling OAuth only stops our own child.
			const root = p.dirname(p.dirname(js));
			const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
			const platformPackage = `codex-win32-${process.arch}`;
			for (const pkg of [p.join(root, 'node_modules', '@openai', platformPackage), p.join(root, '..', platformPackage), root]) {
				const binary = p.join(pkg, 'vendor', triple, 'bin', 'codex.exe');
				if (exists(binary)) { return { command: binary, args: [] }; }
			}
			return { command: process.execPath, args: [js] };
		}
	} else {
		const candidates = pathDirs.map((dir) => p.join(dir, "codex"));
		const home = envValue(env, "HOME") || os.homedir();
		candidates.push(p.join(home, ".local", "bin", "codex"), "/usr/local/bin/codex");
		for (const exe of candidates) {
			if (exists(exe)) {
				return { command: exe, args: [] };
			}
		}
	}
	throw new CodexLoginError("not-found", "Codex CLI not found. Install the official codex CLI, then retry.");
}

function childEnv(home: string): NodeJS.ProcessEnv {
	const allow = new Set([
		"path",
		"pathext",
		"systemroot",
		"windir",
		"comspec",
		"systemdrive",
		"temp",
		"tmp",
		"userprofile",
		"homedrive",
		"homepath",
		"home",
		"appdata",
		"localappdata",
		"programfiles",
		"programfiles(x86)",
		"programdata",
		"number_of_processors",
		"processor_architecture",
		"lang",
		"lc_all", "display", "wayland_display", "xdg_runtime_dir", "dbus_session_bus_address",
	]);
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && allow.has(key.toLowerCase())) {
			env[key] = value;
		}
	}
	env.CODEX_HOME = home;
	return env;
}

// A standalone CLI can be older than the desktop app and receive a different catalog.
// The script is constant: no paths, model names or account data are interpolated.
export async function desktopCatalogCli(signal: AbortSignal): Promise<string | undefined> {
	if (process.platform !== 'win32' || !process.env.SystemRoot) { return; }
	const system = path.join(process.env.SystemRoot, 'System32');
	const shell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const script = String.raw`
		$ErrorActionPreference='Stop'
		$pkg=Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' } | Select-Object -First 1
		if ($pkg) {
			$file=Join-Path $pkg.InstallLocation 'app\resources\codex.exe'
			$sig=Get-AuthenticodeSignature -LiteralPath $file
			if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -like '*OpenAI OpCo,*') { $file }
		}`;
	try {
		const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
			cwd: system, windowsHide: true, timeout: 5000, signal, env: childEnv(system),
		});
		const file = stdout.trim();
		if (path.isAbsolute(file) && path.basename(file) === 'codex.exe' && defaultFileExists(file)) { return file; }
	} catch { /* Manual refresh may fall back to the installed CLI. */ }
}

function launch(cmd: CodexCommand, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
	if (cmd.args.length && cmd.command === process.execPath) { options.env.ELECTRON_RUN_AS_NODE = '1'; }
	return spawn(cmd.command, [...cmd.args, ...args], {
		cwd: options.cwd,
		env: options.env,
		shell: false,
		windowsHide: true,
		stdio: ["ignore", "ignore", "ignore"],
		detached: false,
	});
}

function stopCli(child: ChildProcess): void {
	// A browser launched by Codex must survive cancellation of the login flow.
	try { child.kill(); } catch { /* already gone */ }
}

function runChild(
	action: CodexLoginAction,
	home: string,
	signal: AbortSignal,
	options: CodexRunOptions
): Promise<void> {
	const args: Record<CodexLoginAction, readonly string[]> = {
		login: ["login"],
		catalog: ["debug", "models"],
		logout: ["logout"],
	};
	const launcher: CodexLauncher = options.launcher ?? ((argv, opts) => launch(resolveCodexCommand(process.env, process.platform), argv, opts));
	const kill = options.kill ?? stopCli;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS[action];

	let child: ChildProcess;
	try {
		child = launcher(args[action], { cwd: home, env: childEnv(home) });
	} catch (err) {
		if (err instanceof CodexLoginError) {
			throw err;
		}
		throw new CodexLoginError("spawn", `Failed to start the codex CLI for ${action}.`);
	}

	return new Promise<void>((resolve, reject) => {
		let settled = false;
		const onTimeout = () => {
			kill(child);
			finish(new CodexLoginError("timeout", `Codex ${action} timed out after ${Math.round(timeoutMs / 1000)}s.`));
		};
		const timer = setTimeout(onTimeout, timeoutMs);
		const cleanup = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			// A spawn error can still arrive after cancellation. Keep its once-listener attached.
			child.removeListener("exit", onExit);
		};
		const finish = (err?: CodexLoginError) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			if (err) {
				reject(err);
			} else {
				resolve();
			}
		};
		const onAbort = () => {
			kill(child);
			finish(new CodexLoginError("aborted", `Codex ${action} was cancelled.`));
		};
		const onError = () => finish(new CodexLoginError("spawn", `Failed to start the codex CLI for ${action}.`));
		const onExit = (code: number | null) => {
			if (code === 0) {
				finish();
			} else {
				finish(new CodexLoginError("exit", `Codex ${action} failed (exit code ${code ?? "unknown"}).`));
			}
		};
		signal.addEventListener("abort", onAbort, { once: true });
		child.once("error", onError);
		child.once("exit", onExit);
		if (signal.aborted) {
			onAbort();
		}
	});
}

async function verifyModelsCache(home: string): Promise<void> {
	const invalid = () =>
		new CodexLoginError("cache-invalid", "codex debug models did not produce a valid models_cache.json.");
	let parsed: unknown;
	try {
		const file = path.join(home, "models_cache.json");
		const raw = await fs.promises.readFile(file, "utf8");
		if (!raw.trim()) {
			throw invalid();
		}
		parsed = JSON.parse(raw);
	} catch {
		throw invalid();
	}
	const models = (parsed as { models?: unknown } | null)?.models;
	if (
		!Array.isArray(models) ||
		models.length === 0 ||
		!models.some((m) => typeof (m as { slug?: unknown })?.slug === "string" && (m as { slug: string }).slug)
	) {
		throw invalid();
	}
}

export async function refreshCodexCatalog(home: string, signal: AbortSignal, automatic = false) {
	const real = await fs.promises.realpath(home);
	if (automatic && (!isManagedHome(home, real) || fs.existsSync(path.join(real, 'config.toml')) ||
		fs.lstatSync(path.join(real, 'models_cache.json'), { throwIfNoEntry: false })?.isSymbolicLink())) {
		throw new CodexLoginError('unmanaged-home', '请在账号菜单中手动刷新此目录。');
	}
	const exe = await desktopCatalogCli(signal);
	if (automatic && !exe) { throw new CodexLoginError('not-found', '未找到已签名的桌面端 Codex。'); }
	await runCodex(real, 'catalog', signal, {
		launcher: exe ? (args, opts) => launch({ command: exe, args: [] }, args, opts) : undefined,
	});
}

function isManagedHome(home: string, real: string) {
	return homeKey(path.dirname(real)) === homeKey(managedRoot()) && homeKey(home) === homeKey(real) &&
		/^acct-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(path.basename(real)) &&
		!fs.lstatSync(path.join(real, 'auth.json'), { throwIfNoEntry: false })?.isSymbolicLink();
}

export async function runCodex(
	home: string,
	action: CodexLoginAction,
	signal: AbortSignal,
	options: CodexRunOptions = {}
): Promise<void> {
	if (signal.aborted) {
		throw new CodexLoginError("aborted", `Codex ${action} was cancelled.`);
	}
	if (!path.isAbsolute(home)) {
		throw new CodexLoginError("invalid-home", "Codex home must be an absolute path.");
	}
	let real: string;
	try {
		real = fs.realpathSync(home);
		if (!fs.statSync(real).isDirectory()) {
			throw new Error("not a directory");
		}
	} catch {
		throw new CodexLoginError("invalid-home", "Codex home does not exist or is not a directory.");
	}
	const key = homeKey(real);
	if (defaultHomeKeys().includes(key)) {
		throw new CodexLoginError("default-home", "Refusing to run against the default Codex home.");
	}
	if (action === "login") {
		if (!freshHomes.has(key)) {
			throw new CodexLoginError("unmanaged-home", "Login requires a home created by createCodexHome().");
		}
		if (fs.readdirSync(real).length !== 0) {
			throw new CodexLoginError("not-empty", "Login requires a freshly created, empty Codex home.");
		}
	} else if (action === "logout") {
		if (!isManagedHome(home, real)) {
			throw new CodexLoginError("unmanaged-home", "Logout is only allowed for a managed account home.");
		}
	} else if (action !== "catalog") {
		throw new CodexLoginError("spawn", "Unknown codex action.");
	}
	if (runningHomes.has(key)) {
		throw new CodexLoginError("busy", "Another codex operation is already running for this home.");
	}
	runningHomes.add(key);
	if (action === 'login') { freshHomes.delete(key); }
	try {
		await runChild(action, real, signal, options);
		if (action === "catalog") {
			await verifyModelsCache(real);
		}
	} finally {
		runningHomes.delete(key);
	}
}
