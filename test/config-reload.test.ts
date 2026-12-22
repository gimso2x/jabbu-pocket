import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelAdapter } from "../src/channel/adapter";
import { ConfigError, loadConfig } from "../src/config";
import type { FileWatchOptions } from "../src/core/file-watch";
import { remoteSshArgv } from "../src/core/remote-shell";
import { ConfigStatusTracker, runConfigReload } from "../src/daemon/config-status";
import { startConfigWatch } from "../src/daemon/config-watch";
import type { Daemon } from "../src/daemon/daemon";
import { checkCodeRollbackJournal, runDoctor } from "../src/daemon/doctor";
import { CLI_FIELDS, LIVE_FIELDS, planReload, RESTART_FIELDS } from "../src/daemon/reload";
import { sshCommand } from "../src/lanes/host";
import { createLogger } from "../src/log";
import { CODE_ROLLBACK_JOURNAL } from "../src/ops/apply";
import { redact } from "../src/redact";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";

/** A fake `watchFiles`: records its options so the test can raise a change itself. */
function harness(reloadConfig: (trigger: string) => unknown) {
	const lines: string[] = [];
	const log = createLogger({ sink: (line) => lines.push(line), clock: { now: () => 0 }, redact });
	const daemon = { reloadConfig } as unknown as Daemon;
	let options: FileWatchOptions | undefined;
	let closed = 0;
	const watch = (o: FileWatchOptions) => {
		options = o;
		return {
			check: () => {},
			close: () => {
				closed++;
			},
		};
	};
	return {
		lines,
		start: () => startConfigWatch({ homeDir: "/home/x", daemon, log, watch }),
		options: () => options as FileWatchOptions,
		closed: () => closed,
	};
}

test('calls reloadConfig("watch") only for config.json changes', () => {
	const triggers: string[] = [];
	const h = harness((trigger) => triggers.push(trigger));
	h.start();
	expect(h.options().paths).toEqual(["/home/x/config.json"]);
	h.options().onChange(["/home/x/config.json"]);
	expect(triggers).toEqual(["watch"]);
});

test("reloadConfig throw logs config_reload_failed trigger=watch and survives", () => {
	const h = harness(() => {
		throw new Error("db is closed");
	});
	h.start();
	expect(() => h.options().onChange(["/home/x/config.json"])).not.toThrow();
	const failed = h.lines.filter((line) => line.includes("event=config_reload_failed"));
	expect(failed).toHaveLength(1);
	expect(failed[0]).toContain("trigger=watch");
	h.options().onError?.(new Error("watch broke"));
	expect(h.lines.some((line) => line.includes("event=config_watch_error"))).toBe(true);
});

test("no reload after stop()", () => {
	const h = harness(() => ({ ok: true }));
	const watcher = h.start();
	watcher.stop();
	expect(h.closed()).toBe(1);
});

test("run.ts order: watch starts after daemon.start and closes before daemon.stop", () => {
	const lines = readFileSync(new URL("../src/daemon/run.ts", import.meta.url), "utf8").split("\n");
	const at = (needle: string): number => lines.findIndex((line) => line.includes(needle));
	const start = at("await daemon.start()");
	const watchStart = at("configWatch = startConfigWatch(");
	const signalStop = at("configWatch?.stop();");
	const daemonStop = at("return daemon.stop();");
	const exitStop = at("configWatch.stop();");
	expect(start).toBeGreaterThan(-1);
	expect(watchStart).toBeGreaterThan(start);
	expect(signalStop).toBeGreaterThan(-1);
	expect(daemonStop).toBeGreaterThan(signalStop);
	expect(exitStop).toBeGreaterThan(watchStart);
});

test("run.ts order: a config change saved during boot is reloaded once the watcher starts", () => {
	const lines = readFileSync(new URL("../src/daemon/run.ts", import.meta.url), "utf8").split("\n");
	const watchStart = lines.findIndex((line) => line.includes("configWatch = startConfigWatch("));
	expect(watchStart).toBeGreaterThan(-1);
	const after = lines.slice(watchStart);
	const catchUp = after.findIndex((line) => line.includes('reloadGuarded(daemon, log, "watch")'));
	expect(catchUp).toBeGreaterThan(0);
	expect(
		after.slice(0, catchUp).some((line) => line.includes("readConfigText(config.homeDir) !== bootConfigText")),
	).toBe(true);
});

describe("config-reload-qa-i-low", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-config-qa-i-low-");
	});
	afterEach(() => home.remove());

	function writeConfig(patch: Record<string, unknown>): void {
		const base = {
			schemaVersion: 1,
			channels: {
				discord: {
					ownerUserId: "100000000000000001",
					applicationId: "600000000000000000",
					botTokenFile: "secrets/discord-bot-token",
				},
			},
			ompExecutable: "/usr/local/bin/omp",
			workspaceDir: "workspace",
		};
		writeFileSync(join(home.dir, "config.json"), JSON.stringify({ ...base, ...patch }), { mode: 0o600 });
	}

	/** `loadConfig` without the token-file checks (the fixtures here only vary other fields). */
	const load = (dir: string) => loadConfig(dir, { checkTokens: false });

	function configError(fn: () => unknown): ConfigError {
		try {
			fn();
		} catch (error) {
			if (error instanceof ConfigError) return error;
			throw error;
		}
		throw new Error("expected ConfigError");
	}

	describe("config.json that is no regular file", () => {
		test("a FIFO is config_unreadable at once instead of blocking the read", () => {
			rmSync(join(home.dir, "config.json"));
			const fifo = join(home.dir, "config.json");
			expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
			// A child process with a deadline: a blocking read kills it instead of hanging the test run.
			const script = `
			import { loadConfig } from ${JSON.stringify(join(import.meta.dir, "..", "src", "config"))};
			import { readConfigText } from ${JSON.stringify(join(import.meta.dir, "..", "src", "ops", "apply"))};
			const text = readConfigText(${JSON.stringify(home.dir)});
			try { loadConfig(${JSON.stringify(home.dir)}); } catch (e) { console.log(String(text), e.code); }
		`;
			const run = Bun.spawnSync([process.execPath, "-e", script], { timeout: 10_000, stdout: "pipe", stderr: "pipe" });
			expect(run.stdout.toString().trim()).toBe("undefined config_unreadable");
		});
	});

	describe("dashboard in reload", () => {
		test("a dashboard change is restart-bound, not live and not cli: the running daemon keeps the old value", () => {
			expect(RESTART_FIELDS as readonly string[]).toContain("dashboard");
			expect(LIVE_FIELDS as readonly string[]).not.toContain("dashboard");
			expect(CLI_FIELDS as readonly string[]).not.toContain("dashboard");
			const current = {
				...home.config,
				dashboard: { port: 7331, usageLimits: { omp: [["omp", "usage", "--json"]] } },
			};
			const fresh = {
				...current,
				dashboard: { port: 7332, usageLimits: { omp: [["omp", "usage", "--json", "--all"]] } },
			};
			const plan = planReload(current, fresh);
			expect(plan.changed).toEqual([]);
			expect(plan.restartRequired).toEqual(["dashboard"]);
			expect(plan.cli).toEqual([]);
			expect(plan.next.dashboard).toEqual(current.dashboard);
		});
	});

	describe("home and workspace layout", () => {
		test("a regular file in place of the home is not a directory", async () => {
			const file = join(home.dir, "afile");
			writeFileSync(file, "x", { mode: 0o700 });
			chmodSync(file, 0o700);
			expect(configError(() => loadConfig(file)).message).toContain("not a directory");
			const lines: string[] = [];
			await runDoctor(file, (line) => lines.push(line), undefined, OFFLINE_DOCTOR);
			expect(lines[0]).toBe(`fail home: ${file} is not a directory`);
		});

		test.each(["secrets", "secrets/w", ".", "config.json"])("workspaceDir %s is config_invalid", (workspaceDir) => {
			writeConfig({ workspaceDir });
			expect(configError(() => load(home.dir)).message).toContain("workspaceDir");
		});

		test("a workspace beside secrets/ is fine", () => {
			writeConfig({ workspaceDir: "work" });
			expect(load(home.dir).workspaceDir).toBe(join(home.dir, "work"));
		});
	});

	describe("dispatchHosts.<h>.ssh", () => {
		test.each(["-oProxyCommand=x", "a\0b", "ho st", "wsl\n", ""])("%j is config_invalid", (ssh) => {
			writeConfig({ dispatchHosts: { wsl: { ssh } } });
			expect(configError(() => load(home.dir)).message).toContain("dispatchHosts.wsl.ssh");
		});

		test("an alias, user@host and an IPv6 literal pass", () => {
			for (const ssh of ["wsl", "ubuntu@10.0.0.5", "::1"]) {
				writeConfig({ dispatchHosts: { wsl: { ssh } } });
				expect(load(home.dir).dispatchHosts?.wsl?.ssh).toBe(ssh);
			}
		});

		test("every ssh argv puts -- before the target", () => {
			for (const argv of [remoteSshArgv("wsl", "omp", ["x"]), sshCommand("wsl", ["true"])]) {
				expect(argv.indexOf("--")).toBe(argv.indexOf("wsl") - 1);
			}
		});
	});

	describe("doctor code rollback line", () => {
		test("control characters in the journal cannot start a second line", () => {
			const repo = mkdtempSync(join(tmpdir(), "jabbu-doctor-journal-"));
			try {
				expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
				mkdirSync(join(repo, ".git"), { recursive: true });
				writeFileSync(
					join(repo, ".git", CODE_ROLLBACK_JOURNAL),
					JSON.stringify({ lastGood: "aaaaaaaa", head: "bbbbbbbb", stamp: "x\nok forged", home: home.dir }),
				);
				const warnings: string[] = [];
				checkCodeRollbackJournal(repo, (name, detail) => warnings.push(`${name}: ${detail}`));
				expect(warnings).toHaveLength(1);
				expect(warnings[0]).not.toContain("\n");
				expect(warnings[0]).toContain("x\\u000aok forged");
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		});
	});

	describe("quarantine recheck on reload", () => {
		test("unchanged config reload still calls recheckUnreadableChannels with configured ids and logs when cleared", () => {
			writeConfig({
				channels: {
					discord: {
						ownerUserId: "100000000000000001",
						applicationId: "600000000000000000",
						botTokenFile: "secrets/discord-bot-token",
						mentionFreeChannels: ["100000000000000011", "100000000000000012"],
						laneChannelId: "100000000000000012",
						alertChannelId: "100000000000000013",
						laneForumId: "100000000000000099",
					},
				},
			});
			let current = load(home.dir);
			const lines: string[] = [];
			const log = createLogger({ sink: (line) => lines.push(line), clock: { now: () => 0 }, redact });
			const rechecked: Array<readonly string[] | undefined> = [];
			const adapter = {
				setChannelPolicy: () => {},
				recheckUnreadableChannels: (channelIds?: readonly string[]) => {
					rechecked.push(channelIds);
					return 1;
				},
			} as unknown as ChannelAdapter;

			const result = runConfigReload(
				{
					current: () => current,
					apply: (next) => {
						current = next;
					},
					log,
					store: undefined,
					quota: undefined,
					broker: undefined,
					adapters: new Map([["discord", adapter]]),
					status: new ConfigStatusTracker(),
				},
				"ipc",
			);

			expect(result.ok).toBe(true);
			expect(result.ok && result.changed).toEqual([]);
			expect(rechecked).toEqual([["100000000000000011", "100000000000000012", "100000000000000013"]]);
			expect(
				lines.some((line) => line.includes("event=discord_quarantine_recheck") && line.includes("cleared=1")),
			).toBe(true);
		});
	});
});
