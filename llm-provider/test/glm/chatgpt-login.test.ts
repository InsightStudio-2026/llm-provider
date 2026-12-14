import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CodexLoginError,
	createCodexHome,
	refreshCodexCatalog,
	resolveCodexCommand,
	runCodex,
	type CodexLauncher,
} from "../../src/chatgpt_login";

const VALID_CACHE = JSON.stringify({ models: [{ slug: "gpt-5.6-sol", display_name: "GPT-5.6 Sol" }] });

/** Minimal fake child: emit("exit", code) / emit("error", err) to finish it. */
class FakeChild extends EventEmitter {
	// No real pid: killTree falls back to child.kill(), never taskkill.
	pid = undefined;
	killed = false;
	kill(): boolean {
		this.killed = true;
		return true;
	}
}

interface Launch {
	args: readonly string[];
	options: { cwd: string; env: NodeJS.ProcessEnv };
	child: FakeChild;
}

/**
 * Launcher whose fake CLI writes models_cache.json (default: valid) right
 * before exiting 0, mirroring `codex debug models` without any real CLI.
 */
function makeLauncher(cacheContent: string | null = VALID_CACHE, exitCode = 0) {
	const launches: Launch[] = [];
	const launcher: CodexLauncher = (args, options) => {
		const child = new FakeChild();
		launches.push({ args, options, child });
		setImmediate(() => {
			if (cacheContent !== null) {
				fs.writeFileSync(path.join(options.cwd, "models_cache.json"), cacheContent);
			}
			child.emit("exit", exitCode);
		});
		return child as unknown as ChildProcess;
	};
	return { launcher, launches };
}

/** Launcher that never finishes on its own (for abort/timeout tests). */
function hangingLauncher() {
	const launches: Launch[] = [];
	const launcher: CodexLauncher = (args, options) => {
		const child = new FakeChild();
		launches.push({ args, options, child });
		return child as unknown as ChildProcess;
	};
	return { launcher, launches };
}

const created: string[] = [];
beforeEach(() => {
	const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-login-fixture-')));
	created.push(base);
	vi.stubEnv('LOCALAPPDATA', base);
	vi.stubEnv('USERPROFILE', base);
	vi.stubEnv('HOME', base);
	vi.stubEnv('CODEX_HOME', path.join(base, '.codex'));
});
async function freshHome(): Promise<string> {
	const home = await createCodexHome();
	created.push(home);
	return home;
}

function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
	return expect(promise).rejects.toMatchObject({ name: "CodexLoginError", code });
}

describe("createCodexHome", () => {
	it("creates an absolute, private, random directory under LOCALAPPDATA (never roaming/repo)", async () => {
		const home = await freshHome();
		expect(path.isAbsolute(home)).toBe(true);
		expect(fs.statSync(home).isDirectory()).toBe(true);
		expect(fs.readdirSync(home)).toEqual([]);
		expect(home.toLowerCase()).toContain("codex-homes");
		expect(path.basename(home)).toMatch(/^acct-[0-9a-f-]{36}$/);
		const resolved = path.resolve(home);
		const repoRoot = path.resolve(__dirname, "..", "..", "..");
		expect(resolved.toLowerCase().startsWith(repoRoot.toLowerCase() + path.sep)).toBe(false);
		if (process.platform === "win32") {
			const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
			expect(resolved.toLowerCase().startsWith(path.resolve(local).toLowerCase() + path.sep)).toBe(true);
			const roaming = process.env.APPDATA;
			if (roaming) {
				expect(resolved.toLowerCase().startsWith(path.resolve(roaming).toLowerCase() + path.sep)).toBe(false);
			}
		}
		expect(resolved.startsWith(created[0])).toBe(true);
	});

	it("never returns the same directory twice", async () => {
		expect(await freshHome()).not.toBe(await freshHome());
	});
});

describe("runCodex login", () => {
	it("runs the official `codex login` with CODEX_HOME set, no shell, cwd in the fresh home", async () => {
		const home = await freshHome();
		const { launcher, launches } = makeLauncher(null);
		await runCodex(home, "login", new AbortController().signal, { launcher });
		expect(launches).toHaveLength(1);
		expect(launches[0].args).toEqual(["login"]);
		expect(launches[0].options.cwd).toBe(fs.realpathSync(home));
		expect(launches[0].options.env.CODEX_HOME).toBe(fs.realpathSync(home));
	});

	it("refuses a home that already holds an account (never overwrites)", async () => {
		const home = await freshHome();
		fs.writeFileSync(path.join(home, "auth.json"), '{"placeholder":"not a real credential"}');
		const { launcher, launches } = makeLauncher(null);
		await expectCode(runCodex(home, "login", new AbortController().signal, { launcher }), "not-empty");
		expect(launches).toHaveLength(0);
	});

	it("refuses any directory not created by createCodexHome (incl. a copy of a fresh home)", async () => {
		const home = await freshHome();
		const stranger = path.join(path.dirname(home), `acct-${path.basename(home)}-copy`);
		fs.mkdirSync(stranger);
		created.push(stranger);
		await expectCode(
			runCodex(stranger, "login", new AbortController().signal, { launcher: makeLauncher().launcher }),
			"unmanaged-home"
		);
	});

	it("refuses the default ~/.codex home for every action, even if empty", async () => {
		const dotCodex = process.env.CODEX_HOME!;
		fs.mkdirSync(dotCodex);
		for (const action of ["login", "catalog", "logout"] as const) {
			await expectCode(runCodex(dotCodex, action, new AbortController().signal, { launcher: makeLauncher().launcher }), "default-home");
		}
	});

	it("refuses relative paths and missing directories", async () => {
		const signal = new AbortController().signal;
		await expectCode(runCodex("relative\\dir", "login", signal, { launcher: makeLauncher().launcher }), "invalid-home");
		await expectCode(
			runCodex(path.join(os.homedir(), "definitely-missing-codex-home-xyz"), "login", signal, {
				launcher: makeLauncher().launcher,
			}),
			"invalid-home"
		);
	});
});

describe("runCodex catalog", () => {
	it('does not auto-launch Codex in external or user-configured directories', async () => {
		const home = await freshHome();
		const signal = new AbortController().signal;
		await expectCode(refreshCodexCatalog(path.dirname(home), signal, true), 'unmanaged-home');
		fs.writeFileSync(path.join(home, 'config.toml'), '# external configuration');
		await expectCode(refreshCodexCatalog(home, signal, true), 'unmanaged-home');
	});

	it("runs `codex debug models` (never --bundled) and succeeds on a valid cache", async () => {
		const home = await freshHome();
		const { launcher, launches } = makeLauncher();
		await runCodex(home, "catalog", new AbortController().signal, { launcher });
		expect(launches[0].args).toEqual(["debug", "models"]);
		expect(JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8")).models).toHaveLength(1);
	});

	it("does not trust stdout: fails when the CLI exits 0 but writes no cache", async () => {
		const home = await freshHome();
		await expectCode(
			runCodex(home, "catalog", new AbortController().signal, { launcher: makeLauncher(null).launcher }),
			"cache-invalid"
		);
	});

	it.each([
		["broken JSON", "{not json"],
		["empty file", ""],
		["no models array", '{"models":{}}'],
		["empty models array", '{"models":[]}'],
		["entries without slug", '{"models":[{"display_name":"x"}]}'],
	])("rejects an invalid cache (%s)", async (_label, content) => {
		const home = await freshHome();
		await expectCode(
			runCodex(home, "catalog", new AbortController().signal, { launcher: makeLauncher(content).launcher }),
			"cache-invalid"
		);
	});

	it("surfaces a non-zero CLI exit without leaking output", async () => {
		const home = await freshHome();
		const err = await runCodex(home, "catalog", new AbortController().signal, {
			launcher: makeLauncher(null, 3).launcher,
		}).catch((e: unknown) => e as CodexLoginError);
		expect(err).toBeInstanceOf(CodexLoginError);
		expect((err as CodexLoginError).code).toBe("exit");
		expect((err as CodexLoginError).message).toContain("3");
	});
});

describe("runCodex logout", () => {
	it("logs out only the managed home", async () => {
		const home = await freshHome();
		const { launcher, launches } = makeLauncher(null);
		await runCodex(home, "logout", new AbortController().signal, { launcher });
		expect(launches[0].args).toEqual(["logout"]);
		expect(launches[0].options.env.CODEX_HOME).toBe(fs.realpathSync(home));
	});

	it("refuses an unmanaged directory", async () => {
		const home = await freshHome();
		const stranger = path.join(path.dirname(home), path.basename(home) + '-unmanaged');
		fs.mkdirSync(stranger);
		created.push(stranger);
		await expectCode(
			runCodex(stranger, "logout", new AbortController().signal, { launcher: makeLauncher().launcher }),
			"unmanaged-home"
		);
	});
});

describe("environment hygiene", () => {
	const SECRET_NAMES = [
		"OPENAI_API_KEY",
		"DEEPSEEK_API_KEY",
		"GITHUB_TOKEN",
		"HTTPS_PROXY",
		"NODE_OPTIONS",
		"GLM_TEST_SECRET_TOKEN",
	];
	let saved: Record<string, string | undefined>;
	beforeEach(() => {
		saved = {};
		for (const name of SECRET_NAMES) {
			saved[name] = process.env[name];
			process.env[name] =
				name === "NODE_OPTIONS"
					? "--require ./evil.js"
					: name === "HTTPS_PROXY"
						? "http://user:pass@proxy.invalid:8080"
						: "sk-***";
		}
		saved.CODEX_HOME = process.env.CODEX_HOME;
		process.env.CODEX_HOME = "C:\\somewhere\\else";
	});
	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	});

	it("drops secrets from the child env, overrides CODEX_HOME, never mutates process.env", async () => {
		const home = await freshHome();
		const before = { ...process.env };
		const { launcher, launches } = makeLauncher(null);
		await runCodex(home, "login", new AbortController().signal, { launcher });
		const env = launches[0].options.env;
		for (const name of SECRET_NAMES) {
			expect(env[name]).toBeUndefined();
		}
		expect(Object.values(env)).not.toContain("sk-***");
		expect(Object.values(env)).not.toContain("http://user:pass@proxy.invalid:8080");
		expect(env.CODEX_HOME).toBe(fs.realpathSync(home));
		expect(process.env).toEqual(before);
	});
});

describe("cancellation, timeout and concurrency", () => {
	it("an already-aborted signal never launches the CLI", async () => {
		const home = await freshHome();
		const controller = new AbortController();
		controller.abort();
		const { launcher, launches } = hangingLauncher();
		await expectCode(runCodex(home, "login", controller.signal, { launcher }), "aborted");
		expect(launches).toHaveLength(0);
	});

	it("abort kills the child and rejects with a sanitized error", async () => {
		const home = await freshHome();
		const controller = new AbortController();
		const { launcher, launches } = hangingLauncher();
		let killedChild: ChildProcess | undefined;
		const pending = runCodex(home, "login", controller.signal, {
			launcher,
			kill: (child) => {
				killedChild = child;
				child.kill();
			},
		});
		controller.abort();
		await expectCode(pending, "aborted");
		expect(killedChild).toBe(launches[0].child);
		expect(launches[0].child.killed).toBe(true);
	});

	it("times out, kills the child and releases the home for a retry", async () => {
		const home = await freshHome();
		const hanging = hangingLauncher();
		await expectCode(
			runCodex(home, "catalog", new AbortController().signal, {
				launcher: hanging.launcher,
				timeoutMs: 50,
			}),
			"timeout"
		);
		expect(hanging.launches[0].child.killed).toBe(true);
		await runCodex(home, "catalog", new AbortController().signal, { launcher: makeLauncher().launcher });
	});

	it("rejects concurrent operations on the same home", async () => {
		const home = await freshHome();
		const hanging = hangingLauncher();
		const controller = new AbortController();
		const first = runCodex(home, "login", controller.signal, { launcher: hanging.launcher });
		await expectCode(runCodex(home, "catalog", controller.signal, { launcher: makeLauncher().launcher }), "busy");
		controller.abort();
		await expectCode(first, "aborted");
	});

	it("sanitizes spawn failures", async () => {
		const home = await freshHome();
		const launcher: CodexLauncher = () => {
			throw new Error("ENOENT sk-*** C:\\Users\\secret");
		};
		const err = await runCodex(home, "login", new AbortController().signal, { launcher }).catch(
			(e: unknown) => e as CodexLoginError
		);
		expect(err).toBeInstanceOf(CodexLoginError);
		expect((err as CodexLoginError).code).toBe("spawn");
		expect((err as CodexLoginError).message).not.toContain("sk-");
		expect((err as CodexLoginError).message).not.toContain("secret");
	});
});

describe("resolveCodexCommand", () => {
	it("prefers a native codex.exe from absolute PATH entries (Windows)", () => {
		const exe = "C:\\tools\\codex\\codex.exe";
		const cmd = resolveCodexCommand({ PATH: `.;relative\\dir;C:\\tools\\codex` }, "win32", (f) => f === exe);
		expect(cmd).toEqual({ command: exe, args: [] });
	});

	it("falls back to the global npm package JS entry without a shell shim (Windows)", () => {
		const js = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
		const cmd = resolveCodexCommand(
			{ PATH: "C:\\Users\\u\\AppData\\Roaming\\npm", APPDATA: "C:\\Users\\u\\AppData\\Roaming" },
			"win32",
			(f) => f === js || f === "C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd"
		);
		expect(cmd.command).toBe(process.execPath);
		expect(cmd.args).toEqual([js]);
	});

	it("never resolves an executable from a relative (workspace) PATH entry", () => {
		expect(() => resolveCodexCommand({ PATH: ".;node_modules\\.bin" }, "win32", () => true)).toThrowError(
			CodexLoginError
		);
	});

	it("throws a sanitized not-found error when codex is absent", () => {
		try {
			resolveCodexCommand({ PATH: "C:\\tools" }, "win32", () => false);
			expect.unreachable();
		} catch (err) {
			expect((err as CodexLoginError).code).toBe("not-found");
		}
	});

	it("resolves an executable codex on POSIX PATH", () => {
		const cmd = resolveCodexCommand(
			{ PATH: "/usr/bin:/opt/bin", HOME: "/home/u" },
			"linux",
			(f) => f === "/opt/bin/codex"
		);
		expect(cmd).toEqual({ command: "/opt/bin/codex", args: [] });
	});
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of created.splice(0).reverse()) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
