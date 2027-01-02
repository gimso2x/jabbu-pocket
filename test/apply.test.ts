import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCommand, homeDeps, peerApplyOptions } from "../src/cli/apply";
import { waitForDrain } from "../src/cli/drain";
import { doctorCommand } from "../src/cli/index";
import { APPLY_USAGE } from "../src/cli/usage";
import { openBotStore } from "../src/core/origin";
import { crashHook } from "../src/crash";
import { checkCodeRollbackJournal } from "../src/daemon/doctor";
import { startIpcServer } from "../src/daemon/ipc";
import { IpcNoResponse } from "../src/ipc-errors";
import { currentBootId } from "../src/lock";
import {
	type ApplyDeps,
	type ApplyOptions,
	type ApplyOutcome,
	type ApplyReceipt,
	BackupUnusableError,
	CODE_ROLLBACK_JOURNAL,
	DEFAULT_DRAIN_CUT_MIN,
	detachedApplyCommand,
	findDaemonUnits,
	isReportOrigin,
	type PeerApply,
	readAutoLandHold,
	reportThreadPattern,
	revertCommandFor,
	runApply,
	SYSTEMCTL_TIMEOUT_MS,
	spawnRunner,
} from "../src/ops/apply";
import { createApplyLock, parseApplyLock, reclaimStaleApplyLock, releaseApplyLock } from "../src/ops/apply-lock";
import { BOOT_BACKUP_MAX_WAIT_MS, TRANSPORTS_TIMEOUT_MS, waitTransports } from "../src/ops/apply-wait";
import type { BackupResult } from "../src/ops/backup";
import { DEPS_MARKER, depsHash, ensureDeps, INSTALL_LOCK_FILE, INSTALL_LOCK_WAIT_MS } from "../src/ops/deps";
import type { Gate } from "../src/ops/gates";
import type { SweepHeartbeat } from "../src/ops/heartbeat";
import { RESTART_CUT_FILE } from "../src/ops/recovery-restart-cut";
import type { RunResult } from "../src/ops/run-types";
import { renderUnits } from "../src/ops/units-render";
import { SCHEMA_VERSION } from "../src/store/schema-version";
import { discordConfig } from "./helpers/core-fixtures-c";
import { copyRepo, fixtureTemplate, git, makeRepo } from "./helpers/git-fixtures";
import { until } from "./helpers/process-wait";
import { trackedTempDir } from "./helpers/tracked-temp-dir";
import { treeSnapshot } from "./helpers/tree-snapshot";
import { within } from "./helpers/within";

describe("apply", () => {
	const HEAD = "a".repeat(40);
	const PREV = "b".repeat(40);
	const T0 = Date.UTC(2026, 9, 30, 5, 0, 0);

	/** A minimal config that loads: last-good fixtures must be restorable now that rollback validates them. */
	const GOOD_CONFIG = JSON.stringify(discordConfig({}, { botTokenFile: "secrets/discord-bot-token" }));

	let root: string;
	let home: string;
	let repo: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "jabbu-apply-"));
		home = join(root, "home");
		repo = join(root, "repo");
		mkdirSync(home, { mode: 0o700 });
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "main.ts"), "");
		writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
		writeFileSync(join(repo, "bun.lock"), "lock-1\n");
		markDepsInstalled();
		mkdirSync(join(root, "gitdir"));
		writeFileSync(join(home, "config.json"), '{"v":"before"}', { mode: 0o600 });
	});

	/** The checkout's node_modules as installed from its current package.json and bun.lock. */
	function markDepsInstalled(): void {
		mkdirSync(join(repo, "node_modules"), { recursive: true });
		writeFileSync(join(repo, DEPS_MARKER), `${depsHash(repo)}\n`);
	}

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	interface World {
		clock: number;
		branch: string;
		headSha: string;
		mainSha: string;
		srcStatus: string;
		activeEnterUnix: string;
		restartRc: number;
		activeRc: number;
		/** `systemctl --user show-environment` answers (a systemd user session exists). */
		userSession: boolean;
		drainCancels: number;
		/** `drain_cut` requests the daemon got; each one writes the cut record as the daemon would. */
		drainCuts: unknown[];
		drainCutResponse: unknown;
		/** `drain_cut` throws this after writing the cut file (a lost reply after the daemon did the work). */
		drainCutError: unknown;
		/** `drain_cut_status` requests the daemon got. */
		drainCutStatuses: unknown[];
		/** `drain_cut_status` answers this instead of deriving from the cut file; undefined = derive. */
		drainCutStatusResponse: unknown;
		/** `drain_cut_status` throws this. */
		drainCutStatusError: unknown;
		/** Whether a restart yields a freshly started daemon (lock startedAt after the restart). */
		restartMakesFreshDaemon: boolean;
		lockStartedAt: number | undefined;
		/** The heartbeat stamp; default: written by the daemon holding the lock, 0.5 s after its start, transports up. */
		heartbeat: ((world: World) => SweepHeartbeat | undefined) | undefined;
		commands: string[][];
		envs: Array<Record<string, string> | undefined>;
		drainResult: Awaited<ReturnType<ApplyDeps["drain"]>>;
		injects: unknown[];
		injectError: boolean;
		/** Inject calls that fail to connect (daemon socket down) before one goes through. */
		injectConnectFailures: number;
		injectResponse: unknown;
		/** `notify` requests (`reportPlain`); answered `{ ok: true }`. */
		notifies: unknown[];
		/** Report requests (`notify`/`inject`) in the order the daemon received them. */
		reportOps: string[];
		drains: number;
		backups: number;
		/** Runs when `systemctl restart` is requested; lets a test change config.json as the new code would. */
		onRestart: (n: number) => void;
		/** `bun install` calls, with whether the deps marker still existed at the call. */
		installs: Array<{ cmd: string[]; markerAtCall: boolean }>;
		installRc: number;
		/** `systemctl --user list-units` output and the `show -p Id …` blocks of those units (default: none). */
		listUnits: string;
		unitsShow: string;
		/** `systemctl show -p ExecStart` answer for the unit (default: this checkout's daemon argv). */
		execStart: string | undefined;
		/** `systemctl restart` of a dashboard unit. */
		dashboardRestartRc: number;
	}

	function makeWorld(over: Partial<World> = {}): World {
		return {
			clock: T0,
			branch: "main",
			headSha: HEAD,
			mainSha: HEAD,
			srcStatus: "",
			activeEnterUnix: "@0",
			restartRc: 0,
			activeRc: 0,
			userSession: true,
			drainCancels: 0,
			drainCuts: [],
			drainCutResponse: { ok: true, opRefs: 1, approvals: 1 },
			drainCutError: undefined,
			drainCutStatuses: [],
			drainCutStatusResponse: undefined,
			drainCutStatusError: undefined,
			restartMakesFreshDaemon: true,
			lockStartedAt: T0 - 3_600_000,
			heartbeat: undefined,
			commands: [],
			envs: [],
			drainResult: { ok: true, counts: { turns: 0, hostTools: 0, approvals: 0 } },
			injects: [],
			injectError: false,
			injectConnectFailures: 0,
			injectResponse: { ok: true, nonce: "n", threadRef: "t" },
			notifies: [],
			reportOps: [],
			drains: 0,
			backups: 0,
			onRestart: () => {},
			installs: [],
			installRc: 0,
			listUnits: "",
			unitsShow: "",
			execStart: undefined,
			dashboardRestartRc: 0,
			...over,
		};
	}

	let nextPid = 40_000;

	function makeDeps(world: World, over: Partial<ApplyDeps> = {}): ApplyDeps {
		let restarts = 0;
		const run = async (cmd: string[], opts?: { env?: Record<string, string> }): Promise<RunResult> => {
			world.commands.push(cmd);
			world.envs.push(opts?.env);
			const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
			if (cmd[0] === "git") {
				const sub = cmd.slice(3);
				if (sub[0] === "branch") return ok(`${world.branch}\n`);
				if (sub[0] === "rev-parse" && sub.at(-1) === "HEAD") return ok(`${world.headSha}\n`);
				if (sub[0] === "rev-parse" && sub.at(-1) === "main") return ok(`${world.mainSha}\n`);
				if (sub[0] === "rev-parse" && sub.at(-1) === "--absolute-git-dir") return ok(`${join(root, "gitdir")}\n`);
				if (sub[0] === "rev-parse") return ok(`${PREV}\n`);
				// Every move of this fake main is a merge that landed: the old head is an ancestor of the new one.
				if (sub[0] === "merge-base") return ok();
				if (sub[0] === "status") {
					// The pathspecs after `--` scope the output, as real git does.
					const sep = sub.indexOf("--");
					if (sep === -1) return ok(world.srcStatus);
					const specs = sub.slice(sep + 1);
					const lines = world.srcStatus.split("\n").filter((line) => {
						if (line.trim() === "") return false;
						const path = line.slice(3).split(" -> ").at(-1) ?? "";
						return specs.some((spec) => path === spec || path.startsWith(`${spec}/`));
					});
					return ok(lines.length > 0 ? `${lines.join("\n")}\n` : "");
				}
			}
			if (cmd[0] === "systemctl" && cmd[2] === "is-active") return { code: world.activeRc, stdout: "", stderr: "" };
			if (cmd[0] === "systemctl" && cmd[2] === "show-environment")
				return { code: world.userSession ? 0 : 1, stdout: "", stderr: "" };
			if (cmd[0] === "systemctl" && cmd[2] === "list-units") return ok(world.listUnits);
			if (cmd[0] === "systemctl" && cmd[2] === "show" && cmd.includes("Id")) {
				// Only the blocks of the units asked for, as systemctl answers.
				const blocks = world.unitsShow.split("\n\n").filter((block) => {
					const id = /^Id=(.+)$/m.exec(block)?.[1];
					return id !== undefined && cmd.includes(id);
				});
				return ok(blocks.join("\n\n"));
			}
			if (cmd[0] === "systemctl" && cmd[2] === "show" && cmd.includes("ExecStart")) {
				// The preflight show asks for ExecStart and ActiveEnterTimestamp together; the answer carries both.
				const execStart =
					world.execStart ??
					`ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun --no-env-file --config=/dev/null ${join(repo, "src", "main.ts")} daemon ; }`;
				return ok(`${execStart.trimEnd()}\nActiveEnterTimestamp=${world.activeEnterUnix}\n`);
			}
			if (cmd[0] === "systemctl" && cmd[2] === "show") return ok(`${world.activeEnterUnix}\n`);
			if (cmd[0] === "systemctl" && cmd[2] === "restart" && cmd[3]?.includes("dashboard")) {
				return world.dashboardRestartRc === 0
					? ok()
					: { code: world.dashboardRestartRc, stdout: "", stderr: "unit busy" };
			}
			if (cmd[0] === "systemctl" && cmd[2] === "restart") {
				restarts += 1;
				world.onRestart(restarts);
				if (world.restartRc !== 0) return { code: world.restartRc, stdout: "", stderr: "boom" };
				if (world.restartMakesFreshDaemon) world.lockStartedAt = world.clock + 1_000;
				return ok();
			}
			if (cmd[0] === "timeout" && cmd[3] === "install") {
				world.installs.push({ cmd, markerAtCall: existsSync(join(repo, DEPS_MARKER)) });
				return world.installRc === 0
					? ok("installed\n")
					: { code: world.installRc, stdout: "", stderr: Array.from({ length: 30 }, (_, i) => `err ${i}`).join("\n") };
			}
			throw new Error(`unexpected command ${cmd.join(" ")}`);
		};
		const gates: Gate[] = [
			{ name: "backup_age", state: "closed", detail: "ok" },
			{ name: "origin_silent", state: "open", detail: "1 pending" },
		];
		return {
			homeDir: home,
			unit: "jabbu",
			repoDir: repo,
			pathEnv: "/h/.local/bin:/h/.bun/bin:/usr/bin",
			now: () => world.clock,
			sleep: async (ms) => {
				world.clock += ms;
			},
			run,
			callDaemon: async (request) => {
				const op = (request as { op: string }).op;
				if (op === "inject" || op === "notify") world.reportOps.push(op);
				if (op === "inject") {
					world.injects.push(request);
					if (world.injectError) throw new Error("socket gone");
					if (world.injects.length <= world.injectConnectFailures)
						throw Object.assign(new Error("Failed to connect"), { code: "ECONNREFUSED" });
					return world.injectResponse;
				}
				if (op === "notify") {
					world.notifies.push(request);
					return { ok: true };
				}
				if (op === "drain_cancel") world.drainCancels += 1;
				if (op === "drain_cut") {
					world.drainCuts.push(request);
					const stamp = (request as { applyStamp: string }).applyStamp;
					writeFileSync(join(home, RESTART_CUT_FILE), JSON.stringify({ at: 0, applyStamp: stamp, opRefs: [] }), {
						mode: 0o600,
					});
					if (world.drainCutError !== undefined) throw world.drainCutError;
					return world.drainCutResponse;
				}
				if (op === "drain_cut_status") {
					world.drainCutStatuses.push(request);
					if (world.drainCutStatusError !== undefined) throw world.drainCutStatusError;
					if (world.drainCutStatusResponse !== undefined) return world.drainCutStatusResponse;
					const stamp = (request as { applyStamp: string }).applyStamp;
					let cut: unknown = null;
					try {
						const parsed = JSON.parse(readFileSync(join(home, RESTART_CUT_FILE), "utf8")) as {
							applyStamp?: unknown;
						};
						if (parsed.applyStamp === stamp) cut = { applyStamp: stamp, opRefs: 0, approvals: 1 };
					} catch {
						// No cut file (or unreadable): no cut for this stamp.
					}
					return { ok: true, cut };
				}
				return { ok: true, status: {} };
			},
			drain: async () => {
				world.drains += 1;
				return world.drainResult;
			},
			backup: () => {
				world.backups += 1;
				return { file: join(home, "backups", "jabbu-20261030-050000.db") } as BackupResult;
			},
			gates: () => gates,
			doctor: async () => ({ code: 1, lines: ["ok home: x", "fail omp: missing"] }),
			lockStartedAt: () => world.lockStartedAt,
			heartbeat: () => {
				if (world.heartbeat !== undefined) return world.heartbeat(world);
				if (world.lockStartedAt === undefined) return undefined;
				const since = new Date(world.lockStartedAt);
				return { ts: new Date(world.lockStartedAt + 500), loopMs: 1, discord: { state: "up", since }, draining: false };
			},
			pid: nextPid++,
			isAlive: () => true,
			isExecutable: (path) => path === "/h/.local/bin/bun",
			log: () => {},
			...over,
		};
	}

	const restartCommands = (world: World): string[][] =>
		world.commands.filter((c) => c[0] === "systemctl" && c[2] === "restart");

	function readReceipt(receipt: ApplyReceipt): ApplyReceipt {
		return JSON.parse(readFileSync(receipt.receiptPath, "utf8")) as ApplyReceipt;
	}

	/** The receipt's steps in order, a failed one with a `!` after its name: `["preflight", "backup", "drain!"]`. */
	const stepResults = (receipt: ApplyReceipt): string[] => receipt.steps.map((s) => (s.ok ? s.name : `${s.name}!`));
	const stepNames = (receipt: ApplyReceipt): string[] => receipt.steps.map((s) => s.name);
	const stepOf = (receipt: ApplyReceipt, name: string) => receipt.steps.find((s) => s.name === name);
	/** The steps every apply that gets past its drain starts with, and the steps after a restart that comes up. */
	const UP_TO_DRAIN = ["preflight", "backup", "drain"];
	const AFTER_RESTART = ["ready", "transports", "verify", "last_good", "dashboard"];
	/** The steps of an apply whose restarted daemon never came up and whose config rollback failed as well. */
	const CONFIG_ROLLBACK_FAILED = [...UP_TO_DRAIN, "restart", "ready!", "rollback!"];

	/** An apply's outcome with the fake world it ran against. */
	type Applied = ApplyOutcome & { world: World };

	/** One apply with `options` on a fresh world made with `over`; the world comes back with the outcome. */
	async function applyIn(over: Partial<World> = {}, options = base, deps: Partial<ApplyDeps> = {}): Promise<Applied> {
		const world = makeWorld(over);
		return { world, ...(await runApply(options, makeDeps(world, deps))) };
	}

	/** The apply restart and the config rollback restart bring no fresh daemon; restart n >= `freshFrom` does. */
	function failingWorld(freshFrom = 3): World {
		const world = makeWorld({ restartMakesFreshDaemon: false });
		world.onRestart = (n) => {
			world.restartMakesFreshDaemon = n >= freshFrom;
		};
		return world;
	}

	/** A drain that ends with the daemon unreachable, `error` the IPC failure. */
	const unreachable = (error = "ENOENT"): Partial<World> => ({
		drainResult: { ok: false, reason: "unreachable", error },
	});

	/** A heartbeat stamped `ts` whose Discord transport has been `state` since `since`. */
	function beat(ts: Date, since: Date, state: "up" | "down" = "up"): SweepHeartbeat {
		return { ts, loopMs: 1, discord: { state, since } };
	}

	const MOVED = "c".repeat(40);

	/** One apply on a fresh world where a merge moves HEAD (and main) to MOVED while the drain runs. */
	async function applyMovingHead(over: Partial<ApplyDeps> = {}) {
		const world = makeWorld();
		const deps = makeDeps(world, over);
		const drain: ApplyDeps["drain"] = async (timeoutMin) => {
			const result = await deps.drain(timeoutMin);
			world.headSha = MOVED;
			world.mainSha = MOVED;
			return result;
		};
		return { world, ...(await runApply(base, { ...deps, drain })) };
	}

	const GIT_ENV = {
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@t",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@t",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	/** A shell command (real git) in `cwd`, default the checkout; a non-zero exit throws with its stderr. */
	const sh = (cmd: string, cwd = repo): string => {
		const out = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: { ...process.env, ...GIT_ENV } });
		if (out.exitCode !== 0) throw new Error(`${cmd}: ${out.stderr.toString()}`);
		return out.stdout.toString().trim();
	};

	async function captureStderr(fn: () => Promise<void>): Promise<string> {
		const written: string[] = [];
		const write = process.stderr.write;
		process.stderr.write = ((chunk: string) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			await fn();
		} finally {
			process.stderr.write = write;
		}
		return written.join("");
	}

	async function withNamedRepo(name: string, fn: () => Promise<void>): Promise<void> {
		const plain = repo;
		repo = join(root, name);
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "main.ts"), "");
		writeFileSync(join(repo, "package.json"), '{"name":"x"}\n');
		writeFileSync(join(repo, "bun.lock"), "lock-1\n");
		markDepsInstalled();
		try {
			await fn();
		} finally {
			repo = plain;
		}
	}

	const base: ApplyOptions = { timeoutMin: 5, stamp: "20261030-140000" };
	/** `--merged-at T0`, and the start (unix s) of a daemon that came up a minute after that merge. */
	const merged: ApplyOptions = { ...base, mergedAt: new Date(T0) };
	const DAEMON_SINCE = Math.floor((T0 + 60_000) / 1000);
	/** `options` plus the report target: the channel origin and thread the follow-up is injected into. */
	const withReport = (options: ApplyOptions): ApplyOptions => ({
		...options,
		reportOrigin: "discord/ch/111111111111111111",
		reportThread: "700000000000000001",
	});

	describe("runApply precheck", () => {
		test("a checkout on another branch is SKIPPED: exit 3, nothing backed up or restarted, receipt written", async () => {
			const { world, exitCode, receipt } = await applyIn({ branch: "optimize-20261027" });
			expect(exitCode).toBe(3);
			expect(receipt.status).toBe("skipped");
			expect(receipt.steps[0]?.detail).toContain("optimize-20261027");
			expect(world.backups).toBe(0);
			expect(restartCommands(world)).toHaveLength(0);
			expect(readReceipt(receipt).receiptPath).toBe(join(home, "logs", "apply-20261030-140000.json"));
		});

		test("HEAD differing from main, uncommitted src changes and a missing bun each SKIP", async () => {
			for (const over of [{ headSha: PREV }, { srcStatus: " M src/main.ts\n" }]) {
				const { world, exitCode } = await applyIn(over);
				expect(exitCode).toBe(3);
				expect(restartCommands(world)).toHaveLength(0);
			}
			const outcome = await applyIn({}, base, { isExecutable: () => false });
			expect(outcome.exitCode).toBe(3);
			expect(outcome.receipt.steps[0]?.detail).toContain("bun not found");
		});

		test("a dirty package.json + bun.lock pair is refused at preflight (F5)", async () => {
			const { world, exitCode, receipt } = await applyIn({ srcStatus: " M package.json\n M bun.lock\n" });
			expect(exitCode).toBe(3);
			expect(receipt.status).toBe("skipped");
			expect(receipt.steps[0]?.detail).toContain("uncommitted changes to package.json, bun.lock");
			expect(world.backups).toBe(0);
			expect(restartCommands(world)).toHaveLength(0);
		});

		test("children run with ~/.local/bin and ~/.bun/bin first on PATH", async () => {
			const { world } = await applyIn();
			for (const env of world.envs) expect(env?.PATH?.startsWith("/h/.local/bin:/h/.bun/bin")).toBe(true);
		});

		test("a daemon that started after --merged-at already runs the change: success without backup or restart", async () => {
			const { world, exitCode, receipt } = await applyIn({ activeEnterUnix: `@${DAEMON_SINCE}` }, merged);
			expect(exitCode).toBe(0);
			expect(receipt.status).toBe("already_applied");
			expect(world.backups).toBe(0);
			expect(restartCommands(world)).toHaveLength(0);

			const again = await applyIn({ activeEnterUnix: `@${Math.floor((T0 - 60_000) / 1000)}` }, merged);
			expect(again.receipt.status).toBe("ok");
			expect(restartCommands(again.world)).toHaveLength(1);
		});
	});

	describe("runApply bot omp profile sync (omp-isolation AC-6)", () => {
		test("with ompProfile the sync runs before the drain and its count is in the receipt", async () => {
			const world = makeWorld();
			let drainsAtSync = -1;
			const deps = makeDeps(world, {
				ompSync: () => {
					drainsAtSync = world.drains;
					return { changed: 3 };
				},
			});
			const { exitCode, receipt } = await runApply(base, deps);
			expect(exitCode).toBe(0);
			expect(drainsAtSync).toBe(0);
			expect(stepNames(receipt)).toEqual(["preflight", "backup", "omp_sync", "drain", "restart", ...AFTER_RESTART]);
			expect(stepOf(receipt, "omp_sync")?.detail).toBe("omp_profile_sync changed=3");
			expect(restartCommands(world)).toHaveLength(1);
		});

		test("the CLI wires the sync only for a home whose config sets ompProfile", () => {
			const token = `${["TEST", "discord", "0"].join("-")}\n`;
			mkdirSync(join(home, "secrets"), { mode: 0o700 });
			writeFileSync(join(home, "secrets", "discord-bot-token"), token, { mode: 0o600 });
			writeFileSync(join(home, "config.json"), GOOD_CONFIG);
			expect(homeDeps(home, "jabbu", "/usr/bin").ompSync).toBeUndefined();
			writeFileSync(join(home, "config.json"), JSON.stringify({ ...JSON.parse(GOOD_CONFIG), ompProfile: "jabbu" }));
			expect(homeDeps(home, "jabbu", "/usr/bin").ompSync).toBeFunction();
		});

		test("a failed sync ends the apply: no drain, no restart, exit 1", async () => {
			const { world, exitCode, receipt } = await applyIn({}, base, {
				ompSync: () => {
					throw new Error("source agent dir /x does not exist");
				},
			});
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(receipt.steps.at(-1)).toMatchObject({
				name: "omp_sync",
				ok: false,
				detail: "source agent dir /x does not exist",
			});
			expect(world.drains).toBe(0);
			expect(restartCommands(world)).toHaveLength(0);
		});
	});

	describe("runApply execution", () => {
		test("success: backup, drain, one restart, fresh daemon; gates/doctor recorded; receipt has every step", async () => {
			const { world, exitCode, receipt } = await applyIn();
			expect(exitCode).toBe(0);
			expect(receipt.status).toBe("ok");
			expect(stepResults(receipt)).toEqual([...UP_TO_DRAIN, "restart", ...AFTER_RESTART]);
			expect(receipt.steps.at(-1)?.detail).toBe("skipped: no active dashboard unit of this home");
			expect(stepOf(receipt, "transports")?.detail).toBe("discord=up");
			expect(readFileSync(join(home, "config.json.last-good"), "utf8")).toBe('{"v":"before"}');
			expect(statSync(join(home, "config.json.last-good")).mode & 0o777).toBe(0o600);
			expect(restartCommands(world)).toHaveLength(1);
			expect(receipt.gates).toEqual({ open: 1, total: 2, opened: ["origin_silent(1 pending)"] });
			expect(receipt.doctor).toEqual({ code: 1, failed: ["fail omp: missing"] });
			expect(receipt.previousHead).toBe(PREV);
			expect(receipt.revertCommand).toContain(`read-tree -m -u HEAD ${PREV}`);
			const disk = readReceipt(receipt);
			expect(disk.steps.every((s) => typeof s.ms === "number")).toBe(true);
			expect(statSync(receipt.receiptPath).mode & 0o777).toBe(0o600);
			const configCopy = `${join(home, "config.json")}.bak-20261030-140000-apply`;
			expect(readFileSync(configCopy, "utf8")).toBe('{"v":"before"}');
			expect(statSync(configCopy).mode & 0o777).toBe(0o600);
		});

		test("a receipt that cannot be written (logs is a file) does not fail the apply (F1)", async () => {
			writeFileSync(join(home, "logs"), "not a directory");
			const logged: string[] = [];
			const { world, exitCode, receipt } = await applyIn({}, base, { log: (line) => logged.push(line) });
			expect(exitCode).toBe(0);
			expect(receipt.status).toBe("ok");
			expect(receipt.receiptWriteFailed).toMatch(/ENOTDIR|EEXIST/);
			expect(existsSync(receipt.receiptPath)).toBe(false);
			expect(logged.some((line) => line.startsWith("apply receipt write failed"))).toBe(true);
			expect(restartCommands(world)).toHaveLength(1);
		});

		test("last_good records the config the restarted daemon loaded, not an edit made during apply", async () => {
			const { exitCode, receipt } = await applyIn({}, base, {
				doctor: async () => {
					writeFileSync(join(home, "config.json"), '{"v":"edited-during-apply"}');
					return { code: 1, lines: ["ok home: x", "fail omp: missing"] };
				},
			});
			expect(exitCode).toBe(0);
			expect(stepOf(receipt, "last_good")?.ok).toBe(true);
			expect(readFileSync(join(home, "config.json.last-good"), "utf8")).toBe('{"v":"before"}');
		});

		test("transports: a stamp from before the restart never counts; a fresh one with a transport down rolls back", async () => {
			writeFileSync(join(home, "config.json.last-good"), GOOD_CONFIG, { mode: 0o600 });
			const oldStamp = new Date(T0 - 1_000); // the old daemon's last beat: transports up, but before the restart
			// The rollback restart's daemon beats with every transport up: only then is the config rollback a success.
			const stale = await applyIn({
				heartbeat: (w) => {
					if (restartCommands(w).length === 1) return beat(oldStamp, oldStamp);
					const since = new Date(w.lockStartedAt ?? 0);
					return beat(new Date(since.getTime() + 500), since);
				},
			});
			expect(stale.exitCode).toBe(1);
			expect(stepResults(stale.receipt)).toEqual([...UP_TO_DRAIN, "restart", "ready", "transports!", "rollback"]);
			expect(stepOf(stale.receipt, "transports")?.detail).toContain("from before the restart");
			expect(stale.receipt.steps.at(-1)?.detail).toContain("transports ok: discord=up");
			expect(restartCommands(stale.world)).toHaveLength(2);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe(GOOD_CONFIG);

			// The rollback restart answers IPC but no fresh heartbeat ever shows the transports: not a recovery, the
			// config rollback fails and the code rollback branch decides (no head.last-good here, so it is skipped).
			rmSync(join(home, "logs"), { recursive: true, force: true });
			writeFileSync(join(home, "config.json.last-good"), GOOD_CONFIG, { mode: 0o600 });
			const noTransports = await applyIn(
				{ heartbeat: (w) => (restartCommands(w).length === 1 ? beat(oldStamp, oldStamp) : undefined) },
				{ ...base, stamp: "20261030-143000" },
			);
			expect(noTransports.exitCode).toBe(1);
			expect(stepResults(noTransports.receipt)).toEqual([
				...UP_TO_DRAIN,
				"restart",
				"ready",
				"transports!",
				"rollback!",
			]);
			const rollback = noTransports.receipt.steps.at(-1)?.detail;
			expect(rollback).toContain("transports failed: transports not up within 120s: no heartbeat");
			expect(rollback).toContain("code rollback skipped");
			expect(restartCommands(noTransports.world)).toHaveLength(2);

			rmSync(join(home, "logs"), { recursive: true, force: true });
			const failed = await applyIn(
				{ heartbeat: (w) => beat(new Date(w.clock), new Date(w.lockStartedAt ?? 0), "down") },
				{ ...base, stamp: "20261030-150000" },
			);
			expect(failed.exitCode).toBe(1);
			expect(stepOf(failed.receipt, "transports")?.detail).toBe(
				"transports not up within 120s: down: discord (discord=down)",
			);
		});

		test("transports: a transport the daemon does not run (no field in the stamp) is not waited for", async () => {
			const world = makeWorld();
			world.heartbeat = (w) => ({ ts: new Date((w.lockStartedAt ?? 0) + 500), loopMs: 1 });
			const { exitCode, receipt } = await runApply(base, makeDeps(world));
			expect(exitCode).toBe(0);
			expect(receipt.steps.find((s) => s.name === "transports")?.detail).toBe("discord=off");
		});

		/** The receipt (and its file) name MOVED as the head the restart step decided on, the preflight HEAD kept apart. */
		function expectMovedHead(receipt: ApplyReceipt, restartDetail: string): void {
			expect(receipt.head).toBe(MOVED);
			expect(receipt.headAtPreflight).toBe(HEAD);
			expect(stepOf(receipt, "restart")?.detail).toBe(restartDetail);
			expect(readReceipt(receipt).head).toBe(MOVED);
		}

		test("a merge landing during drain: the receipt head is the commit the restart loads, preflight head kept", async () => {
			const { exitCode, receipt } = await applyMovingHead();
			expect(exitCode).toBe(0);
			expectMovedHead(receipt, "restart requested (HEAD moved after preflight: aaaaaaa→ccccccc)");
		});

		test("a merge landing during drain whose new code cannot migrate the backup: refuses the restart, cancels the drain, no rollback", async () => {
			const { world, exitCode, receipt } = await applyMovingHead({
				revalidateBackup: async () => {
					throw new Error("migration fails: boom");
				},
			});
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(stepResults(receipt)).toEqual([...UP_TO_DRAIN, "restart!"]);
			expectMovedHead(
				receipt,
				"HEAD moved after preflight to ccccccc but the new code cannot open the ledger snapshot: migration fails: boom; not restarted (drain cancelled)",
			);
			expect(restartCommands(world)).toHaveLength(0);
			expect(world.drainCancels).toBe(1);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"v":"before"}');
		});

		test("a merge landing during drain whose new code can migrate the backup: proceeds as pinned", async () => {
			const { exitCode, receipt } = await applyMovingHead({ revalidateBackup: async () => {} });
			expect(exitCode).toBe(0);
			expectMovedHead(receipt, "restart requested (HEAD moved after preflight: aaaaaaa→ccccccc)");
		});

		/** Two merges after preflight: the first during the drain, the second (to MOVED) as the restart step re-reads HEAD, the first one's dependencies installed. */
		async function runWithSecondMerge(installFails: boolean) {
			const world = makeWorld();
			const deps = makeDeps(world);
			const moved1 = "b".repeat(40);
			let secondMergeArmed = false;
			const wrappedRun = deps.run;
			const outcome = await runApply(base, {
				...deps,
				drain: async (timeoutMin) => {
					const result = await deps.drain(timeoutMin);
					world.headSha = moved1;
					world.mainSha = moved1;
					writeFileSync(join(repo, "package.json"), "pkg-2\n");
					writeFileSync(join(repo, "bun.lock"), "lock-2\n");
					secondMergeArmed = true;
					return result;
				},
				revalidateBackup: async () => {},
				run: (async (cmd: string[], opts?: { env?: Record<string, string> }) => {
					const headRead = cmd[0] === "git" && cmd[3] === "rev-parse" && cmd[4] === "HEAD";
					if (secondMergeArmed && world.installs.length > 0 && headRead) {
						secondMergeArmed = false;
						writeFileSync(join(repo, "package.json"), "pkg-3\n");
						writeFileSync(join(repo, "bun.lock"), "lock-3\n");
						world.headSha = MOVED;
						world.mainSha = MOVED;
						if (installFails) world.installRc = 1;
					}
					return wrappedRun(cmd, opts);
				}) as ApplyDeps["run"],
			});
			return { world, ...outcome };
		}

		test("r44 F4: a second merge between the deps install and restart re-installs deps", async () => {
			const { world, exitCode, receipt } = await runWithSecondMerge(false);
			expect(exitCode).toBe(0);
			expect(world.installs).toHaveLength(2);
			expectMovedHead(
				receipt,
				`restart requested (HEAD moved after preflight: aaaaaaa→ccccccc; deps bun install --frozen-lockfile ok, deps ${depsHash(repo).slice(0, 8)})`,
			);
		});

		test("r44 F4: a second merge whose deps install fails refuses the restart", async () => {
			const { world, exitCode, receipt } = await runWithSecondMerge(true);
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(stepResults(receipt)).toEqual([...UP_TO_DRAIN, "deps", "restart!"]);
			const tail = Array.from({ length: 20 }, (_, i) => `err ${i + 10}`).join("\n");
			expectMovedHead(
				receipt,
				`HEAD moved after preflight to ccccccc but deps install failed: bun install --frozen-lockfile rc=1:\n${tail}; not restarted (drain cancelled)`,
			);
			expect(restartCommands(world)).toHaveLength(0);
			expect(world.drainCancels).toBe(1);
			expect(world.installs).toHaveLength(2);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"v":"before"}');
		});

		test("a restart that fails twice (apply and rollback) skips the code rollback target without waiting for ready", async () => {
			const { world, exitCode, receipt } = await applyIn({ restartRc: 1 });
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(stepResults(receipt)).toEqual([...UP_TO_DRAIN, "restart!", "rollback!"]);
			const rollback = stepOf(receipt, "rollback")?.detail ?? "";
			expect(rollback).toContain("systemctl restart rc=1: boom");
			expect(rollback).toContain("code rollback skipped: head.last-good 없음");
			expect(rollback).not.toContain("not ready within");
			expect(restartCommands(world)).toHaveLength(2);
			expect(world.drainCancels).toBe(1);
		});

		test("an old daemon still answering is not ready: waits, then rolls back config with one more restart", async () => {
			writeFileSync(join(home, "config.json.last-good"), GOOD_CONFIG, { mode: 0o600 });
			const { world, exitCode, receipt } = await applyIn({
				restartMakesFreshDaemon: false, // restart returns 0 but no new process ever takes the lock
				onRestart: (n) => {
					if (n === 1) writeFileSync(join(home, "config.json"), '{"v":"after-bad-edit"}');
				},
			});
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(stepResults(receipt)).toEqual(CONFIG_ROLLBACK_FAILED);
			expect(restartCommands(world)).toHaveLength(2);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe(GOOD_CONFIG);
			expect(world.drainCancels).toBe(1); // no fresh daemon ever came up: the old one must leave drain
			const rollback = receipt.steps.at(-1);
			expect(rollback?.detail).toContain("config restored");
			expect(rollback?.detail).toContain("code not reverted; to revert: git -C");
			// the wait is bounded by the 2 minute ready window, per attempt
			expect(world.clock - T0).toBeLessThan(5 * 60_000);
		});

		test("rollback that brings a daemon back is recorded ok but the apply still fails", async () => {
			const { exitCode, receipt } = await runApply(base, makeDeps(failingWorld(2)));
			expect(exitCode).toBe(1);
			expect(receipt.steps.at(-1)).toMatchObject({ name: "rollback", ok: true });
		});

		test("a drain that times out fails without restarting or touching config", async () => {
			const { world, exitCode, receipt } = await applyIn({
				drainResult: { ok: false, reason: "timeout", counts: { turns: 1, hostTools: 0, approvals: 0 } },
			});
			expect(exitCode).toBe(1);
			expect(receipt.steps.at(-1)).toMatchObject({ name: "drain", ok: false });
			expect(restartCommands(world)).toHaveLength(0);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"v":"before"}');
		});

		test("a failing systemctl restart rolls back too", async () => {
			const { world, exitCode, receipt } = await applyIn({ restartRc: 1 });
			expect(exitCode).toBe(1);
			expect(stepNames(receipt)).toEqual(["preflight", "backup", "drain", "restart", "rollback"]);
			expect(receipt.steps[3]?.detail).toContain("rc=1");
			expect(restartCommands(world)).toHaveLength(2);
		});

		test("a failing backup stops before drain", async () => {
			const { world, exitCode, receipt } = await applyIn({}, base, {
				backup: () => {
					throw new Error("db_missing: /x");
				},
			});
			expect(exitCode).toBe(1);
			expect(receipt.steps.at(-1)).toMatchObject({ name: "backup", ok: false });
			expect(restartCommands(world)).toHaveLength(0);
		});

		test("a snapshot the schema check refuses still lands in the receipt", async () => {
			const file = join(home, "backups", "jabbu-20261030-050000.db");
			const { exitCode, receipt } = await applyIn({}, base, {
				backup: () => {
					throw new BackupUnusableError(file, "this code cannot open the ledger snapshot: x");
				},
			});
			expect(exitCode).toBe(1);
			expect(receipt.backupFile).toBe(file);
			expect(receipt.steps.at(-1)).toMatchObject({ name: "backup", ok: false });
		});
	});

	describe("runApply config copies", () => {
		const applyCopies = () =>
			readdirSync(home)
				.filter((name) => /^config\.json\.bak-.*-apply$/.test(name))
				.sort();

		test("a config unchanged since the newest apply copy reuses that copy: one copy, both receipts name it", async () => {
			const first = await runApply(base, makeDeps(makeWorld()));
			const second = await runApply({ ...base, stamp: "20261030-150000" }, makeDeps(makeWorld()));
			expect(applyCopies()).toEqual(["config.json.bak-20261030-140000-apply"]);
			expect(first.receipt.configBackup).toBe(join(home, "config.json.bak-20261030-140000-apply"));
			expect(second.receipt.configBackup).toBe(first.receipt.configBackup);
		});

		test("a new copy keeps only the newest 10 apply copies; hand-made bak names are never touched", async () => {
			for (let day = 10; day < 20; day++) {
				writeFileSync(join(home, `config.json.bak-202610${day}-090000-apply`), `{"v":"${day}"}`, { mode: 0o600 });
			}
			const manual = ["config.json.bak-20261001-hub-parity", "config.json.bak-20261001-101854-report"];
			for (const name of manual) writeFileSync(join(home, name), "{}", { mode: 0o600 });
			const { receipt } = await runApply(base, makeDeps(makeWorld()));
			expect(receipt.configBackup).toBe(join(home, "config.json.bak-20261030-140000-apply"));
			const kept = applyCopies();
			expect(kept).toHaveLength(10);
			expect(kept[0]).toBe("config.json.bak-20261011-090000-apply");
			expect(kept.at(-1)).toBe("config.json.bak-20261030-140000-apply");
			for (const name of manual) expect(existsSync(join(home, name))).toBe(true);
		});
	});

	describe("runApply rollback and drain safety", () => {
		test("without a last-good config the failed apply leaves config.json alone and says so", async () => {
			const { receipt } = await applyIn({
				restartMakesFreshDaemon: false,
				onRestart: (n) => {
					if (n === 1) writeFileSync(join(home, "config.json"), '{"v":"bad"}');
				},
			});
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"v":"bad"}');
			expect(receipt.steps.at(-1)?.detail).toContain("복원할 정상 config 없음");
		});

		test("rollback does not restore a last-good config that no longer loads", async () => {
			writeFileSync(join(home, "config.json.last-good"), '{"v":"corrupt"}', { mode: 0o600 });
			const { exitCode, receipt } = await applyIn({ restartMakesFreshDaemon: false });
			expect(exitCode).toBe(1);
			expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"v":"before"}');
			expect(stepOf(receipt, "rollback")?.detail).toContain("last-good config invalid, not restored");
		});

		test("a failed apply never records the failing config as last-good", async () => {
			await applyIn({ restartMakesFreshDaemon: false });
			expect(existsSync(join(home, "config.json.last-good"))).toBe(false);
		});

		test("restart failing twice cancels the drain and records it", async () => {
			const { world, receipt } = await applyIn({ restartRc: 1 });
			expect(world.drainCancels).toBe(1);
			expect(receipt.steps.at(-1)?.detail).toContain("drain cancelled");
		});

		test("a drain that ends unreachable is cancelled, so the daemon is not left holding new turns", async () => {
			const { world, exitCode, receipt } = await applyIn(unreachable("ipc timeout"));
			expect(exitCode).toBe(1);
			expect(world.drainCancels).toBe(1);
			expect(receipt.steps.at(-1)).toMatchObject({ name: "drain", ok: false });
			expect(receipt.steps.at(-1)?.detail).toContain("drain cancelled");
		});

		test("a rollback that brings a fresh daemon back does not need a drain cancel", async () => {
			const world = failingWorld(2);
			await runApply(base, makeDeps(world));
			expect(world.drainCancels).toBe(0);
		});

		test("an inactive jabbu unit (or no user bus) SKIPs before any change", async () => {
			const { world, exitCode, receipt } = await applyIn({ activeRc: 3 });
			expect(exitCode).toBe(3);
			expect(receipt.steps[0]?.detail).toContain("is-active");
			expect(receipt.steps[0]?.detail).toContain("(daemon not active)");
			expect(world.backups).toBe(0);
		});

		test("a jabbu unit running another checkout SKIPs before any change (r34 F3)", async () => {
			const { world, exitCode, receipt } = await applyIn({
				execStart: `ExecStart={ path=/usr/bin/bun ; argv[]=/usr/bin/bun --no-env-file ${join(root, "other-checkout", "src", "main.ts")} daemon ; }\n`,
			});
			expect(exitCode).toBe(3);
			expect(receipt.steps[0]?.detail).toContain("does not run this checkout");
			expect(world.backups).toBe(0);
		});

		test("a show with no ExecStart is no evidence of another checkout: the apply proceeds (r34 F3 repair)", async () => {
			const { exitCode } = await applyIn({ execStart: "" });
			expect(exitCode).toBe(0);
		});

		test("an installed unit with only --no-env-file still counts as this checkout's daemon", async () => {
			const argv = `/usr/bin/bun --no-env-file ${join(repo, "src", "main.ts")} daemon`;
			const execStart = `ExecStart={ path=/usr/bin/bun ; argv[]=${argv} ; }`;
			const run = async (cmd: string[]): Promise<RunResult> => ({
				code: 0,
				stdout:
					cmd[2] === "list-units"
						? "jabbu.service loaded active running x\n"
						: `${execStart}\nEnvironment=PATH=/b\nId=jabbu.service`,
				stderr: "",
			});
			expect(await findDaemonUnits(run, "/b", repo, "/h/.jabbu")).toEqual([{ unit: "jabbu", homeDir: "/h/.jabbu" }]);
			const { exitCode } = await applyIn({ execStart: `${execStart}\n` });
			expect(exitCode).toBe(0);
		});

		test("every rendered service puts both bun flags right before main.ts", () => {
			const checkoutDir = join(import.meta.dir, "..");
			const services = renderUnits({ bun: "/opt/bun", repoDir: checkoutDir, home: "/home/a" }).filter((unit) =>
				unit.name.endsWith(".service"),
			);
			expect(services.length).toBe(4);
			for (const unit of services)
				expect(unit.text).toContain(
					`\nExecStart=/opt/bun --no-env-file --config=/dev/null ${checkoutDir}/src/main.ts `,
				);
		});

		test("with no systemd user session the SKIP says to restart the daemon by hand", async () => {
			const { world, exitCode, receipt } = await applyIn({ activeRc: 1, userSession: false });
			expect(exitCode).toBe(3);
			expect(receipt.steps[0]?.detail).toContain("no systemd user session: restart the daemon by hand");
			expect(world.backups).toBe(0);
		});

		test("an is-active that cannot spawn systemctl (ENOENT) SKIPs with the no-session reason instead of throwing", async () => {
			const world = makeWorld({ userSession: false });
			const inner = makeDeps(world);
			const run: ApplyDeps["run"] = async (cmd, opts) => {
				if (cmd[0] === "systemctl") throw Object.assign(new Error("spawn systemctl ENOENT"), { code: "ENOENT" });
				return inner.run(cmd, opts);
			};
			const { exitCode, receipt } = await runApply(base, { ...inner, run });
			expect(exitCode).toBe(3);
			expect(receipt.steps[0]?.detail).toContain("no systemd user session: restart the daemon by hand");
			expect(world.backups).toBe(0);
		});
	});

	describe("runApply peers (other installs on the checkout)", () => {
		const peer = (exitCode: 0 | 1 | 3, status: PeerApply["status"]): PeerApply => ({
			unit: "jabbu-tteok",
			status,
			exitCode,
			receiptPath: "/t/logs/apply-x.json",
		});

		test("this install's own unit is the one restarted", async () => {
			const { world } = await applyIn({}, base, { unit: "jabbu-tteok" });
			expect(restartCommands(world)).toEqual([["systemctl", "--user", "restart", "jabbu-tteok"]]);
		});

		test("peers run after a fresh restart and after already_applied, but never after a SKIP or failure", async () => {
			let calls = 0;
			const peers = async () => {
				calls += 1;
				return [peer(0, "ok")];
			};
			const ok = await applyIn({}, base, { peers });
			expect(ok.receipt.status).toBe("ok");
			expect(ok.receipt.steps.at(-1)).toMatchObject({ name: "peers", ok: true });
			expect(calls).toBe(1);

			const already = await applyIn({ activeEnterUnix: `@${DAEMON_SINCE}` }, merged, { peers });
			expect(already.receipt.status).toBe("already_applied");
			expect(calls).toBe(2);

			await applyIn({ branch: "other" }, base, { peers });
			await applyIn({ restartRc: 1 }, base, { peers });
			expect(calls).toBe(2);
		});

		test("a peer that fails or is skipped makes the whole apply fail with exit 1", async () => {
			for (const result of [peer(1, "failed"), peer(3, "skipped")]) {
				const { exitCode, receipt } = await applyIn({}, base, { peers: async () => [result] });
				expect(exitCode).toBe(1);
				expect(receipt.status).toBe("failed");
				expect(receipt.steps.at(-1)?.detail).toContain(`jabbu-tteok=${result.status}`);
			}
		});
	});

	describe("apply backup wiring (C-02)", () => {
		test("the CLI's real deps.backup() snapshots the db without a session bundle", () => {
			// No config.json: homeDeps would refuse the fixture's placeholder config, and the bundle needs only one source.
			rmSync(join(home, "config.json"));
			// A real ledger: the backup check refuses a db without the core tables.
			openBotStore(join(home, "jabbu.db"), { now: () => Date.now() }).close();
			mkdirSync(join(home, "sessions"));
			writeFileSync(join(home, "sessions", "s.jsonl"), "{}\n");

			const result = homeDeps(home, "jabbu", "/usr/bin").backup();

			expect(existsSync(result.file)).toBe(true);
			expect(result.bundle).toBeUndefined();
			expect(readdirSync(join(home, "backups")).filter((name) => name.startsWith("jabbu-bundle-"))).toEqual([]);
		});

		test("deps.backup() fails on a ledger this code cannot open, before anything restarts, and leaves no copy", () => {
			rmSync(join(home, "config.json"));
			const db = new Database(join(home, "jabbu.db"));
			db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
			db.close();

			expect(() => homeDeps(home, "jabbu", "/usr/bin").backup()).toThrow("this code cannot open the ledger snapshot");
			expect(readdirSync(join(home, "backups")).filter((name) => name.startsWith("jabbu-restore-migrate-"))).toEqual(
				[],
			);
		});
	});

	describe("apply on a home `jabbu-pocket init` never set up", () => {
		test("the CLI fails fast naming the cause and creates no home (no lock, no receipt)", async () => {
			const missing = join(root, "never-initialized");
			let code = 0;
			const stderr = await captureStderr(async () => {
				code = await applyCommand(["--stamp", "20261121-120000"], missing);
			});
			expect(code).toBe(1);
			expect(stderr).toContain(`apply: home not initialized: ${missing} has no config.json`);
			expect(existsSync(missing)).toBe(false);
		});
	});

	describe("findDaemonUnits", () => {
		test("keeps active units running this checkout's daemon, with JABBU_HOME or the default home", async () => {
			const repoDir = "/w/jabbu";
			const run = async (cmd: string[]): Promise<RunResult> => {
				if (cmd[2] === "list-units")
					return {
						code: 0,
						stdout:
							"jabbu.service loaded active running x\njabbu-tteok.service loaded active running y\njabbu-dashboard.service loaded active running z\njabbu-backup.timer loaded active waiting t\n",
						stderr: "",
					};
				expect(cmd).not.toContain("jabbu-backup.timer");
				return {
					code: 0,
					stdout: [
						"ExecStart={ path=/b/bun ; argv[]=/b/bun /w/jabbu/src/main.ts daemon ; ignore_errors=no }",
						"Environment=PATH=/b",
						"Id=jabbu.service",
						"",
						"ExecStart={ path=/b/bun ; argv[]=/b/bun /w/jabbu/src/main.ts daemon ; ignore_errors=no }",
						"Environment=JABBU_HOME=/h/.jabbu-tteok PATH=/b",
						"Id=jabbu-tteok.service",
						"",
						"ExecStart={ path=/b/bun ; argv[]=/b/bun /w/jabbu/src/main.ts dashboard ; ignore_errors=no }",
						"Environment=PATH=/b",
						"Id=jabbu-dashboard.service",
					].join("\n"),
					stderr: "",
				};
			};
			expect(await findDaemonUnits(run, "/b", repoDir, "/h/.jabbu")).toEqual([
				{ unit: "jabbu", homeDir: "/h/.jabbu" },
				{ unit: "jabbu-tteok", homeDir: "/h/.jabbu-tteok" },
			]);
		});
	});

	describe("findDaemonUnits: home with spaces (qa-z #5)", () => {
		const unitsRun =
			(environment: string) =>
			async (cmd: string[]): Promise<RunResult> =>
				cmd[2] === "list-units"
					? { code: 0, stdout: "jabbu-sp.service loaded active running x\n", stderr: "" }
					: {
							code: 0,
							stdout: [
								"ExecStart={ path=/b/bun ; argv[]=/b/bun /w/jabbu/src/main.ts daemon ; ignore_errors=no }",
								`Environment=${environment}`,
								"Id=jabbu-sp.service",
							].join("\n"),
							stderr: "",
						};

		test("a quoted JABBU_HOME keeps its spaces", async () => {
			const run = unitsRun('PATH=/b "JABBU_HOME=/h/my bot/.jabbu"');
			expect(await findDaemonUnits(run, "/b", "/w/jabbu", "/h/.jabbu")).toEqual([
				{ unit: "jabbu-sp", homeDir: "/h/my bot/.jabbu" },
			]);
		});

		test("an unreadable JABBU_HOME stops the apply instead of falling back to the default home", async () => {
			const run = unitsRun('PATH=/b "JABBU_HOME=/h/my bot');
			await expect(findDaemonUnits(run, "/b", "/w/jabbu", "/h/.jabbu")).rejects.toThrow(/JABBU_HOME/);
		});
	});

	describe("runApply dashboard step (dashboard-host-checks AC-8)", () => {
		/** One `systemctl show` block of a unit running `<repo>/src/main.ts <command>`. */
		const unitBlock = (id: string, command: string, homeDir: string | undefined, since: number): string =>
			[
				`ExecStart={ path=/b/bun ; argv[]=/b/bun ${repo}/src/main.ts ${command} ; ignore_errors=no }`,
				`Environment=PATH=/b${homeDir === undefined ? "" : ` JABBU_HOME=${homeDir}`}`,
				`ActiveEnterTimestamp=@${since}`,
				`Id=${id}.service`,
			].join("\n");
		/** A world with the daemon of this home, plus the given pages, all active. */
		function withUnits(pages: Array<{ id: string; home: string | undefined; since: number }>): Partial<World> {
			return {
				activeEnterUnix: `@${DAEMON_SINCE}`,
				listUnits: ["jabbu", ...pages.map((page) => page.id)]
					.map((id) => `${id}.service loaded active running x\n`)
					.join(""),
				unitsShow: [
					unitBlock("jabbu", "daemon", home, DAEMON_SINCE),
					...pages.map((page) => unitBlock(page.id, "dashboard", page.home, page.since)),
				].join("\n\n"),
			};
		}
		const pageRestarts = (world: World): string[] =>
			restartCommands(world)
				.map((cmd) => cmd[3] ?? "")
				.filter((unit) => unit !== "jabbu");
		const dashboardStep = (receipt: ApplyReceipt) => receipt.steps.find((s) => s.name === "dashboard");
		const older = DAEMON_SINCE - 3600;

		test("ok and already_applied both restart this home's page that started before the daemon", async () => {
			const page = [{ id: "jabbu-dashboard", home, since: older }];
			const ok = await applyIn(withUnits(page));
			expect(ok.receipt.status).toBe("ok");
			expect(ok.receipt.steps.at(-1)).toMatchObject({
				name: "dashboard",
				ok: true,
				detail: "restarted jabbu-dashboard",
			});
			expect(pageRestarts(ok.world)).toEqual(["jabbu-dashboard"]);

			const { world, exitCode, receipt } = await applyIn(withUnits(page), merged);
			expect(exitCode).toBe(0);
			expect(receipt.status).toBe("already_applied");
			expect(stepNames(receipt)).toEqual(["preflight", "dashboard"]);
			expect(dashboardStep(receipt)?.detail).toBe("restarted jabbu-dashboard");
			expect(pageRestarts(world)).toEqual(["jabbu-dashboard"]);
			expect(world.backups).toBe(0);
		});

		test("another home's page, an inactive page and a page newer than the daemon are left alone", async () => {
			const world = makeWorld(
				withUnits([
					{ id: "jabbu-dashboard", home: undefined, since: older },
					{ id: "jabbu-dashboard-tteok", home: join(root, "other-home"), since: older },
					{ id: "jabbu-dashboard-new", home, since: DAEMON_SINCE + 10 },
				]),
			);
			// An inactive page is not in `list-units --state=active`; its block alone does not make it a target.
			world.unitsShow += `\n\n${unitBlock("jabbu-dashboard-idle", "dashboard", home, older)}`;
			const { exitCode, receipt } = await runApply(merged, makeDeps(world));
			expect(exitCode).toBe(0);
			expect(dashboardStep(receipt)?.detail).toBe("skipped: dashboard newer (jabbu-dashboard-new)");
			expect(pageRestarts(world)).toEqual([]);
			const listed = world.commands.find((cmd) => cmd[2] === "show" && cmd.includes("Id"));
			expect(listed).not.toContain("jabbu-dashboard-idle.service");

			const alone = await applyIn(withUnits([]));
			expect(dashboardStep(alone.receipt)?.detail).toBe("skipped: no active dashboard unit of this home");
		});

		test("a failed restart or listing is only the step's detail: status and exit code stay", async () => {
			const ok = await applyIn({
				...withUnits([{ id: "jabbu-dashboard", home, since: older }]),
				dashboardRestartRc: 1,
			});
			expect(ok.exitCode).toBe(0);
			expect(ok.receipt.status).toBe("ok");
			expect(dashboardStep(ok.receipt)).toMatchObject({ ok: true });
			expect(dashboardStep(ok.receipt)?.detail).toStartWith("failed: systemctl restart jabbu-dashboard rc=1");
			expect(readReceipt(ok.receipt).status).toBe("ok");

			const deps = makeDeps(makeWorld({ activeEnterUnix: `@${DAEMON_SINCE}` }));
			const run = deps.run;
			deps.run = async (cmd, opts) =>
				cmd[2] === "list-units" ? { code: 1, stdout: "", stderr: "Failed to connect to bus" } : run(cmd, opts);
			const already = await runApply(merged, deps);
			expect(already.exitCode).toBe(0);
			expect(already.receipt.status).toBe("already_applied");
			expect(dashboardStep(already.receipt)).toMatchObject({ ok: true });
			expect(dashboardStep(already.receipt)?.detail).toStartWith("failed: systemctl list-units rc=1");
		});
	});

	describe("revertCommandFor", () => {
		test("restores the previous tree in a real repository whose history contains a merge commit", () => {
			const r = join(root, "revrepo");
			mkdirSync(r);
			const inRepo = (cmd: string) => sh(cmd, r);
			inRepo("git init -q -b main && echo a > a && git add a && git commit -qm base");
			const prev = inRepo("git rev-parse HEAD");
			inRepo(
				"git checkout -q -b side && echo b > b && git add b && git commit -qm side && git checkout -q main && echo c > c && git add c && git commit -qm main-c && git merge -q --no-ff side -m merge",
			);
			inRepo("echo local-edit >> a && echo scratch > untracked.txt");
			inRepo(revertCommandFor(r, prev));
			expect(inRepo("git ls-tree -r --name-only HEAD")).toBe("a");
			expect(inRepo("git show HEAD --stat --format=")).not.toContain("untracked.txt");
			// unrelated local work survives and is not swept into the revert commit
			expect(inRepo("cat a")).toBe("a\nlocal-edit");
			expect(inRepo("cat untracked.txt")).toBe("scratch");
			expect(inRepo("git show HEAD:a")).toBe("a");
			// a staged change would ride along in the revert commit: the command refuses and leaves HEAD alone
			inRepo("echo d > d && git add d && git commit -qm d");
			const head = inRepo("git rev-parse HEAD");
			inRepo("echo staged > staged.txt && git add staged.txt");
			expect(() => inRepo(revertCommandFor(r, prev))).toThrow();
			expect(inRepo("git rev-parse HEAD")).toBe(head);
		});

		test("a checkout path with a space, a quote or a shell character still restores the previous tree and runs nothing else", () => {
			expect(revertCommandFor("/home/u/jabbu-pocket", "abc123")).toStartWith(
				"git -C /home/u/jabbu-pocket diff --cached",
			);
			for (const name of ["my repo", "it's repo", "a$b", "semi;touch pwned"]) {
				const r = join(root, `rev ${name}`);
				mkdirSync(r);
				sh("git init -q -b main && echo a > a && git add a && git commit -qm base", r);
				const prev = sh("git rev-parse HEAD", r);
				sh("echo b > b && git add b && git commit -qm two", r);
				sh(revertCommandFor(r, prev), root);
				expect({ name, tree: sh("git ls-tree -r --name-only HEAD", r) }).toEqual({ name, tree: "a" });
				expect(existsSync(join(root, "pwned"))).toBe(false);
			}
		});
	});

	describe("runApply report", () => {
		const report: ApplyOptions = withReport(base);
		const plain: ApplyOptions = { ...report, reportPlain: true };
		const notifyText = (world: World) => (world.notifies[0] as { text: string }).text;

		test("a successful apply posts exactly one notify line and opens no model turn (I27/D19)", async () => {
			const { world, receipt } = await applyIn({}, report);
			expect(world.reportOps).toEqual(["notify"]);
			expect(world.notifies[0]).toMatchObject({ origin: "discord/ch/111111111111111111", stamp: receipt.stamp });
			expect(readReceipt(receipt).report).toMatchObject({ ok: true, detail: "notified attempts=1" });
		});

		test("a failed apply posts the notify line first, then opens the follow-up turn", async () => {
			const { world, receipt } = await applyIn(unreachable(), report);
			expect(world.reportOps).toEqual(["notify", "inject"]);
			expect(readReceipt(receipt).report).toMatchObject({
				ok: true,
				detail: "notified attempts=1; injected attempts=1",
			});
		});

		test("a failed apply with reportPlain only notifies", async () => {
			const { world } = await applyIn(unreachable(), plain);
			expect(world.reportOps).toEqual(["notify"]);
		});

		test("failure and SKIP inject a follow-up into the requested thread with the receipt path", async () => {
			const skip = await applyIn({ branch: "other" }, report);
			const fail = await applyIn(unreachable(), report);
			for (const [{ world, receipt }, status] of [
				[skip, "skipped"],
				[fail, "failed"],
			] as const) {
				expect(world.injects).toHaveLength(1);
				const request = world.injects[0] as { origin: string; thread: string; asOwner: boolean; text: string };
				expect(request).toMatchObject({
					origin: "discord/ch/111111111111111111",
					thread: "700000000000000001",
					asOwner: true,
				});
				expect(request.text).toContain("[자동 후속] apply 결과");
				expect(request.text).toContain(status);
				expect(request.text).toContain(receipt.receiptPath);
				expect(readReceipt(receipt).report).toMatchObject({ ok: true });
			}
		});

		test("an inject that fails is recorded in the receipt and does not change the exit code", async () => {
			const { exitCode, receipt } = await applyIn({ ...unreachable(), injectError: true }, report);
			expect(exitCode).toBe(1);
			expect(readReceipt(receipt).report).toMatchObject({ ok: false });
			expect(readReceipt(receipt).report?.detail).toContain("socket gone");
		});

		test("no --report-origin means no inject", async () => {
			const { world } = await applyIn();
			expect(world.injects).toHaveLength(0);
			expect(existsSync(join(home, "logs", "apply-20261030-140000.json"))).toBe(true);
		});

		test("AC-4: reportPlain posts one notify line (status, head, failed step) and never injects a model turn", async () => {
			const ok = await applyIn({}, plain);
			const fail = await applyIn(unreachable(), plain);
			const skip = await applyIn({ branch: "other" }, plain);
			for (const { world, receipt } of [ok, fail, skip]) {
				expect(world.injects).toHaveLength(0);
				expect(world.notifies).toHaveLength(1);
				expect(world.notifies[0]).toMatchObject({
					op: "notify",
					origin: "discord/ch/111111111111111111",
					thread: "700000000000000001",
				});
				expect(notifyText(world)).toEndWith(`영수증 ${receipt.receiptPath}`);
				expect(readReceipt(receipt).report).toMatchObject({ ok: true, detail: "notified attempts=1" });
			}
			// The fake gates have origin_silent open: the line says so instead of "이상 없음".
			expect(notifyText(ok.world)).toStartWith(
				`✅ 재시작 완료 · ${HEAD.slice(0, 7)} · gates 열림 1/2 (origin_silent(1 pending))`,
			);
			expect(notifyText(fail.world)).toStartWith(`⚠️ 재시작 failed · ${HEAD.slice(0, 7)} · drain:`);
			expect(notifyText(skip.world)).toContain("⚠️ 재시작 skipped · ");
			expect(notifyText(skip.world)).toContain('preflight: checkout is on branch "other", not main');
			expect(notifyText(ok.world)).not.toContain("[자동 후속]");
		});

		test("reportPlain names the installed units that differ from packaging/ on their own line before the receipt", async () => {
			const doctor = async () => ({ code: 0, lines: ["warn units: jabbu-x.service differs from packaging/ (…)"] });
			const { world, receipt } = await applyIn({}, plain, { gates: () => [], doctor });
			expect(notifyText(world)).toBe(
				`✅ 재시작 완료 · ${HEAD.slice(0, 7)} · gates 이상 없음\n⚠️ 설치 유닛이 저장소 판과 다름: jabbu-x.service (jabbu-pocket doctor의 warn units 줄대로 교체)\n영수증 ${receipt.receiptPath}`,
			);
			const clean = await applyIn({}, plain, { gates: () => [], doctor: async () => ({ code: 0, lines: [] }) });
			expect(notifyText(clean.world)).not.toContain("설치 유닛");
		});

		test("AC-4: reportPlain with every gate closed says 이상 없음; a secret in a step detail is redacted", async () => {
			const { world } = await applyIn({}, plain, { gates: () => [] });
			expect(notifyText(world)).toStartWith(`✅ 재시작 완료 · ${HEAD.slice(0, 7)} · gates 이상 없음`);
			const leaky = makeWorld();
			leaky.drainResult = { ok: false, reason: "unreachable", error: "token xoxb-TEST-0abcdef" };
			await runApply(plain, makeDeps(leaky));
			expect(notifyText(leaky)).not.toContain("xoxb-TEST");
		});
	});

	describe("detachedApplyCommand (apply --detach and !restart)", () => {
		test("AC-3: the unit name carries a random suffix after the stamp; the child runs apply with the given args", () => {
			const input = {
				bun: "/h/.bun/bin/bun",
				repoDir: "/r",
				pathEnv: "/h/.bun/bin:/usr/bin",
				stamp: "20261114-191500",
				childArgs: ["apply", "--stamp", "20261114-191500", "--report-plain"],
			};
			const a = detachedApplyCommand(input);
			const b = detachedApplyCommand({ ...input, homeEnv: "/h/.jabbu-x" });
			expect(a.unit).toMatch(/^jabbu-apply-20261114-191500-[0-9a-f]{4}$/);
			expect(b.unit).not.toBe(a.unit);
			expect(a.argv).toEqual([
				"systemd-run",
				"--user",
				"--collect",
				`--unit=${a.unit}`,
				"--working-directory=/r",
				"--setenv=PATH=/h/.bun/bin:/usr/bin",
				"/h/.bun/bin/bun",
				// The detached apply starts bun the way the service units do: no `~/.env` swept into the child's env.
				"--no-env-file",
				"--config=/dev/null",
				"/r/src/main.ts",
				"apply",
				"--stamp",
				"20261114-191500",
				"--report-plain",
			]);
			expect(b.argv).toContain("--setenv=JABBU_HOME=/h/.jabbu-x");
		});

		test("--report-plain without --report-origin is a usage error", async () => {
			expect(await applyCommand(["--report-plain"], home)).toBe(2);
		});
	});

	describe("runApply apply lock (one apply per home)", () => {
		const SECOND = "20261030-140100";
		const OTHER = "20261030-130000";
		const lockPath = () => join(home, "apply.lock");
		const okPeer: PeerApply = { unit: "jabbu-tteok", status: "ok", exitCode: 0, receiptPath: "/t/logs/apply-x.json" };
		/** The lock of apply OTHER, pid 777, taken at T0. */
		const LIVE_LOCK = `${JSON.stringify({ pid: 777, stamp: OTHER, startedAt: new Date(T0).toISOString() })}\n`;

		/**
		 * Starts a first apply whose drain is held on a promise, then a second one on the same home whose every poll
		 * sleep waits for the first to finish. Resolves once the second has reported that it is waiting.
		 */
		async function overlap(input: { first: World; second: World; peers: () => Promise<PeerApply[]> }) {
			const drainHeld = Promise.withResolvers<void>();
			const firstDeps = makeDeps(input.first, {
				peers: input.peers,
				drain: async () => {
					input.first.drains += 1;
					await drainHeld.promise;
					return input.first.drainResult;
				},
			});
			const first = runApply(base, firstDeps);
			const waiting = Promise.withResolvers<void>();
			const second = runApply(
				{ ...base, stamp: SECOND },
				makeDeps(input.second, {
					peers: input.peers,
					log: (line) => {
						if (line.includes("wait_apply waiting for apply 20261030-140000")) waiting.resolve();
					},
					sleep: async (ms) => {
						input.second.clock += ms;
						await first.catch(() => undefined);
					},
				}),
			);
			await waiting.promise;
			return { first, second, firstDeps, release: () => drainHeld.resolve() };
		}

		test("a second apply waits without drain or restart, then ends already_applied by the first (one restart, one peer run)", async () => {
			const firstWorld = makeWorld();
			const secondWorld = makeWorld();
			let peerCalls = 0;
			const peers = async () => {
				peerCalls += 1;
				return [okPeer];
			};
			const run = await overlap({ first: firstWorld, second: secondWorld, peers });
			// while waiting: nothing of the second apply has touched the daemon, and the first still holds the lock
			expect(secondWorld.drains).toBe(0);
			expect(restartCommands(secondWorld)).toHaveLength(0);
			expect(secondWorld.commands).toHaveLength(0);
			expect(parseApplyLock(readFileSync(lockPath(), "utf8"))).toMatchObject({
				pid: run.firstDeps.pid,
				stamp: base.stamp,
			});
			run.release();
			const [a, b] = await Promise.all([run.first, run.second]);
			expect(a.receipt.status).toBe("ok");
			expect(b.exitCode).toBe(0);
			expect(b.receipt.status).toBe("already_applied");
			expect(stepResults(b.receipt)).toEqual(["wait_apply", "preflight", "prior_apply"]);
			expect(b.receipt.steps[0]?.detail).toContain("waited for apply 20261030-140000");
			expect(b.receipt.steps[2]?.detail).toBe("applied by apply-20261030-140000");
			expect(restartCommands(firstWorld).length + restartCommands(secondWorld).length).toBe(1);
			expect(peerCalls).toBe(1);
			expect(secondWorld.drains).toBe(0);
			expect(secondWorld.backups).toBe(0);
			expect(existsSync(lockPath())).toBe(false);
		});

		test("a first apply that failed (drain, ready/rollback, a peer) makes the second run the full apply from backup", async () => {
			const failures: Array<{ name: string; first: Partial<World>; peerFails: boolean }> = [
				{
					name: "drain",
					first: { drainResult: { ok: false, reason: "timeout", counts: { turns: 1, hostTools: 0, approvals: 0 } } },
					peerFails: false,
				},
				{ name: "ready", first: { restartMakesFreshDaemon: false }, peerFails: false },
				{ name: "peers", first: {}, peerFails: true },
			];
			for (const failure of failures) {
				rmSync(join(home, "logs"), { recursive: true, force: true });
				const firstWorld = makeWorld(failure.first);
				const secondWorld = makeWorld();
				let peerCalls = 0;
				const peers = async () => {
					peerCalls += 1;
					return peerCalls === 1 && failure.peerFails
						? [{ ...okPeer, status: "failed" as const, exitCode: 1 as const }]
						: [okPeer];
				};
				const run = await overlap({ first: firstWorld, second: secondWorld, peers });
				run.release();
				const [a, b] = await Promise.all([run.first, run.second]);
				expect(a.receipt.status).toBe("failed");
				expect(b.receipt.status).toBe("ok");
				const prior = b.receipt.steps.find((s) => s.name === "prior_apply");
				expect(prior?.detail).toContain("status=failed");
				expect(b.receipt.steps.map((s) => s.name)).toContain("backup");
				expect(secondWorld.backups).toBe(1);
				expect(secondWorld.drains).toBe(1);
				expect(restartCommands(secondWorld)).toHaveLength(1);
				if (failure.peerFails) {
					// the first restarted and ran the peers once; the second does both again
					expect(restartCommands(firstWorld).length + restartCommands(secondWorld).length).toBe(2);
					expect(peerCalls).toBe(2);
				} else expect(peerCalls).toBe(1);
				expect(existsSync(lockPath())).toBe(false);
			}
		});

		test("a first apply that ended ok on another HEAD does not cover the second: full apply", async () => {
			const firstWorld = makeWorld();
			const secondWorld = makeWorld({ headSha: MOVED, mainSha: MOVED });
			let peerCalls = 0;
			const peers = async () => {
				peerCalls += 1;
				return [okPeer];
			};
			const run = await overlap({ first: firstWorld, second: secondWorld, peers });
			run.release();
			const [a, b] = await Promise.all([run.first, run.second]);
			expect(a.receipt.status).toBe("ok");
			expect(b.receipt.status).toBe("ok");
			expect(b.receipt.steps.find((s) => s.name === "prior_apply")?.detail).toContain("is not HEAD");
			expect(restartCommands(firstWorld).length + restartCommands(secondWorld).length).toBe(2);
			expect(peerCalls).toBe(2);
		});

		test("a lock of a dead pid or broken JSON is taken over without waiting and the apply runs", async () => {
			for (const [text, named] of [
				[`${JSON.stringify({ pid: 999, stamp: OTHER, startedAt: new Date(T0).toISOString() })}\n`, OTHER],
				['{"pid": 12', "(unreadable)"],
				["", "(unreadable)"],
			] as const) {
				writeFileSync(lockPath(), text, { mode: 0o600 });
				const { world, exitCode, receipt } = await applyIn({}, base, { isAlive: (pid) => pid !== 999 });
				expect(exitCode).toBe(0);
				expect(receipt.steps[0]).toMatchObject({
					name: "wait_apply",
					ok: true,
					detail: `stale lock ${named} taken over`,
				});
				expect(receipt.steps.map((s) => s.name)).not.toContain("prior_apply");
				expect(world.clock).toBe(T0); // never slept
				expect(restartCommands(world)).toHaveLength(1);
				expect(existsSync(lockPath())).toBe(false);
				expect(readdirSync(home).filter((name) => name.startsWith("apply.lock"))).toEqual([]);
			}
		});

		test("two reclaimers of the same stale lock: exactly one owns the lock, the other puts the new lock back", () => {
			const stale = `${JSON.stringify({ pid: 999, stamp: OTHER, startedAt: "x" })}\n`;
			writeFileSync(lockPath(), stale, { mode: 0o600 });
			const a = { pid: 101, stamp: base.stamp ?? "", startedAt: "a" };
			const b = { pid: 202, stamp: SECOND, startedAt: "b" };
			// both read the same stale lock; A renames it first and locks, then B's rename moves A's new lock
			expect(reclaimStaleApplyLock(lockPath(), stale, a.pid).outcome).toBe("taken");
			expect(createApplyLock(lockPath(), a)).toBe(true);
			expect(reclaimStaleApplyLock(lockPath(), stale, b.pid).outcome).toBe("changed");
			expect(createApplyLock(lockPath(), b)).toBe(false);
			expect(parseApplyLock(readFileSync(lockPath(), "utf8"))).toEqual(a);
			expect(readdirSync(home).filter((name) => name.startsWith("apply.lock"))).toEqual(["apply.lock"]);
			// B never removes A's lock; A removes its own
			expect(releaseApplyLock(lockPath(), b)).toBe(false);
			expect(parseApplyLock(readFileSync(lockPath(), "utf8"))).toEqual(a);
			expect(releaseApplyLock(lockPath(), a)).toBe(true);
			// the lock vanished before B's rename: nothing to reclaim, B tries again
			expect(reclaimStaleApplyLock(lockPath(), stale, b.pid).outcome).toBe("changed");
		});

		test("the lock is a complete 0600 JSON from the moment it exists", async () => {
			const seen: unknown[] = [];
			const deps = makeDeps(makeWorld(), {
				log: (line) => {
					if (line.startsWith("apply lock taken")) {
						seen.push(parseApplyLock(readFileSync(lockPath(), "utf8")));
						seen.push(statSync(lockPath()).mode & 0o777);
					}
				},
			});
			await runApply(base, deps);
			expect(seen).toEqual([
				{ pid: deps.pid, stamp: base.stamp, startedAt: new Date(T0).toISOString(), bootId: currentBootId() },
				0o600,
			]);
			const direct = { pid: 7, stamp: OTHER, startedAt: "s" };
			expect(createApplyLock(lockPath(), direct)).toBe(true);
			expect(parseApplyLock(readFileSync(lockPath(), "utf8"))).toEqual(direct);
		});

		test("a lock whose pid was reused after it was written is taken over, not waited for (F3)", async () => {
			writeFileSync(lockPath(), LIVE_LOCK, { mode: 0o600 });
			// The process at pid 777 now started an hour after the lock was written: it is not the holder.
			const { world, exitCode, receipt } = await applyIn({}, base, {
				isAlive: () => true,
				processStartedAt: () => T0 + 3_600_000,
			});
			expect(exitCode).toBe(0);
			expect(receipt.steps[0]).toMatchObject({ name: "wait_apply", ok: true });
			expect(receipt.steps[0]?.detail).toBe(`stale lock ${OTHER} taken over`);
			expect(world.clock).toBe(T0); // never slept
			expect(restartCommands(world)).toHaveLength(1);
			expect(existsSync(lockPath())).toBe(false);
		});

		test("a live lock past the limit fails with no drain and leaves the other lock as it was", async () => {
			writeFileSync(lockPath(), LIVE_LOCK, { mode: 0o600 });
			// The holder really started when the lock was written: the pid is its own, so it is waited for.
			const { world, exitCode, receipt } = await applyIn({}, base, { processStartedAt: () => T0 });
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(receipt.steps).toHaveLength(1);
			expect(receipt.steps[0]).toMatchObject({ name: "wait_apply", ok: false });
			expect(receipt.steps[0]?.detail).toBe(`apply ${OTHER} still running after 7 min`);
			expect(world.drains).toBe(0);
			expect(world.commands).toHaveLength(0);
			expect(world.clock - T0).toBeGreaterThanOrEqual(7 * 60_000);
			expect(readFileSync(lockPath(), "utf8")).toBe(LIVE_LOCK);
		});

		// 11-25: bot-a's apply waited for bot-b's home inside its peer step while bot-b's own apply, holding that home,
		// waited for bot-a's home in its peer step; both sat until the limit.
		test("a peer apply does not wait for a live holder of its home: it leaves the home to it, skipped with exit 0", async () => {
			writeFileSync(lockPath(), LIVE_LOCK, { mode: 0o600 });
			const { world, exitCode, receipt } = await applyIn(
				{},
				{ ...base, peerOf: "20261125-101634" },
				{ processStartedAt: () => T0 },
			);
			expect(exitCode).toBe(0);
			expect(receipt.status).toBe("skipped");
			expect(receipt.steps).toHaveLength(1);
			expect(receipt.steps[0]).toMatchObject({ name: "wait_apply", ok: true });
			expect(receipt.steps[0]?.detail).toContain(`held by apply ${OTHER} pid=777`);
			expect(world.drains).toBe(0);
			expect(world.commands).toHaveLength(0);
			expect(world.clock).toBe(T0);
			expect(readFileSync(lockPath(), "utf8")).toBe(LIVE_LOCK);
		});

		test("a lock from before a reboot is taken over even when its pid is alive again", async () => {
			const stale = { pid: 777, stamp: OTHER, startedAt: new Date(T0).toISOString(), bootId: "boot-before-reboot" };
			writeFileSync(lockPath(), `${JSON.stringify(stale)}\n`, { mode: 0o600 });
			const { world, receipt } = await applyIn({}, base, { isAlive: () => true });
			expect(receipt.steps[0]).toMatchObject({ name: "wait_apply", ok: true });
			expect(receipt.steps[0]?.detail).toBe(`stale lock ${OTHER} taken over`);
			expect(world.drains).toBe(1);
			expect(world.clock).toBe(T0);
		});

		test("a lock this very apply holds (same pid and stamp) fails at once instead of waiting on itself", async () => {
			const world = makeWorld();
			const deps = makeDeps(world);
			const text = `${JSON.stringify({ pid: deps.pid, stamp: base.stamp, startedAt: "s" })}\n`;
			writeFileSync(lockPath(), text, { mode: 0o600 });
			const { receipt } = await runApply(base, deps);
			expect(receipt.steps[0]?.detail).toContain("held by this apply");
			expect(world.clock).toBe(T0);
			expect(readFileSync(lockPath(), "utf8")).toBe(text);
		});

		test("a live apply lock with malformed or missing startedAt is protected and waited on", async () => {
			for (const extra of [{ startedAt: 123 }, { startedAt: null }, {}]) {
				const raw = `${JSON.stringify({ pid: 777, stamp: OTHER, ...extra })}\n`;
				expect(parseApplyLock(raw)).toEqual({ pid: 777, stamp: OTHER, startedAt: "" });
				writeFileSync(lockPath(), raw, { mode: 0o600 });
				const { world, exitCode, receipt } = await applyIn({}, base, { processStartedAt: () => T0 });
				expect(exitCode).toBe(1);
				expect(receipt.steps[0]).toMatchObject({
					name: "wait_apply",
					ok: false,
					detail: `apply ${OTHER} still running after 7 min`,
				});
				expect(world.drains).toBe(0);
				expect(readFileSync(lockPath(), "utf8")).toBe(raw);
			}
		});

		test("ok, failed, SKIP and a thrown apply all remove their own lock, only after the receipt carries the report", async () => {
			const cases: Array<[ApplyReceipt["status"], Partial<World>]> = [
				["ok", {}],
				["failed", { drainResult: { ok: false, reason: "timeout", counts: { turns: 0, hostTools: 0, approvals: 0 } } }],
				["skipped", { branch: "other" }],
			];
			for (const [status, over] of cases) {
				const atRelease: Array<ApplyReceipt["report"] | boolean> = [];
				const receiptFile = join(home, "logs", `apply-${base.stamp}.json`);
				const { receipt } = await applyIn(over, withReport(base), {
					log: (line) => {
						if (line.startsWith("apply lock released")) {
							atRelease.push(existsSync(lockPath()));
							atRelease.push((JSON.parse(readFileSync(receiptFile, "utf8")) as ApplyReceipt).report);
						}
					},
				});
				expect(receipt.status).toBe(status);
				expect(atRelease[0]).toBe(false);
				expect(atRelease[1]).toMatchObject({
					ok: true,
					detail: status === "ok" ? "notified attempts=1" : "notified attempts=1; injected attempts=1",
				});
				expect(existsSync(lockPath())).toBe(false);
			}
			const thrown = applyIn({}, base, {
				log: (line) => {
					if (line.startsWith("apply step=drain")) throw new Error("log sink broke");
				},
			});
			await expect(thrown).rejects.toThrow("log sink broke");
			expect(existsSync(lockPath())).toBe(false);
		});
	});

	describe("runApply report inject retry", () => {
		/** A reported apply whose drain fails, so the report injects a follow-up. */
		const failedApply = (over: Partial<World>) => applyIn({ ...unreachable("x"), ...over }, withReport(base));

		test("two refused connections then a delivery: inject ok on attempt 3, 5 s apart", async () => {
			const { world, exitCode, receipt } = await failedApply({ injectConnectFailures: 2 });
			expect(exitCode).toBe(1);
			expect(world.injects).toHaveLength(3);
			expect(world.clock - T0).toBe(10_000);
			expect(readReceipt(receipt).report).toMatchObject({
				ok: true,
				detail: "notified attempts=1; injected attempts=3",
			});
		});

		test("an answered ok:false refusal is asked once", async () => {
			const { world, exitCode, receipt } = await failedApply({
				injectResponse: { ok: false, error: "origin_unknown" },
			});
			expect(exitCode).toBe(1);
			expect(world.injects).toHaveLength(1);
			expect(readReceipt(receipt).report).toMatchObject({ ok: false });
			expect(readReceipt(receipt).report?.detail).toContain("inject refused attempts=1");
		});

		test("six refused connections give up: report ok=false, notify still sent, exit code unchanged", async () => {
			const { world, exitCode, receipt } = await failedApply({ injectConnectFailures: 99 });
			expect(world.injects).toHaveLength(6);
			expect(world.notifies).toHaveLength(1);
			expect(readReceipt(receipt).report).toMatchObject({ ok: false });
			expect(readReceipt(receipt).report?.detail).toBe(
				"notified attempts=1; inject failed attempts=6: Failed to connect",
			);
			expect(exitCode).toBe(1); // the same exit as an apply without a report
		});
	});

	// T-20261112-36 AC-2: the apply report also goes to a Discord DM or channel, with a Discord message id as its thread.
	describe("apply report origin on Discord", () => {
		const DM = "123456789012345678"; // gitleaks:allow (fake snowflake)
		const CH = "111111111111111111"; // gitleaks:allow (fake snowflake)
		const MESSAGE = "700000000000000001"; // gitleaks:allow (fake snowflake)

		test("isReportOrigin takes Discord DM/channel origins, never a thread origin or a removed Slack one", () => {
			expect(isReportOrigin(`discord/dm/${DM}`)).toBe(true);
			expect(isReportOrigin(`discord/ch/${CH}`)).toBe(true);
			expect(isReportOrigin(`discord/ch/${CH}/t/222222222222222222`)).toBe(false);
			expect(isReportOrigin("slack/ch/C0123456789")).toBe(false);
			expect(isReportOrigin("slack/dm/D0123456789")).toBe(false);
			expect(isReportOrigin("telegram/dm/1")).toBe(false);
		});

		test("the report thread is a Discord message id (a snowflake), not a ts", () => {
			expect(reportThreadPattern().test(MESSAGE)).toBe(true);
			expect(reportThreadPattern().test("1793318305.840629")).toBe(false);
		});

		test("the CLI refuses a Slack-form thread or origin with a usage error naming the Discord forms", async () => {
			const text = await captureStderr(async () => {
				const home = mkdtempSync(join(tmpdir(), "jabbu-apply-cli-"));
				const codes = [
					await applyCommand(["--report-origin", `discord/dm/${DM}`, "--report-thread", "1793318305.840629"], home),
					await applyCommand(["--report-origin", "slack/ch/C0123456789", "--report-thread", MESSAGE], home),
					await applyCommand(["--report-origin", `discord/ch/${CH}/t/${MESSAGE}`], home),
				];
				rmSync(home, { recursive: true, force: true });
				expect(codes).toEqual([2, 2, 2]);
			});
			expect(text).toContain("--report-origin must be discord/ch/<channel id> or discord/dm/<dm id>");
			expect(text).toContain("--report-thread needs --report-origin and a Discord message id");
		});

		test("APPLY_USAGE and docs/operations.md show the Discord report form", () => {
			expect(APPLY_USAGE).toContain("--report-origin <discord/ch/<id>|discord/dm/<id>> --report-thread <message id>");
			const guide = readFileSync(join(import.meta.dir, "..", "docs", "operations.md"), "utf8");
			expect(guide).toContain("--report-origin discord/dm/<DM ID> --report-thread <메시지 ID>");
		});

		test("the report notify and inject carry the Discord origin and thread as given", async () => {
			const options = { ...base, reportOrigin: `discord/dm/${DM}`, reportThread: MESSAGE };
			const { world } = await applyIn(unreachable("x"), options);
			expect(world.notifies[0]).toMatchObject({ origin: `discord/dm/${DM}`, thread: MESSAGE });
			expect(world.injects).toHaveLength(1);
			expect(world.injects[0]).toMatchObject({ origin: `discord/dm/${DM}`, thread: MESSAGE, asOwner: true });
		});
	});

	describe("runApply drain cut (--cut-after)", () => {
		const BUSY = { ok: true as const, draining: true, turns: 1, hostTools: 0, approvals: 1 };

		/** The real drain wait against a daemon that never goes idle, on the world's clock. */
		function busyDrain(world: World): Partial<ApplyDeps> {
			return {
				drain: (timeoutMin, cutAfterMin) => {
					world.drains += 1;
					return waitForDrain({
						call: async (op) => {
							if (op === "drain_cancel") {
								world.drainCancels += 1;
								return { ...BUSY, draining: false };
							}
							return BUSY;
						},
						timeoutMin,
						...(cutAfterMin === undefined ? {} : { cutAfterMin }),
						now: () => world.clock,
						sleep: async (ms) => {
							world.clock += ms;
						},
					});
				},
			};
		}

		/** One apply with `--cut-after <cutAfterMin>` on a fresh world (made with `over`) whose daemon never goes idle. */
		async function applyCut(over: Partial<World> = {}, cutAfterMin = 1): Promise<Applied> {
			const world = makeWorld(over);
			return { world, ...(await runApply({ ...base, cutAfterMin }, makeDeps(world, busyDrain(world)))) };
		}

		/** No cut after all: the drain step failed naming `reason`, the drain was cancelled and nothing restarted. */
		function expectCutCancelled(outcome: Applied, reason: string): void {
			expect(outcome.exitCode).toBe(1);
			const drain = outcome.receipt.steps.at(-1);
			expect(drain).toMatchObject({ name: "drain", ok: false });
			expect(drain?.detail).toContain(reason);
			expect(drain?.detail).toContain("drain cancelled");
			expect(outcome.world.drainCancels).toBe(1);
			expect(restartCommands(outcome.world)).toHaveLength(0);
		}

		test("--cut-after 1 with a turn left: drain ok with cut=true, one drain_cut, the restart goes ahead, the record is removed", async () => {
			let recordAtRestart = false;
			const { world, exitCode, receipt } = await applyCut({
				onRestart: () => {
					recordAtRestart = existsSync(join(home, RESTART_CUT_FILE));
				},
			});
			expect(exitCode).toBe(0);
			const drain = readReceipt(receipt).steps.find((s) => s.name === "drain");
			expect(drain).toMatchObject({ ok: true, detail: "cut=true turns=1 hostTools=0 approvals=1" });
			expect(world.drainCuts).toEqual([{ op: "drain_cut", applyStamp: base.stamp }]);
			expect(world.drainCancels).toBe(0);
			expect(restartCommands(world)).toHaveLength(1);
			expect(recordAtRestart).toBe(true);
			expect(existsSync(join(home, RESTART_CUT_FILE))).toBe(false);
			// The cut comes at its limit, not at the drain timeout.
			expect(drain?.ms).toBe(60_000);
		});

		test("the default drain cut is 15 minutes and an explicit --cut-after still wins", async () => {
			expect(DEFAULT_DRAIN_CUT_MIN).toBe(15);
			expect(APPLY_USAGE).toContain("--cut-after <min> (default 15)");
			const world = makeWorld();
			const { exitCode, receipt } = await runApply(
				{ ...base, cutAfterMin: DEFAULT_DRAIN_CUT_MIN },
				makeDeps(world, busyDrain(world)),
			);
			expect(exitCode).toBe(0);
			expect(readReceipt(receipt).steps.find((s) => s.name === "drain")).toMatchObject({ ok: true, ms: 15 * 60_000 });
		});

		test("--cut-after 0 keeps the old behaviour: the timeout cancels the drain and nothing restarts", async () => {
			const { world, exitCode, receipt } = await applyCut({}, 0);
			expect(exitCode).toBe(1);
			expect(receipt.steps.at(-1)).toMatchObject({
				name: "drain",
				ok: false,
				detail: "timeout after 5 min (drain cancelled)",
			});
			expect(world.drainCuts).toEqual([]);
			expect(world.drainCancels).toBe(1);
			expect(restartCommands(world)).toHaveLength(0);
		});

		test("a drain_cut the daemon does not confirm ends like a timeout: drain cancelled, no restart", async () => {
			expectCutCancelled(await applyCut({ drainCutResponse: { ok: false, error: "EISDIR" } }), "drain_cut refused");
		});

		test("a drain_cut whose reply is lost still restarts when drain_cut_status confirms the cut (r45 F1)", async () => {
			let recordAtRestart = false;
			const { world, exitCode, receipt } = await applyCut({
				drainCutError: new IpcNoResponse("ipc timeout after 30000ms"),
				onRestart: () => {
					recordAtRestart = existsSync(join(home, RESTART_CUT_FILE));
				},
			});
			expect(exitCode).toBe(0);
			const drain = readReceipt(receipt).steps.find((s) => s.name === "drain");
			expect(drain).toMatchObject({
				ok: true,
				detail: "cut=true turns=1 hostTools=0 approvals=1 (drain_cut reply lost; cut confirmed)",
			});
			expect(world.drainCutStatuses).toEqual([{ op: "drain_cut_status", applyStamp: base.stamp }]);
			expect(world.drainCancels).toBe(0);
			expect(restartCommands(world)).toHaveLength(1);
			expect(recordAtRestart).toBe(true);
			expect(existsSync(join(home, RESTART_CUT_FILE))).toBe(false);
		});

		test("a lost drain_cut reply with no cut for this stamp still ends like a timeout (r45 F1)", async () => {
			const lost = new IpcNoResponse("ipc timeout after 30000ms");
			const outcome = await applyCut({ drainCutError: lost, drainCutStatusResponse: { ok: true, cut: null } });
			expectCutCancelled(outcome, "drain_cut failed");
			expect(outcome.world.drainCutStatuses).toHaveLength(1);
			// The cut was written but never confirmed, so the file stays for recovery's 3-hour expiry.
			expect(existsSync(join(home, RESTART_CUT_FILE))).toBe(true);
		});

		test("a lost drain_cut reply with a failing status query still ends like a timeout (r45 F1)", async () => {
			const lost = new IpcNoResponse("ipc timeout after 30000ms");
			const outcome = await applyCut({ drainCutError: lost, drainCutStatusError: new Error("socket gone") });
			expectCutCancelled(outcome, "drain_cut failed");
			expect(outcome.world.drainCutStatuses).toHaveLength(1);
		});

		test("a rollback restart still sees the record; the failed apply removes it at its end (AC-8)", async () => {
			const world = makeWorld({ restartMakesFreshDaemon: false });
			const seen: boolean[] = [];
			world.onRestart = (n) => {
				seen.push(existsSync(join(home, RESTART_CUT_FILE)));
				if (n === 2) world.restartMakesFreshDaemon = true;
			};
			const { exitCode, receipt } = await runApply({ ...base, cutAfterMin: 1 }, makeDeps(world, busyDrain(world)));
			expect(exitCode).toBe(1);
			expect(stepResults(receipt)).toEqual([...UP_TO_DRAIN, "restart", "ready!", "rollback"]);
			expect(seen).toEqual([true, true]);
			expect(existsSync(join(home, RESTART_CUT_FILE))).toBe(false);
		});

		test("an apply that did not cut leaves a record it did not write alone", async () => {
			writeFileSync(join(home, RESTART_CUT_FILE), "{}");
			expect((await applyIn()).exitCode).toBe(0);
			expect(existsSync(join(home, RESTART_CUT_FILE))).toBe(true);
		});

		test("the CLI rejects a --cut-after that is not a number of minutes", async () => {
			expect(await applyCommand(["--cut-after", "five"], home)).toBe(2);
			expect(APPLY_USAGE).toContain("--cut-after <min>");
		});
	});

	// T-20261113-08: head.last-good (AC-1), the code rollback after a failed config rollback (AC-2..AC-4), autoland.hold (AC-5).
	describe("runApply head.last-good (AC-1)", () => {
		const healthy = (): Partial<ApplyDeps> => ({
			gates: () => [{ name: "origin_silent", state: "open", detail: "1 pending" }],
			doctor: async () => ({ code: 0, lines: ["ok home: x"] }),
		});
		const headFile = () => join(home, "head.last-good");

		test("a verified apply records receipt.head atomically as 0600 and removes autoland.hold", async () => {
			writeFileSync(join(home, "autoland.hold"), '{"reason":"x","at":"y"}', { mode: 0o600 });
			const { exitCode, receipt } = await runApply(base, makeDeps(makeWorld(), healthy()));
			expect(exitCode).toBe(0);
			expect(readFileSync(headFile(), "utf8").trim()).toBe(HEAD);
			expect(statSync(headFile()).mode & 0o777).toBe(0o600);
			expect(readdirSync(home).filter((name) => name.startsWith("head.last-good.tmp"))).toEqual([]);
			expect(existsSync(join(home, "autoland.hold"))).toBe(false);
			expect(receipt.steps.find((s) => s.name === "last_good")?.detail).toContain("head.last-good");
		});

		test("the head recorded is the commit the restart loaded, not the preflight HEAD", async () => {
			await applyMovingHead(healthy());
			expect(readFileSync(headFile(), "utf8").trim()).toBe(MOVED);
		});

		test("an installed unit that differs from packaging/ is reported, yet head.last-good is still recorded", async () => {
			const doctor = async () => ({
				code: 0,
				lines: ["ok home: x", "warn units: jabbu-x.service differs from packaging/ (compare: …)", "warn timers: y"],
			});
			const { exitCode, receipt } = await runApply(base, makeDeps(makeWorld(), { ...healthy(), doctor }));
			expect(exitCode).toBe(0);
			expect(receipt.doctor).toEqual({ code: 0, failed: [], units: ["jabbu-x.service"] });
			expect(receipt.steps.find((s) => s.name === "verify")?.detail).toBe(
				"gates open=1/1 doctor rc=0 failed=0 units_differ=jabbu-x.service",
			);
			expect(readFileSync(headFile(), "utf8").trim()).toBe(HEAD);
		});

		test.each<[string, Partial<ApplyDeps>]>([
			["doctor rc=1", { doctor: async () => ({ code: 1, lines: ["fail omp: missing"] }) }],
			["omp_runtime open", { gates: () => [{ name: "omp_runtime", state: "open", detail: "bun=missing" }] }],
			["turns_failing open", { gates: () => [{ name: "turns_failing", state: "open", detail: "recent=5" }] }],
		])("%s: the apply is ok but head.last-good is not written", async (_name, over) => {
			writeFileSync(headFile(), `${PREV}\n`, { mode: 0o600 });
			const { exitCode, receipt } = await runApply(base, makeDeps(makeWorld(), { ...healthy(), ...over }));
			expect(exitCode).toBe(0);
			expect(readFileSync(headFile(), "utf8").trim()).toBe(PREV);
			expect(receipt.steps.find((s) => s.name === "last_good")?.detail).toContain("head.last-good not recorded");
		});

		test("a failed apply never writes it; the receipt carries lastGoodHead and builds the revert from it", async () => {
			const good = "d".repeat(40);
			writeFileSync(headFile(), `${good}\n`, { mode: 0o600 });
			const { receipt } = await applyIn({ restartRc: 1 }, base, healthy());
			expect(readFileSync(headFile(), "utf8").trim()).toBe(good);
			expect(receipt.lastGoodHead).toBe(good);
			expect(receipt.previousHead).toBe(good);
			expect(receipt.revertCommand).toContain(`read-tree -m -u HEAD ${good}`);
		});
	});

	describe("runApply code rollback in a real git repository (AC-2..AC-5)", () => {
		const BUN_INSTALL = ["timeout", "300", "/h/.local/bin/bun", "install", "--frozen-lockfile"];

		interface Repo {
			good: string;
			bad: string;
			origin: string;
		}

		/**
		 * main: good (recorded as head.last-good) → bad; origin is a local bare repository holding both. Built with real
		 * git once per test process for each `opts` and copied into the test's `root` (`fixtureTemplate`).
		 */
		function initRepo(opts: { lockChanges?: boolean; schemaVersions?: { good: number; bad: number } } = {}): Repo {
			const template = fixtureTemplate(`apply-rollback ${JSON.stringify(opts)}`, (dir) => {
				const at = join(dir, "repo");
				sh(`git init -q --bare -b main ${join(dir, "origin.git")}`, dir);
				mkdirSync(join(at, "src"), { recursive: true });
				sh("git init -q -b main && git config commit.gpgsign false", at);
				writeFileSync(join(at, "package.json"), '{"name":"x"}\n');
				writeFileSync(join(at, "bun.lock"), "lock-1\n");
				writeFileSync(join(at, "src", "main.ts"), "good\n");
				const schema = opts.schemaVersions;
				const schemaPath = join(at, "src", "store", "schema-version.ts");
				const schemaFile = schema === undefined ? "" : " src/store/schema-version.ts";
				if (schema !== undefined) {
					mkdirSync(join(at, "src", "store"), { recursive: true });
					writeFileSync(schemaPath, `export const SCHEMA_VERSION = ${schema.good};\n`);
				}
				sh(`git add package.json bun.lock src/main.ts${schemaFile} && git commit -qm good`, at);
				writeFileSync(join(at, "src", "main.ts"), "bad\n");
				if (opts.lockChanges === true) writeFileSync(join(at, "bun.lock"), "lock-2\n");
				if (schema !== undefined) writeFileSync(schemaPath, `export const SCHEMA_VERSION = ${schema.bad};\n`);
				sh(`git add src/main.ts bun.lock${schemaFile} && git commit -qm bad`, at);
				sh(`git remote add origin ${join(dir, "origin.git")} && git push -q origin main`, at);
				const [good, bad] = sh("git rev-parse HEAD^ HEAD", at).split("\n");
				writeFileSync(join(dir, "commits.json"), JSON.stringify({ good, bad }));
			});
			const origin = join(root, "origin.git");
			copyRepo(join(template, "origin.git"), origin);
			copyRepo(join(template, "repo"), repo, [[join(template, "origin.git"), origin]]);
			const { good, bad } = JSON.parse(readFileSync(join(template, "commits.json"), "utf8")) as Omit<Repo, "origin">;
			writeFileSync(join(repo, "scratch.txt"), "untracked\n");
			writeFileSync(join(home, "head.last-good"), `${good}\n`, { mode: 0o600 });
			// The running (bad) code's deps are installed; a rollback to a tree with another lockfile has to install.
			markDepsInstalled();
			return { good, bad, origin };
		}

		/** Real git in `repo`; systemctl from the fake world; `bun install` recorded and answered with `installRc`. */
		function repoDeps(world: World, over: Partial<ApplyDeps> & { installRc?: number } = {}) {
			const fake = makeDeps(world, over);
			const installs: Array<{ cmd: string[]; cwd: string | undefined }> = [];
			const pushes: string[][] = [];
			const run: ApplyDeps["run"] = async (cmd, opts) => {
				if (cmd[0] === "git") {
					world.commands.push(cmd);
					if (cmd[3] === "push") pushes.push(cmd);
					return spawnRunner(cmd, { env: GIT_ENV });
				}
				if (cmd[0] === "timeout") {
					world.commands.push(cmd);
					installs.push({ cmd, cwd: opts?.cwd });
					return over.installRc === undefined || over.installRc === 0
						? { code: 0, stdout: "", stderr: "" }
						: { code: over.installRc, stdout: "", stderr: Array.from({ length: 30 }, (_, i) => `err ${i}`).join("\n") };
				}
				if (cmd[0] === "systemctl" && cmd[2] === "stop") {
					world.commands.push(cmd);
					return { code: 0, stdout: "", stderr: "" };
				}
				return fake.run(cmd, opts);
			};
			return { deps: { ...fake, run }, installs, pushes };
		}

		const codeStep = (receipt: ApplyReceipt) => receipt.steps.find((s) => s.name === "code_rollback");

		test("AC-2: a failed config rollback makes a revert commit with the last-good tree on main, pushes it and restarts", async () => {
			const r = initRepo();
			const world = failingWorld();
			let peerCalls = 0;
			const { deps, installs, pushes } = repoDeps(world, {
				peers: async () => {
					peerCalls += 1;
					return [{ unit: "jabbu-tteok", status: "ok", exitCode: 0, receiptPath: "/t/r.json" }];
				},
			});
			const { exitCode, receipt } = await runApply(withReport(base), deps);
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(stepResults(receipt)).toEqual([...CONFIG_ROLLBACK_FAILED, "code_rollback", "peers"]);
			const head = sh("git rev-parse HEAD");
			expect(head).not.toBe(r.bad);
			expect(sh("git rev-parse HEAD^")).toBe(r.bad);
			expect(sh("git rev-parse HEAD^{tree}")).toBe(sh(`git rev-parse ${r.good}^{tree}`));
			expect(sh("git branch --show-current")).toBe("main");
			expect(readFileSync(join(repo, "scratch.txt"), "utf8")).toBe("untracked\n");
			expect(readFileSync(join(repo, "src", "main.ts"), "utf8")).toBe("good\n");
			const message = sh("git log -1 --format=%B");
			expect(message.split("\n")[0]).toBe(`revert(apply): ${base.stamp} 기동 실패로 ${r.good.slice(0, 7)} 트리로 복원`);
			expect(message).toContain(`${r.good}..${r.bad}`);
			expect(message).toContain(receipt.receiptPath);
			expect(pushes).toEqual([["git", "-C", repo, "push", "origin", "main"]]);
			expect(sh(`git --git-dir=${r.origin} rev-parse main`)).toBe(head);
			expect(installs).toHaveLength(0);
			expect(restartCommands(world)).toHaveLength(3);
			expect(peerCalls).toBe(1);
			expect(codeStep(receipt)?.detail).toContain(head);
			expect(existsSync(join(home, "autoland.hold"))).toBe(true);
			expect(statSync(join(home, "autoland.hold")).mode & 0o777).toBe(0o600);
			const inject = world.injects[0] as { text: string };
			expect(inject.text).toContain(`코드 롤백함: main에 revert 커밋 ${head.slice(0, 7)}, 원인 수정 뒤 다시 머지`);
		});

		test("IMP-04: a config rollback whose daemon answers but keeps Discord down goes on to the code rollback", async () => {
			const r = initRepo();
			const world = failingWorld(2); // the config rollback restart brings a fresh daemon
			world.heartbeat = (w) => {
				if (w.lockStartedAt === undefined) return undefined;
				const discordDown = restartCommands(w).length === 2;
				return beat(new Date(w.lockStartedAt + 500), new Date(w.lockStartedAt), discordDown ? "down" : "up");
			};
			const { deps } = repoDeps(world);
			const { exitCode, receipt } = await runApply(base, deps);
			expect(exitCode).toBe(1);
			expect(stepResults(receipt)).toEqual([...CONFIG_ROLLBACK_FAILED, "code_rollback"]);
			const rollback = stepOf(receipt, "rollback")?.detail;
			expect(rollback).toContain("restart ok");
			expect(rollback).toContain("transports failed: transports not up within 120s: down: discord");
			expect(sh("git rev-parse HEAD^{tree}")).toBe(sh(`git rev-parse ${r.good}^{tree}`));
			expect(restartCommands(world)).toHaveLength(3);
		});

		test.each<[string, (r: Repo, world: World) => void, string, ApplyOptions?]>([
			["no head.last-good", () => rmSync(join(home, "head.last-good")), "head.last-good 없음"],
			["head.last-good is HEAD", (r) => writeFileSync(join(home, "head.last-good"), `${r.bad}\n`), "HEAD와 같음"],
			[
				"head.last-good is not an ancestor of HEAD",
				(r) => {
					sh(`git checkout -q -b side ${r.good} && echo s > s.txt && git add s.txt && git commit -qm side`);
					writeFileSync(join(home, "head.last-good"), `${sh("git rev-parse HEAD")}\n`);
					sh("git checkout -q main");
				},
				"조상이 아님",
			],
			[
				"the checkout left main",
				(_r, world) => {
					world.onRestart = () => {
						if (sh("git branch --show-current") === "main") sh("git checkout -q -b elsewhere");
					};
				},
				"main이 아님",
			],
			[
				"an uncommitted src change",
				(_r, world) => {
					world.onRestart = () => writeFileSync(join(repo, "src", "main.ts"), "hand edit\n");
				},
				"추적 파일 미커밋",
			],
			[
				"an uncommitted root file (AC-4)",
				(_r, world) => {
					world.onRestart = () => writeFileSync(join(repo, "package.json"), '{"name":"edited"}\n');
				},
				"추적 파일 미커밋",
			],
			[
				"a staged change",
				(_r, world) => {
					world.onRestart = () => {
						writeFileSync(join(repo, "new.txt"), "n\n");
						sh("git add new.txt");
					};
				},
				"staged",
			],
			["--no-code-rollback", () => {}, "--no-code-rollback", { ...base, codeRollbackOff: "--no-code-rollback" }],
		])("AC-3 %s: the code stays and the rollback detail says why", async (_name, setup, reason, options = base) => {
			const r = initRepo();
			const world = failingWorld();
			setup(r, world);
			const headBefore = sh("git rev-parse HEAD");
			const { deps, pushes } = repoDeps(world);
			const { exitCode, receipt } = await runApply(options, deps);
			expect(exitCode).toBe(1);
			expect(sh("git rev-parse HEAD")).toBe(headBefore);
			expect(codeStep(receipt)).toBeUndefined();
			const rollback = receipt.steps.at(-1);
			expect(rollback?.name).toBe("rollback");
			expect(rollback?.detail).toContain("code rollback skipped");
			expect(rollback?.detail).toContain(reason);
			expect(restartCommands(world)).toHaveLength(2);
			expect(pushes).toHaveLength(0);
			expect(existsSync(join(home, "autoland.hold"))).toBe(false);
		});

		test("AC-4: a lockfile that differs runs bun install --frozen-lockfile once in the checkout before the restart", async () => {
			initRepo({ lockChanges: true });
			const world = failingWorld();
			let restartsAtInstall = -1;
			const { deps, installs } = repoDeps(world);
			const run: ApplyDeps["run"] = async (cmd, opts) => {
				if (cmd[0] === "timeout") restartsAtInstall = restartCommands(world).length;
				return deps.run(cmd, opts);
			};
			const { receipt } = await runApply(base, { ...deps, run });
			expect(installs).toEqual([{ cmd: BUN_INSTALL, cwd: repo }]);
			expect(restartsAtInstall).toBe(2);
			expect(codeStep(receipt)?.ok).toBe(true);
			expect(readFileSync(join(repo, "bun.lock"), "utf8")).toBe("lock-1\n");
		});

		test("AC-4: a failed bun install keeps (and pushes) the revert, restarts nothing more and names the manual command", async () => {
			const r = initRepo({ lockChanges: true });
			const world = failingWorld();
			const { deps, installs, pushes } = repoDeps(world, { installRc: 1 });
			const { exitCode, receipt } = await runApply(base, deps);
			expect(exitCode).toBe(1);
			expect(installs).toHaveLength(1);
			expect(restartCommands(world)).toHaveLength(2);
			expect(pushes).toHaveLength(1);
			expect(sh("git rev-parse HEAD^")).toBe(r.bad);
			const step = codeStep(receipt);
			expect(step?.ok).toBe(false);
			expect(step?.detail).toContain("bun install --frozen-lockfile && systemctl --user restart jabbu");
			expect(step?.detail).toContain("err 29");
			expect(step?.detail).not.toContain("err 9\n");
			expect(world.drainCancels).toBe(1);
			expect(existsSync(join(home, "autoland.hold"))).toBe(true);
		});

		test.each(["spaced repo", "it's a repo", "a$b `c`", "semi;touch pwned", "new\nline", "tab\tname"])(
			"AC-4: the manual command of a failed install after a code rollback cds into a checkout at %j and runs nothing else",
			async (name) => {
				await withNamedRepo(name, async () => {
					initRepo({ lockChanges: true });
					const { deps } = repoDeps(failingWorld(), { installRc: 1 });
					const { receipt } = await runApply(base, deps);
					const detail = codeStep(receipt)?.detail ?? "";
					// Only the `cd` part is run: the rest of the line is the fixed install and restart text.
					const cd = /by hand: (cd [\s\S]*?) && bun install/.exec(detail)?.[1] ?? "";
					const out = Bun.spawnSync(["sh", "-c", `${cd} && pwd -P`], { cwd: root });
					expect(out.stderr.toString()).toBe("");
					expect(out.stdout.toString().trim()).toBe(realpathSync(repo));
					expect(existsSync(join(root, "pwned"))).toBe(false);
				});
			},
		);

		test("AC-4: rolled-back code that does not come up either: no second code rollback, failed, no peers", async () => {
			const r = initRepo();
			const world = failingWorld(99);
			let peerCalls = 0;
			const { deps } = repoDeps(world, {
				peers: async () => {
					peerCalls += 1;
					return [];
				},
			});
			const { exitCode, receipt } = await runApply(base, deps);
			expect(exitCode).toBe(1);
			expect(restartCommands(world)).toHaveLength(3);
			expect(sh("git rev-parse HEAD^")).toBe(r.bad);
			expect(sh("git rev-list --count HEAD")).toBe("3");
			expect(codeStep(receipt)?.ok).toBe(false);
			expect(receipt.steps.at(-1)?.name).toBe("code_rollback");
			expect(peerCalls).toBe(0);
		});

		test("AC-4: a failed push does not stop the rollback and is written to the detail and the hold", async () => {
			initRepo();
			sh(`git remote set-url origin ${join(root, "missing.git")}`);
			const world = failingWorld();
			const { deps, pushes } = repoDeps(world);
			const { receipt } = await runApply(base, deps);
			expect(pushes).toHaveLength(1);
			expect(restartCommands(world)).toHaveLength(3);
			expect(codeStep(receipt)?.ok).toBe(true);
			expect(codeStep(receipt)?.detail).toContain("push 실패");
			expect(readFileSync(join(home, "autoland.hold"), "utf8")).toContain("push 실패");
		});

		test("AC-4: a hold that cannot be written does not stop the rollback; the failure is in the detail", async () => {
			initRepo();
			// A directory where the hold file goes: the atomic rename onto it fails, whatever the user running the test.
			mkdirSync(join(home, "autoland.hold"));
			const world = failingWorld();
			const { deps } = repoDeps(world);
			const { receipt } = await runApply(base, deps);
			expect(restartCommands(world)).toHaveLength(3);
			expect(codeStep(receipt)?.ok).toBe(true);
			expect(codeStep(receipt)?.detail).toContain("autoland.hold write failed");
			expect(codeStep(receipt)?.detail).not.toContain("autoland.hold written");
			// What the sweepers read: an unreadable hold still holds auto-merge (fail closed).
			expect(readAutoLandHold(home)).toContain("autoland.hold unreadable");
		});

		test("deps AC-4: the code rollback installs through ensureDeps and leaves the marker of the reverted tree", async () => {
			initRepo({ lockChanges: true });
			const badHash = depsHash(repo);
			const { deps, installs } = repoDeps(failingWorld());
			const { receipt } = await runApply(base, deps);
			expect(installs).toEqual([{ cmd: BUN_INSTALL, cwd: repo }]);
			expect(depsHash(repo)).not.toBe(badHash);
			expect(readFileSync(join(repo, DEPS_MARKER), "utf8")).toBe(`${depsHash(repo)}\n`);
			expect(codeStep(receipt)?.detail).toContain("bun install --frozen-lockfile ok");
			expect(existsSync(join(repo, ".git", INSTALL_LOCK_FILE))).toBe(false);
		});

		test("AC-5: the next successful apply removes autoland.hold", async () => {
			initRepo();
			const { deps } = repoDeps(failingWorld());
			await runApply(base, deps);
			// What the daemon's sweepers read: the reason with its time.
			expect(readAutoLandHold(home)).toMatch(
				/^코드 롤백\(apply 20261030-140000\): revert [0-9a-f]{7} → [0-9a-f]{7} 트리 \(\S+\)$/,
			);
			const next = repoDeps(makeWorld());
			const { exitCode } = await runApply({ ...base, stamp: "20261030-150000" }, next.deps);
			expect(exitCode).toBe(0);
			expect(existsSync(join(home, "autoland.hold"))).toBe(false);
			expect(readAutoLandHold(home)).toBeUndefined();
		});

		/** A minimal ledger file stamped at `version` (`PRAGMA user_version`); the migrated ledger in the U1 story. */
		function writeLedger(path: string, version: number): void {
			const db = new Database(path);
			db.run(`PRAGMA user_version = ${version}`);
			db.close();
		}

		/** The U1 scene: a schema-bumping release (12→13) whose daemon fails post-start, the ledger already migrated. */
		function u1Scene(ledgerVersion = 13): { r: Repo; backupFile: string } {
			const r = initRepo({ schemaVersions: { good: 12, bad: 13 } });
			writeLedger(join(home, "jabbu.db"), ledgerVersion);
			const backupFile = join(home, "backups", "jabbu-20261030-050000.db");
			mkdirSync(join(home, "backups"), { recursive: true });
			writeLedger(backupFile, 12);
			return { r, backupFile };
		}

		/** The backup dep returning the scene's pre-apply snapshot. */
		function backupDep(world: World, backupFile: string): Partial<ApplyDeps> {
			return {
				backup: () => {
					world.backups += 1;
					return { file: backupFile } as BackupResult;
				},
			};
		}

		// Real git spawns under a loaded host: the rollback flow alone passed bun's 5 s default (full suite,
		// 2026-11-27). A bound, not a wait: a hung rollback still fails the test.
		test("U1: a code rollback restores the pre-apply snapshot when the ledger is newer than the rolled-back code", async () => {
			const { r, backupFile } = u1Scene();
			const world = failingWorld();
			const restores: string[] = [];
			const { deps } = repoDeps(world, {
				...backupDep(world, backupFile),
				restoreBackup: async (file) => {
					restores.push(file);
					copyFileSync(file, join(home, "jabbu.db"));
					return { ok: true, detail: "db restored (test stub)" };
				},
			});
			const { exitCode, receipt } = await runApply(base, deps);
			expect(exitCode).toBe(1);
			expect(receipt.status).toBe("failed");
			expect(receipt.steps.map((s) => [s.name, s.ok])).toEqual([
				["preflight", true],
				["backup", true],
				["drain", true],
				["restart", true],
				["ready", false],
				["rollback", false],
				["code_rollback", true],
			]);
			expect(restores).toEqual([backupFile]);
			expect(world.commands.filter((c) => c[0] === "systemctl" && c[2] === "stop")).toEqual([
				["systemctl", "--user", "stop", "jabbu"],
			]);
			expect(restartCommands(world)).toHaveLength(3);
			// The stop (and restore) happen before the code rollback's restart.
			const seen = world.commands.map((c) => c.join(" ")).join("\n");
			expect(seen.indexOf("systemctl --user stop jabbu")).toBeLessThan(
				seen.lastIndexOf("systemctl --user restart jabbu"),
			);
			const ledger = new Database(join(home, "jabbu.db"), { readonly: true });
			expect(ledger.query("PRAGMA user_version").get()).toMatchObject({ user_version: 12 });
			ledger.close();
			expect(codeStep(receipt)?.detail).toContain("ledger schema v13 > rolled-back code v12");
			expect(codeStep(receipt)?.detail).toContain(`db restored from ${backupFile}`);
			expect(sh("git rev-parse HEAD^{tree}")).toBe(sh(`git rev-parse ${r.good}^{tree}`));
		}, 30_000);

		test("U1: without a restore path the code rollback fails fast and names jabbu-pocket restore", async () => {
			const { r, backupFile } = u1Scene();
			const world = failingWorld();
			const { deps } = repoDeps(world, backupDep(world, backupFile));
			const report: ApplyOptions = withReport(base);
			const { exitCode, receipt } = await runApply(report, deps);
			expect(exitCode).toBe(1);
			expect(receipt.steps.map((s) => [s.name, s.ok])).toEqual([
				["preflight", true],
				["backup", true],
				["drain", true],
				["restart", true],
				["ready", false],
				["rollback", false],
				["code_rollback", false],
			]);
			expect(restartCommands(world)).toHaveLength(2); // no restart onto code that cannot open the ledger
			expect(world.commands.filter((c) => c[0] === "systemctl" && c[2] === "stop")).toHaveLength(0);
			expect(codeStep(receipt)?.detail).toContain("ledger schema v13 > rolled-back code v12");
			expect(codeStep(receipt)?.detail).toContain(`jabbu-pocket restore ${backupFile}`);
			expect(sh("git rev-parse HEAD^{tree}")).toBe(sh(`git rev-parse ${r.good}^{tree}`));
			const inject = world.injects[0] as { text: string };
			expect(inject.text).toContain(`jabbu-pocket restore ${backupFile}`);
		}, 30_000);

		test("U1: a ledger the rolled-back code can open rolls back without a restore", async () => {
			const { r } = u1Scene(12);
			const world = failingWorld();
			let restores = 0;
			const { deps } = repoDeps(world, {
				restoreBackup: async () => {
					restores += 1;
					return { ok: true, detail: "db restored (test stub)" };
				},
			});
			const { exitCode, receipt } = await runApply(base, deps);
			expect(exitCode).toBe(1);
			expect(codeStep(receipt)?.ok).toBe(true);
			expect(restores).toBe(0);
			expect(world.commands.filter((c) => c[0] === "systemctl" && c[2] === "stop")).toHaveLength(0);
			expect(codeStep(receipt)?.detail ?? "").not.toContain("db restore");
			expect(sh("git rev-parse HEAD^{tree}")).toBe(sh(`git rev-parse ${r.good}^{tree}`));
		}, 30_000);

		test("U1: a failed db restore fails the code rollback and names jabbu-pocket restore", async () => {
			const { backupFile } = u1Scene();
			const world = failingWorld();
			const { deps } = repoDeps(world, {
				...backupDep(world, backupFile),
				restoreBackup: async () => ({ ok: false, detail: "restore_failed: bad_source" }),
			});
			const { receipt } = await runApply(base, deps);
			expect(codeStep(receipt)?.ok).toBe(false);
			expect(codeStep(receipt)?.detail).toContain("db restore failed: restore_failed: bad_source");
			expect(codeStep(receipt)?.detail).toContain(`jabbu-pocket restore ${backupFile}`);
			expect(restartCommands(world)).toHaveLength(2);
			expect(world.commands.filter((c) => c[0] === "systemctl" && c[2] === "stop")).toHaveLength(1);
		}, 30_000);

		describe("apply.codeRollback detach and off (apply-rollback-mode)", () => {
			const detach: ApplyOptions = { ...base, codeRollback: "detach" };
			const journalFile = (): string => join(sh("git rev-parse --absolute-git-dir"), CODE_ROLLBACK_JOURNAL);
			const lastGoodFile = (dir = home): string => join(dir, "head.last-good");
			// A verified apply: doctor rc=0 and no runtime gate open, so a main apply records head.last-good.
			const verifiedDoctor: Partial<ApplyDeps> = { doctor: async () => ({ code: 0, lines: [] }) };

			/** A second install on the checkout, applied the way the CLI applies a peer. */
			function peerRunner(results: ApplyOutcome[], options: (afterCodeRollback: boolean) => ApplyOptions) {
				const peerHome = join(root, "peer-home");
				mkdirSync(peerHome, { recursive: true, mode: 0o700 });
				return async (afterCodeRollback = false): Promise<PeerApply[]> => {
					const { deps } = repoDeps(makeWorld(), { homeDir: peerHome, unit: "jabbu-peer", ...verifiedDoctor });
					const outcome = await runApply(options(afterCodeRollback), deps);
					results.push(outcome);
					const { status, receiptPath } = outcome.receipt;
					return [{ unit: "jabbu-peer", status, exitCode: outcome.exitCode, receiptPath }];
				};
			}

			test("AC-3: main stays, no revert or push, HEAD detached at last-good, journal in the git dir, deps installed, restarted, peers follow", async () => {
				const r = initRepo({ lockChanges: true });
				const world = failingWorld();
				const peerOutcomes: ApplyOutcome[] = [];
				const { deps, installs, pushes } = repoDeps(world, {
					peers: peerRunner(peerOutcomes, (after) => peerApplyOptions(detach, after)),
				});
				const { exitCode, receipt } = await runApply(withReport(detach), deps);
				expect(exitCode).toBe(1);
				expect(receipt.codeRollback).toBe("detach");
				expect(receipt.steps.map((s) => [s.name, s.ok])).toEqual([
					["preflight", true],
					["backup", true],
					["drain", true],
					["restart", true],
					["ready", false],
					["rollback", false],
					["code_rollback", true],
					["peers", true],
				]);
				expect(sh("git rev-parse main")).toBe(r.bad);
				expect(sh("git rev-list --count main")).toBe("2");
				expect(pushes).toEqual([]);
				expect(sh(`git --git-dir=${r.origin} rev-parse main`)).toBe(r.bad);
				expect(sh("git rev-parse HEAD")).toBe(r.good);
				expect(sh("git branch --show-current")).toBe("");
				expect(readFileSync(join(repo, "src", "main.ts"), "utf8")).toBe("good\n");
				expect(readFileSync(join(repo, "scratch.txt"), "utf8")).toBe("untracked\n");
				expect(JSON.parse(readFileSync(journalFile(), "utf8"))).toEqual({
					lastGood: r.good,
					head: r.bad,
					stamp: base.stamp,
					home,
				});
				expect(journalFile().startsWith(join(repo, ".git"))).toBe(true);
				// The running code's deps (lock-2) are installed; the last-good tree (lock-1) installs through ensureDeps.
				expect(installs).toEqual([{ cmd: BUN_INSTALL, cwd: repo }]);
				expect(readFileSync(join(repo, DEPS_MARKER), "utf8")).toBe(`${depsHash(repo)}\n`);
				expect(restartCommands(world)).toHaveLength(3);
				expect(codeStep(receipt)?.detail).toContain(`HEAD detached at ${r.good}, main stays at ${r.bad}`);
				expect(readAutoLandHold(home)).toContain(`detach → ${r.good.slice(0, 7)}`);
				const inject = world.injects[0] as { text: string };
				expect(inject.text).toContain(`코드 롤백함: ${r.good.slice(0, 7)}로 detached checkout(main 그대로)`);
				// 7b: the peer passes preflight on the detached commit and keeps journal and hold, recording no head.last-good.
				expect(peerOutcomes.map((o) => o.exitCode)).toEqual([0]);
				expect(peerOutcomes[0]?.receipt.steps[0]?.detail).toContain(`detached@${r.good}`);
				expect(existsSync(lastGoodFile(join(root, "peer-home")))).toBe(false);
				expect(existsSync(journalFile())).toBe(true);
				expect(existsSync(join(home, "autoland.hold"))).toBe(true);
			});

			test("AC-4/7a: a failed detach checkout leaves no journal, cancels the drain, writes no hold, HEAD stays on main", async () => {
				const r = initRepo();
				const world = failingWorld();
				const { deps } = repoDeps(world);
				const run: ApplyDeps["run"] = async (cmd, opts) => {
					if (cmd[0] === "git" && cmd[3] === "checkout") {
						// The journal is written before the checkout is tried.
						expect(existsSync(journalFile())).toBe(true);
						return { code: 1, stdout: "", stderr: "error: checkout refused" };
					}
					return deps.run(cmd, opts);
				};
				const { exitCode, receipt } = await runApply(detach, { ...deps, run });
				expect(exitCode).toBe(1);
				expect(codeStep(receipt)?.ok).toBe(false);
				expect(codeStep(receipt)?.detail).toContain("checkout refused");
				expect(existsSync(journalFile())).toBe(false);
				expect(world.drainCancels).toBe(1);
				expect(existsSync(join(home, "autoland.hold"))).toBe(false);
				expect(sh("git branch --show-current")).toBe("main");
				expect(sh("git rev-parse HEAD")).toBe(r.bad);
				expect(restartCommands(world)).toHaveLength(2);
			});

			test("7b: a retry on the detached commit keeps journal and hold and records no head.last-good", async () => {
				const r = initRepo();
				await runApply(detach, repoDeps(failingWorld()).deps);
				rmSync(lastGoodFile());
				const { exitCode, receipt } = await runApply(
					{ ...detach, stamp: "20261030-150000" },
					repoDeps(makeWorld(), verifiedDoctor).deps,
				);
				expect(exitCode).toBe(0);
				expect(receipt.steps[0]?.detail).toContain(`detached@${r.good}`);
				expect(existsSync(journalFile())).toBe(true);
				expect(existsSync(join(home, "autoland.hold"))).toBe(true);
				expect(existsSync(lastGoodFile())).toBe(false);
			});

			test("AC-5: main still at the cause SKIPs naming --clear-rollback; --clear-rollback removes the journal and applies", async () => {
				const r = initRepo();
				await runApply(detach, repoDeps(failingWorld()).deps);
				sh("git checkout -q main");
				const world = makeWorld();
				const skipped = await runApply({ ...detach, stamp: "20261030-150000" }, repoDeps(world).deps);
				expect(skipped.exitCode).toBe(3);
				expect(skipped.receipt.steps[0]?.detail).toContain(`원인 커밋 ${r.bad.slice(0, 7)}가 아직 HEAD`);
				expect(skipped.receipt.steps[0]?.detail).toContain("apply --clear-rollback");
				expect(restartCommands(world)).toHaveLength(0);
				expect(existsSync(journalFile())).toBe(true);

				const cleared = await runApply(
					{ ...detach, stamp: "20261030-160000", clearRollback: true },
					repoDeps(makeWorld(), verifiedDoctor).deps,
				);
				expect(cleared.exitCode).toBe(0);
				expect(cleared.receipt.steps[0]?.detail).toContain("cleared (--clear-rollback)");
				expect(existsSync(journalFile())).toBe(false);
				expect(readFileSync(lastGoodFile(), "utf8")).toBe(`${r.bad}\n`);
			});

			test("AC-5: a main past the cause applies and the ok apply removes journal and hold, recording head.last-good", async () => {
				initRepo();
				await runApply(detach, repoDeps(failingWorld()).deps);
				sh("git checkout -q main");
				writeFileSync(join(repo, "src", "main.ts"), "fixed\n");
				sh("git add src/main.ts && git commit -qm fixed");
				const fixed = sh("git rev-parse HEAD");
				const { exitCode, receipt } = await runApply(
					{ ...detach, stamp: "20261030-150000" },
					repoDeps(makeWorld(), verifiedDoctor).deps,
				);
				expect(exitCode).toBe(0);
				expect(receipt.steps[0]?.detail).toContain(`main@${fixed} past the cause`);
				expect(existsSync(journalFile())).toBe(false);
				expect(existsSync(join(home, "autoland.hold"))).toBe(false);
				expect(readFileSync(lastGoodFile(), "utf8")).toBe(`${fixed}\n`);
			});

			test.each<[string, () => void]>([
				["a detached HEAD that is not the rolled-back commit", () => sh("git checkout -q --detach main")],
				["another branch", () => sh("git checkout -q -b elsewhere main")],
			])("AC-5: with the journal, %s SKIPs without guessing", async (_name, move) => {
				initRepo();
				await runApply(detach, repoDeps(failingWorld()).deps);
				move();
				const world = makeWorld();
				const { exitCode, receipt } = await runApply({ ...detach, stamp: "20261030-150000" }, repoDeps(world).deps);
				expect(exitCode).toBe(3);
				expect(receipt.steps[0]?.detail).toContain("is neither the rolled-back");
				expect(restartCommands(world)).toHaveLength(0);
				expect(existsSync(journalFile())).toBe(true);
			});

			test.each<[string, ApplyOptions, string]>([
				["apply.codeRollback=off", { ...base, codeRollback: "off" }, "apply.codeRollback=off"],
				["--no-code-rollback over detach", { ...detach, codeRollbackOff: "--no-code-rollback" }, "--no-code-rollback"],
			])("AC-6: %s reverts nothing and names only the revert command", async (_name, options, reason) => {
				const r = initRepo();
				const world = failingWorld();
				const { deps, pushes } = repoDeps(world);
				const { exitCode, receipt } = await runApply(options, deps);
				expect(exitCode).toBe(1);
				expect(sh("git rev-parse HEAD")).toBe(r.bad);
				expect(sh("git branch --show-current")).toBe("main");
				expect(pushes).toEqual([]);
				expect(existsSync(journalFile())).toBe(false);
				expect(existsSync(join(home, "autoland.hold"))).toBe(false);
				expect(codeStep(receipt)).toBeUndefined();
				expect(receipt.revertCommand).toBe(revertCommandFor(repo, r.good));
				const rollback = receipt.steps.at(-1)?.detail;
				expect(rollback).toContain(`code rollback skipped: ${reason}`);
				expect(rollback).toContain(`code not reverted; to revert: ${receipt.revertCommand}`);
				expect(restartCommands(world)).toHaveLength(2);
			});

			test.each(["spaced repo", "it's a repo", "a$b `c`", "semi;touch pwned", "new\nline", "tab\tname"])(
				"AC-6: the revert command a failed apply prints works for a checkout at %j and runs nothing else",
				async (name) => {
					// The fixture's checkout moves to a path that needs quoting; the apply and its receipt see only that path.
					await withNamedRepo(name, async () => {
						const r = initRepo();
						const { deps } = repoDeps(failingWorld());
						const { exitCode, receipt } = await runApply({ ...base, codeRollback: "off" }, deps);
						expect(exitCode).toBe(1);
						expect(sh("git rev-parse HEAD")).toBe(r.bad);
						expect(receipt.revertCommand).toBeDefined();
						sh(receipt.revertCommand as string, root);
						expect(sh("git show HEAD:src/main.ts")).toBe("good");
						expect(sh("git rev-parse HEAD^")).toBe(r.bad);
						expect(readFileSync(join(repo, "scratch.txt"), "utf8")).toBe("untracked\n");
						expect(existsSync(join(root, "pwned"))).toBe(false);
					});
				},
			);

			test("AC-7: --allow-detached applies a hand-picked detached commit, also on the peers, keeping head.last-good and hold", async () => {
				const r = initRepo();
				sh(`git checkout -q --detach ${r.good}`);
				writeFileSync(join(home, "autoland.hold"), '{"reason":"hand","at":"x"}\n', { mode: 0o600 });
				writeFileSync(lastGoodFile(), `${r.bad}\n`, { mode: 0o600 });
				const without = await runApply(detach, repoDeps(makeWorld()).deps);
				expect(without.exitCode).toBe(3);
				expect(without.receipt.steps[0]?.detail).toContain('checkout is on branch "(detached)", not main');

				const options: ApplyOptions = { ...detach, stamp: "20261030-150000", allowDetached: true };
				const peerOutcomes: ApplyOutcome[] = [];
				const { deps } = repoDeps(makeWorld(), {
					...verifiedDoctor,
					peers: peerRunner(peerOutcomes, (after) => peerApplyOptions(options, after)),
				});
				const { exitCode, receipt } = await runApply(options, deps);
				expect(exitCode).toBe(0);
				expect(receipt.steps[0]?.detail).toContain(`detached@${r.good} (--allow-detached)`);
				expect(peerOutcomes.map((o) => o.exitCode)).toEqual([0]);
				expect(readFileSync(lastGoodFile(), "utf8")).toBe(`${r.bad}\n`);
				expect(existsSync(join(home, "autoland.hold"))).toBe(true);
				expect(sh("git rev-parse HEAD")).toBe(r.good);
			});

			test("AC-7: doctor warns about the journal of the checkout it is given, with the way back", async () => {
				const r = initRepo();
				await runApply(detach, repoDeps(failingWorld()).deps);
				const warnings: string[] = [];
				checkCodeRollbackJournal(repo, (name, detail) => warnings.push(`${name}: ${detail}`));
				expect(warnings).toEqual([
					`code rollback: ${r.good.slice(0, 7)}로 되돌린 상태(원인 ${r.bad.slice(0, 7)}, apply ${base.stamp}), 복귀: git checkout main && git pull --ff-only && bun src/main.ts apply`,
				]);
				rmSync(journalFile());
				const none: string[] = [];
				checkCodeRollbackJournal(repo, (name, detail) => none.push(`${name}: ${detail}`));
				expect(none).toEqual([]);
			});
		});
	});

	describe("apply code rollback options (apply-rollback-mode)", () => {
		test("7c: runApply without codeRollback keeps push; the receipt names the mode", async () => {
			const { receipt } = await runApply(base, makeDeps(makeWorld()));
			expect(receipt.codeRollback).toBe("push");
			expect(receipt.steps[0]?.detail).toContain("codeRollback=push");
		});

		test("AC-7: peers keep --allow-detached and the mode, never the report, --clear-rollback or the code rollback", () => {
			const mergedAt = new Date(T0);
			const options: ApplyOptions = {
				...base,
				cutAfterMin: 5,
				mergedAt,
				codeRollback: "detach",
				clearRollback: true,
				allowDetached: true,
				reportOrigin: "discord/ch/111111111111111111",
			};
			const peer: ApplyOptions = {
				timeoutMin: base.timeoutMin,
				cutAfterMin: 5,
				stamp: base.stamp,
				allowDetached: true,
				codeRollback: "detach",
				codeRollbackOff: "peer install (the first home's apply owns the code rollback)",
				peerOf: base.stamp,
			};
			expect(peerApplyOptions(options, false)).toEqual({ ...peer, mergedAt });
			expect(peerApplyOptions(options, true)).toEqual(peer);
			expect(peerApplyOptions(base, false)).not.toHaveProperty("allowDetached");
		});

		test("AC-7: APPLY_USAGE names --clear-rollback and --allow-detached; the CLI takes both", async () => {
			expect(APPLY_USAGE).toContain("[--clear-rollback] [--allow-detached]");
			// Parsed (an unknown flag would be usage error 2), then --help answers without applying.
			expect(await applyCommand(["--clear-rollback", "--allow-detached", "--help"], home)).toBe(0);
			expect(await applyCommand(["--clear-rollbacks", "--help"], home)).toBe(2);
		});

		test("AC-7: doctorCommand gives runDoctor this checkout", async () => {
			const seen: Array<string | undefined> = [];
			await doctorCommand(home, () => {}, {
				doctor: async (_home, _write, repoDir) => {
					seen.push(repoDir);
					return 0;
				},
			});
			expect(seen).toEqual([join(import.meta.dir, "..")]);
		});
	});

	describe("ensureDeps install marker (apply-deps-install)", () => {
		const BUN = "/h/.local/bin/bun";
		const INSTALL = ["timeout", "300", BUN, "install", "--frozen-lockfile"];
		const marker = (): string | undefined =>
			existsSync(join(repo, DEPS_MARKER)) ? readFileSync(join(repo, DEPS_MARKER), "utf8") : undefined;
		const lockPath = (): string => join(root, "gitdir", INSTALL_LOCK_FILE);
		function ensure(world: World, over: Partial<ApplyDeps> = {}) {
			return ensureDeps(repo, { ...makeDeps(world, over), bun: BUN, stamp: base.stamp ?? "" });
		}

		test("AC-1: a marker equal to the working tree hash installs nothing (not even a git call)", async () => {
			const world = makeWorld();
			const result = await ensure(world);
			expect(result).toEqual({ ok: true, detail: `deps up to date ${depsHash(repo).slice(0, 8)}`, noted: false });
			expect(world.installs).toHaveLength(0);
			expect(world.commands).toHaveLength(0);
		});

		test.each([
			["missing", () => rmSync(join(repo, DEPS_MARKER))],
			["different", () => writeFileSync(join(repo, DEPS_MARKER), `${"0".repeat(64)}\n`)],
		])(
			"AC-1: a %s marker is removed, bun install runs exactly once, then the new hash is written",
			async (_n, setup) => {
				setup();
				const world = makeWorld();
				const result = await ensure(world);
				expect(result.ok).toBe(true);
				expect(result.noted).toBe(true);
				expect(world.installs).toEqual([{ cmd: INSTALL, markerAtCall: false }]);
				expect(marker()).toBe(`${depsHash(repo)}\n`);
				expect(existsSync(lockPath())).toBe(false);
			},
		);

		test("AC-1: a failed install leaves no marker and returns the last 20 output lines", async () => {
			writeFileSync(join(repo, "bun.lock"), "lock-2\n");
			const world = makeWorld();
			world.installRc = 1;
			const result = await ensure(world);
			expect(result.ok).toBe(false);
			expect(result.detail).toContain("bun install --frozen-lockfile rc=1");
			expect(result.detail).toContain("err 29");
			expect(result.detail).toContain("err 10");
			expect(result.detail).not.toContain("err 9\n");
			expect(world.installs).toHaveLength(1);
			expect(marker()).toBeUndefined();
			expect(existsSync(lockPath())).toBe(false);
		});

		test("AC-3: a live install lock holder is waited for; the marker it wrote meanwhile means no second install", async () => {
			writeFileSync(join(repo, "bun.lock"), "lock-2\n");
			writeFileSync(lockPath(), `${JSON.stringify({ pid: 777, stamp: "20261030-130000", startedAt: "x" })}\n`);
			const world = makeWorld();
			let sleeps = 0;
			const result = await ensure(world, {
				isAlive: (pid) => pid === 777,
				sleep: async (ms) => {
					sleeps += 1;
					world.clock += ms;
					if (sleeps === 3) {
						// the other home's install finishes: marker first, then its lock goes
						writeFileSync(join(repo, DEPS_MARKER), `${depsHash(repo)}\n`);
						rmSync(lockPath());
					}
				},
			});
			expect(sleeps).toBe(3);
			expect(result.ok).toBe(true);
			expect(result.detail).toContain("waited for install of apply 20261030-130000");
			expect(result.detail).toContain("deps up to date");
			expect(world.installs).toHaveLength(0);
			expect(existsSync(lockPath())).toBe(false);
		});

		test("AC-3: a dead holder's install lock is taken over without waiting and the install runs", async () => {
			rmSync(join(repo, DEPS_MARKER));
			writeFileSync(lockPath(), `${JSON.stringify({ pid: 778, stamp: "20261030-130000", startedAt: "x" })}\n`);
			const world = makeWorld();
			let sleeps = 0;
			const result = await ensure(world, {
				isAlive: () => false,
				sleep: async () => {
					sleeps += 1;
				},
			});
			expect(sleeps).toBe(0);
			expect(result.ok).toBe(true);
			expect(result.detail).toContain("stale install lock 20261030-130000 taken over");
			expect(world.installs).toHaveLength(1);
			expect(marker()).toBe(`${depsHash(repo)}\n`);
			expect(existsSync(lockPath())).toBe(false);
		});

		test("a live holder past the wait limit fails without installing and leaves its lock alone", async () => {
			rmSync(join(repo, DEPS_MARKER));
			const held = `${JSON.stringify({ pid: 779, stamp: "20261030-130000", startedAt: "x" })}\n`;
			writeFileSync(lockPath(), held);
			const world = makeWorld();
			const result = await ensure(world, { isAlive: () => true });
			expect(result.ok).toBe(false);
			expect(result.detail).toContain(
				`install lock held by apply 20261030-130000 after ${INSTALL_LOCK_WAIT_MS / 1000}s`,
			);
			expect(world.installs).toHaveLength(0);
			expect(readFileSync(lockPath(), "utf8")).toBe(held);
		});

		test("forward apply: a changed lockfile installs after the drain and before the restart, recorded as step deps", async () => {
			writeFileSync(join(repo, "bun.lock"), "lock-2\n");
			const world = makeWorld();
			const { exitCode, receipt } = await runApply(base, makeDeps(world));
			expect(exitCode).toBe(0);
			expect(receipt.steps.map((s) => s.name).slice(0, 5)).toEqual(["preflight", "backup", "drain", "deps", "restart"]);
			expect(receipt.steps.find((s) => s.name === "deps")?.detail).toContain("bun install --frozen-lockfile ok");
			const order = world.commands.map((c) => c[0] + (c[2] ?? ""));
			expect(order.indexOf("timeout300")).toBeLessThan(order.indexOf("systemctlrestart"));
			expect(world.installs).toHaveLength(1);
			expect(marker()).toBe(`${depsHash(repo)}\n`);
		});

		test.each(["spaced repo", "it's a repo", "a$b `c`", "semi;touch pwned", "new\nline", "tab\tname"])(
			"the manual command of a failed forward install cds into a checkout at %j and runs nothing else",
			async (name) => {
				await withNamedRepo(name, async () => {
					writeFileSync(join(repo, "bun.lock"), "lock-2\n");
					const world = makeWorld();
					world.installRc = 1;
					const { receipt } = await runApply(base, makeDeps(world));
					const detail = readReceipt(receipt).steps.at(-1)?.detail ?? "";
					// Only the `cd` part is run: the rest of the line is the fixed install and restart text.
					const cd = /by hand: (cd [\s\S]*?) && bun install/.exec(detail)?.[1] ?? "";
					const out = Bun.spawnSync(["sh", "-c", `${cd} && pwd -P`], { cwd: root });
					expect(out.stderr.toString()).toBe("");
					expect(out.stdout.toString().trim()).toBe(realpathSync(repo));
					expect(existsSync(join(root, "pwned"))).toBe(false);
				});
			},
		);

		test("AC-2: a failed forward install cancels the drain, restarts nothing and fails with the manual command", async () => {
			writeFileSync(join(repo, "bun.lock"), "lock-2\n");
			const world = makeWorld();
			world.installRc = 1;
			const { exitCode, receipt } = await runApply(base, makeDeps(world));
			expect(exitCode).toBe(1);
			const onDisk = readReceipt(receipt);
			expect(onDisk.status).toBe("failed");
			expect(restartCommands(world)).toHaveLength(0);
			expect(world.drainCancels).toBe(1);
			const step = onDisk.steps.at(-1);
			expect(step?.name).toBe("deps");
			expect(step?.ok).toBe(false);
			expect(step?.detail).toContain(`by hand: cd ${repo} && bun install --frozen-lockfile && bun src/main.ts apply`);
			expect(step?.detail).toContain("drain cancelled");
			expect(marker()).toBeUndefined();
		});

		test("AC-3: two homes on one checkout apply in turn: only the first installs, the second finds it up to date", async () => {
			writeFileSync(join(repo, "bun.lock"), "lock-2\n");
			const home2 = join(root, "home2");
			mkdirSync(home2, { mode: 0o700 });
			const world = makeWorld();
			const first = await runApply(base, makeDeps(world));
			const lines: string[] = [];
			const second = await runApply(
				{ ...base, stamp: "20261030-140500" },
				makeDeps(world, { homeDir: home2, unit: "jabbu-tteok", log: (line) => lines.push(line) }),
			);
			expect([first.exitCode, second.exitCode]).toEqual([0, 0]);
			expect(world.installs).toHaveLength(1);
			expect(first.receipt.steps.map((s) => s.name)).toContain("deps");
			expect(second.receipt.steps.map((s) => s.name)).not.toContain("deps");
			expect(lines).toContain(`apply deps deps up to date ${depsHash(repo).slice(0, 8)}`);
			expect(restartCommands(world)).toHaveLength(2);
		});
	});

	/**
	 * True once `pid` has exited (gone, or a zombie nobody reaped yet). The killed group's pipes can close a moment
	 * before `/proc/<pid>/stat` shows Z or disappears, so this waits out that in-flight exit instead of sampling once.
	 */
	async function processGone(pid: number): Promise<boolean> {
		for (let i = 0; i < 200; i += 1) {
			try {
				const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				if (/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2))) return true;
			} catch {
				return true; // no /proc entry: fully gone
			}
			await Bun.sleep(10); // sleep-ok: /proc 상태가 Z로 보이기까지의 찰나를 10ms씩만 기다리는 유한 폴
		}
		return false;
	}

	/**
	 * `spawnRunner` whose time limit passes once `file` is written: the limit's own timer is held back and fired then, so
	 * a slow host cannot run out the limit before the command has started what the test looks at.
	 */
	async function spawnPastLimit(
		file: string,
		cmd: string[],
		options: Parameters<typeof spawnRunner>[1] & { timeoutMs: number },
	): ReturnType<typeof spawnRunner> {
		let pass: (() => void) | undefined;
		// The runner arms its limit before its first await, so the real timer is back before anything else runs.
		const armed = spyOn(globalThis, "setTimeout").mockImplementation(((fire: () => void, ms: number) => {
			if (ms === options.timeoutMs) pass = fire;
		}) as unknown as typeof setTimeout);
		const run = spawnRunner(cmd, options);
		armed.mockRestore();
		await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "", `${file} written`);
		if (pass === undefined) throw new Error("spawnRunner armed no time limit");
		pass();
		return run;
	}

	describe("spawnRunner time limit", () => {
		test("past the limit the whole process group is killed and the run fails as timed out", async () => {
			const pidFile = join(root, "grandchild.pid");
			const result = await spawnPastLimit(pidFile, ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], {
				timeoutMs: 200,
				killGraceMs: 5_000,
			});
			expect(result).toMatchObject({ code: 124, timedOut: true });
			expect(result.stderr).toContain("timed out after 0.2s: process tree killed (SIGTERM)");
			expect(await processGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
		});

		test("a group that ignores SIGTERM gets SIGKILL after the grace", async () => {
			const pidFile = join(root, "grandchild.pid");
			const result = await spawnPastLimit(
				pidFile,
				["sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${pidFile}; wait`],
				{
					timeoutMs: 200,
					killGraceMs: 200,
				},
			);
			expect(result.timedOut).toBe(true);
			expect(result.stderr).toContain("process tree killed (SIGKILL)");
			expect(await processGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
		});

		test("a setsid descendant that ignores SIGTERM and holds stdout still ends as timed out", async () => {
			const pidFile = join(root, "setsid-grandchild.pid");
			// The leader ignores SIGTERM too, so it is still there to root the tree when the SIGKILL wave re-captures
			// it: a leader that dies on SIGTERM reparents the setsid child to init, and a fresh capture from the dead
			// leader finds nothing (the run still ends promptly then, via the cancelled readers).
			const result = await within(
				spawnPastLimit(
					pidFile,
					["sh", "-c", `trap "" TERM; setsid sh -c 'trap "" TERM; echo $$ > ${pidFile}; sleep 30' & wait`],
					{
						timeoutMs: 200,
						killGraceMs: 200,
					},
				),
				5_000,
				"setsid descendant holding stdout",
			);
			expect(result).toMatchObject({ code: 124, timedOut: true });
			expect(result.stderr).toContain("process tree killed (SIGKILL)");
			expect(await processGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
		});

		test("a command inside its limit, or one without a limit, ends as before", async () => {
			expect(await spawnRunner(["sh", "-c", "echo hi; echo warn >&2; exit 3"], { timeoutMs: 10_000 })).toEqual({
				code: 3,
				stdout: "hi\n",
				stderr: "warn\n",
			});
			expect(await spawnRunner(["sh", "-c", "echo hi"])).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
		});

		test("a restart that hangs past its limit fails the apply with the timeout on the receipt", async () => {
			const pidFile = join(root, "restart.pid");
			const world = makeWorld();
			const deps = makeDeps(world);
			const fake = deps.run;
			const limits: Array<number | undefined> = [];
			deps.run = async (cmd, opts) => {
				if (cmd[0] === "systemctl" && cmd[2] === "restart" && limits.length === 0) {
					limits.push(opts?.timeoutMs);
					// The limit apply asked for, shortened so the test does not wait two minutes.
					return spawnPastLimit(pidFile, ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], {
						...opts,
						timeoutMs: 200,
						killGraceMs: 200,
					});
				}
				return fake(cmd, opts);
			};
			const { exitCode, receipt } = await runApply(base, deps);
			expect(limits).toEqual([SYSTEMCTL_TIMEOUT_MS]);
			expect(exitCode).toBe(1);
			const onDisk = readReceipt(receipt);
			expect(onDisk.status).toBe("failed");
			const restart = onDisk.steps.find((s) => s.name === "restart");
			expect(restart?.ok).toBe(false);
			expect(restart?.detail).toContain("systemctl restart rc=124");
			expect(restart?.detail).toContain("timed out after 0.2s: process tree killed");
			expect(await processGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
		});

		test("apply gives systemctl and git commands a limit, push a longer one", async () => {
			const world = makeWorld();
			const limits = new Map<string, number | undefined>();
			const deps = makeDeps(world);
			const fake = deps.run;
			deps.run = async (cmd, opts) => {
				limits.set(`${cmd[0]} ${cmd[0] === "git" ? cmd[3] : cmd[2]}`, opts?.timeoutMs);
				return fake(cmd, opts);
			};
			await runApply(base, deps);
			expect(limits.get("systemctl restart")).toBe(SYSTEMCTL_TIMEOUT_MS);
			expect(limits.get("systemctl is-active")).toBe(SYSTEMCTL_TIMEOUT_MS);
			expect(limits.get("git rev-parse")).toBe(60_000);
			expect([...limits.values()].every((limit) => limit !== undefined)).toBe(true);
		});
	});

	describe("apply signal handling", () => {
		const REPO_ROOT = join(import.meta.dir, "..");

		/** A daemon socket answering the drain ops as a busy daemon would; records every op. */
		function fakeDaemon(socketPath: string) {
			const ops: string[] = [];
			const drainAsked = Promise.withResolvers<void>();
			const cancelled = Promise.withResolvers<void>();
			let draining = false;
			const server = startIpcServer(socketPath, async (request) => {
				const op = (request as { op: string }).op;
				ops.push(op);
				if (op === "drain") {
					draining = true;
					drainAsked.resolve();
				}
				if (op === "drain_cancel") {
					draining = false;
					cancelled.resolve();
				}
				return { ok: true, draining, turns: 1, hostTools: 0, approvals: 0 };
			});
			return { ops, drainAsked: drainAsked.promise, cancelled: cancelled.promise, stop: () => server.stop() };
		}

		/**
		 * The apply's real drain wiring in a child: `homeDeps` with a `DrainSignalGuard` installed, draining a home whose
		 * socket is the fake daemon. `restarting` reports the restart request right after the drain starts.
		 */
		function startChild(childHome: string, mode: "drain" | "restarting") {
			const script = join(root, "apply-child.ts");
			writeFileSync(
				script,
				[
					`import { homeDeps } from ${JSON.stringify(join(REPO_ROOT, "src/cli/apply.ts"))};`,
					`import { DrainSignalGuard } from ${JSON.stringify(join(REPO_ROOT, "src/cli/drain.ts"))};`,
					"const [home, mode] = process.argv.slice(2);",
					'const guard = new DrainSignalGuard({ log: (line) => process.stderr.write("guard: " + line + "\\n") });',
					"guard.install();",
					'const deps = homeDeps(home, "jabbu", process.env.PATH ?? "", guard);',
					"const pending = deps.drain(5);",
					'if (mode === "restarting") deps.onRestart?.();',
					"console.log(JSON.stringify(await pending));",
				].join("\n"),
			);
			const child = Bun.spawn(["bun", script, childHome, mode], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
			let stderr = "";
			const seen: Array<{ text: string; done: () => void }> = [];
			void (async () => {
				const decoder = new TextDecoder();
				for await (const chunk of child.stderr) {
					stderr += decoder.decode(chunk, { stream: true });
					for (const wait of seen.filter((w) => stderr.includes(w.text))) wait.done();
				}
			})();
			const stderrShows = (text: string): Promise<void> => {
				const { promise, resolve } = Promise.withResolvers<void>();
				seen.push({ text, done: resolve });
				if (stderr.includes(text)) resolve();
				return promise;
			};
			return { child, stderrShows, stderr: () => stderr };
		}

		test("SIGTERM to the apply while it holds a drain cancels that drain and exits 143", async () => {
			const childHome = join(root, "child-home");
			mkdirSync(childHome, { mode: 0o700 });
			const daemon = fakeDaemon(join(childHome, "jabbu.sock"));
			const { child, stderrShows, stderr } = startChild(childHome, "drain");
			try {
				await within(daemon.drainAsked, 20_000, "drain request");
				child.kill("SIGTERM");
				await within(daemon.cancelled, 20_000, "drain_cancel");
				expect(await within(child.exited, 20_000, "child exit")).toBe(143);
				await within(stderrShows("guard: SIGTERM: drain cancelled; exiting"), 20_000, stderr());
				expect(daemon.ops.filter((op) => op === "drain_cancel")).toHaveLength(1);
			} finally {
				child.kill("SIGKILL");
				daemon.stop();
			}
		}, 30_000);

		test("once the restart was requested a signal is ignored and the drain is left to the restart", async () => {
			const childHome = join(root, "child-home");
			mkdirSync(childHome, { mode: 0o700 });
			const daemon = fakeDaemon(join(childHome, "jabbu.sock"));
			const { child, stderrShows } = startChild(childHome, "restarting");
			try {
				await within(daemon.drainAsked, 20_000, "drain request");
				child.kill("SIGINT");
				await within(stderrShows("guard: SIGINT ignored: the daemon restart was already requested"), 20_000, "ignore");
				expect(child.exitCode).toBeNull();
				expect(daemon.ops).not.toContain("drain_cancel");
			} finally {
				child.kill("SIGKILL");
				await child.exited;
				daemon.stop();
			}
		}, 30_000);
	});
});

const POLL_MS = 1_000;
const RESTART_AT = 1_000_000;

function makeHarness(initialClock = RESTART_AT) {
	let clock = initialClock;
	let beat: SweepHeartbeat | undefined;
	let statusCall: () => Promise<unknown> = async () => ({ ok: true, status: { phase: "ready" } });
	return {
		get clock() {
			return clock;
		},
		setBeat(next: SweepHeartbeat | undefined) {
			beat = next;
		},
		setStatus(fn: () => Promise<unknown>) {
			statusCall = fn;
		},
		deps: {
			now: () => clock,
			sleep: async (ms: number) => {
				clock += ms;
			},
			heartbeat: () => beat,
			callDaemon: () => statusCall(),
		},
	};
}

describe("waitTransports", () => {
	test("extends deadline while phase=boot_backup for 5 minutes, then succeeds on fresh up heartbeat", async () => {
		const h = makeHarness();
		h.setStatus(async () => {
			const elapsed = h.clock - RESTART_AT;
			if (elapsed < 300_000) return { ok: true, status: { phase: "boot_backup" } };
			return { ok: true, status: { phase: "ready" } };
		});
		const originalSleep = h.deps.sleep;
		h.deps.sleep = async (ms) => {
			await originalSleep(ms);
			if (h.clock - RESTART_AT >= 315_000) {
				h.setBeat({ ts: new Date(h.clock), loopMs: 1, discord: { state: "up", since: new Date(h.clock) } });
			}
		};

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result).toEqual({ ok: true, detail: "discord=up" });
		expect(h.clock - RESTART_AT).toBe(315_000);
	});

	test("fails after post-backup 120s grace window when boot_backup ends at 3 minutes without heartbeat", async () => {
		const h = makeHarness();
		h.setStatus(async () => ({
			ok: true,
			status: { phase: h.clock - RESTART_AT < 180_000 ? "boot_backup" : "ready" },
		}));

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result.ok).toBe(false);
		expect(result.detail).toContain("no heartbeat");
		// Last boot_backup observed at 179s -> deadline slides to 179s + 120s = 299s.
		expect(h.clock - RESTART_AT).toBe(179_000 + TRANSPORTS_TIMEOUT_MS);
	});

	test("stops at BOOT_BACKUP_MAX_WAIT_MS (720s) when phase=boot_backup stays stuck forever", async () => {
		const h = makeHarness();
		h.setStatus(async () => ({ ok: true, status: { phase: "boot_backup" } }));

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result).toEqual({
			ok: false,
			detail: `transports not up within ${BOOT_BACKUP_MAX_WAIT_MS / 1000}s: boot_backup in progress (no heartbeat)`,
		});
		expect(h.clock - RESTART_AT).toBe(BOOT_BACKUP_MAX_WAIT_MS);
	});

	test("fails at 120s on normal restart when phase=ready or status throws", async () => {
		const hReady = makeHarness();
		const resReady = await waitTransports(RESTART_AT, hReady.deps, POLL_MS);
		expect(resReady).toEqual({ ok: false, detail: "transports not up within 120s: no heartbeat" });
		expect(hReady.clock - RESTART_AT).toBe(TRANSPORTS_TIMEOUT_MS);

		const hThrow = makeHarness();
		hThrow.setStatus(async () => {
			throw new Error("socket closed");
		});
		const resThrow = await waitTransports(RESTART_AT, hThrow.deps, POLL_MS);
		expect(resThrow).toEqual({ ok: false, detail: "transports not up within 120s: no heartbeat" });
		expect(hThrow.clock - RESTART_AT).toBe(TRANSPORTS_TIMEOUT_MS);
	});

	test("extends past 120s on stale pre-restart heartbeat while phase=boot_backup until post-restart heartbeat arrives", async () => {
		const h = makeHarness();
		const staleTs = new Date(RESTART_AT - 5_000);
		h.setBeat({ ts: staleTs, loopMs: 1, discord: { state: "up", since: staleTs } });
		h.setStatus(async () => ({
			ok: true,
			status: { phase: h.clock - RESTART_AT < 200_000 ? "boot_backup" : "ready" },
		}));
		const originalSleep = h.deps.sleep;
		h.deps.sleep = async (ms) => {
			await originalSleep(ms);
			if (h.clock - RESTART_AT >= 210_000) {
				h.setBeat({ ts: new Date(h.clock), loopMs: 1, discord: { state: "up", since: new Date(h.clock) } });
			}
		};

		const result = await waitTransports(RESTART_AT, h.deps, POLL_MS);
		expect(result).toEqual({ ok: true, detail: "discord=up" });
		expect(h.clock - RESTART_AT).toBe(210_000);
	});
});

// A process can die between any two steps of an apply or a landing (an OOM, a reboot, a `kill -9`). These tests kill a
// real child at each boundary and prove that the run after it either finishes the work or leaves the repository alone —
// never a half-applied checkout holding the lock nobody releases.
describe("apply-crash", () => {
	const REPO_ROOT = join(import.meta.dir, "..");
	const APPLY_CHILD = join(REPO_ROOT, "test", "fixtures", "apply-crash-child.ts");
	const LAND_CHILD = join(REPO_ROOT, "test", "fixtures", "land-crash-child.ts");
	const STAMP = "20261124-090000";

	const roots: string[] = [];

	afterEach(() => {
		for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const scratch = (prefix: string): string => trackedTempDir(roots, prefix);

	interface ChildRun {
		exitCode: number | null;
		stdout: string;
		stderr: string;
	}

	/** Runs a fixture child to its end; `env` overrides are the only way a test arms a crash point. */
	async function runChild(script: string, arg: string, env: Record<string, string> = {}): Promise<ChildRun> {
		const proc = Bun.spawn(["bun", script, arg], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, ...env },
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { exitCode, stdout, stderr };
	}

	interface World {
		spec: { root: string; home: string; repo: string; stamp: string };
		arg: string;
		/** The receipt of the apply, once a run finished one. */
		receipt: () => Record<string, unknown>;
		lockPath: string;
	}

	/** A fresh world for one apply crash test: a home and a checkout on main, both empty until the child builds them. */
	function makeWorld(): World {
		const root = scratch("jabbu-crash-apply-");
		const spec = { root, home: join(root, "home"), repo: join(root, "repo"), stamp: STAMP };
		mkdirSync(spec.home, { recursive: true, mode: 0o700 });
		mkdirSync(spec.repo, { recursive: true });
		const receiptPath = join(spec.home, "logs", `apply-${STAMP}.json`);
		return {
			spec,
			arg: JSON.stringify(spec),
			receipt: () => JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>,
			lockPath: join(spec.home, "apply.lock"),
		};
	}

	const APPLY_POINTS = ["apply_after_backup", "apply_after_drain", "apply_after_deps", "apply_after_restart"] as const;

	describe("an apply killed at a step boundary", () => {
		for (const point of APPLY_POINTS) {
			test(`${point}: the process dies, the re-run applies, and no lock is left behind`, async () => {
				const world = makeWorld();
				const killed = await runChild(APPLY_CHILD, world.arg, { JABBU_TEST_HOOKS: "1", JABBU_TEST_CRASH_AT: point });
				expect(killed.exitCode).toBe(137);
				// The dead process never released its lock: the re-run has to take it over instead of waiting on it.
				expect(existsSync(world.lockPath)).toBe(true);
				expect(existsSync(join(world.spec.home, "logs", `apply-${STAMP}.json`))).toBe(false);

				const again = await runChild(APPLY_CHILD, world.arg);
				expect(again.exitCode).toBe(0);
				expect(JSON.parse(again.stdout.trim())).toEqual({ status: "ok", exitCode: 0 });
				expect(existsSync(world.lockPath)).toBe(false);
				expect(world.receipt().status).toBe("ok");
			}, 60_000);
		}

		test("a stray JABBU_TEST_CRASH_AT without JABBU_TEST_HOOKS=1 changes nothing", async () => {
			const world = makeWorld();
			const run = await runChild(APPLY_CHILD, world.arg, { JABBU_TEST_CRASH_AT: "apply_after_backup" });
			expect(run.exitCode).toBe(0);
			expect(JSON.parse(run.stdout.trim())).toEqual({ status: "ok", exitCode: 0 });
			expect(world.receipt().status).toBe("ok");
		}, 60_000);

		test("an unknown crash point is refused instead of silently never firing", async () => {
			const world = makeWorld();
			const run = await runChild(APPLY_CHILD, world.arg, {
				JABBU_TEST_HOOKS: "1",
				JABBU_TEST_CRASH_AT: "apply_after_nothing",
			});
			expect(run.exitCode).not.toBe(0);
			expect(run.stderr).toContain("unknown crash point apply_after_nothing");
			// It refused before touching the home: no receipt, and the checkout was never applied.
			expect(existsSync(join(world.spec.home, "logs", `apply-${STAMP}.json`))).toBe(false);
		}, 60_000);
	});

	interface Landing {
		repo: string;
		worktree: string;
		branch: string;
		sha: string;
		request: string;
		originMain: () => string;
	}

	/**
	 * A repository on `main` with `origin` (a bare copy), one lane worktree with one commit on top of main, and the request
	 * that lands that commit. The lane branch is named as the host's own rule requires.
	 */
	function makeLanding(): Landing {
		const root = scratch("jabbu-crash-land-");
		const repo = makeRepo([], "repo-");
		const origin = join(root, "origin.git");
		git(repo, "init", "-q", "--bare", origin);
		git(repo, "remote", "add", "origin", origin);
		git(repo, "push", "-q", "origin", "main");
		const worktree = join(root, "wt");
		const branch = "lane/L-20261124-01";
		git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
		writeFileSync(join(worktree, "lane.txt"), "lane work\n");
		git(worktree, "add", "--", "lane.txt");
		git(worktree, "commit", "-q", "-m", "lane work");
		const sha = git(worktree, "rev-parse", "HEAD");
		return {
			repo,
			worktree,
			branch,
			sha,
			request: JSON.stringify({ repo, baseBranch: "main", branch, worktree, sha, push: true }),
			originMain: () => git(origin, "rev-parse", "main"),
		};
	}

	const LAND_POINTS = ["land_after_merge_before_push", "land_after_push_before_cleanup"] as const;

	/** `git rev-parse --verify -q <ref>` as "" when the ref is gone (the fixture `git` throws on any non-zero exit). */
	function refOrEmpty(dir: string, ref: string): string {
		try {
			return git(dir, "rev-parse", "--verify", "-q", ref);
		} catch {
			return "";
		}
	}

	describe("a landing killed between its steps", () => {
		for (const point of LAND_POINTS) {
			test(`${point}: the re-run finishes the landing and removes the worktree`, async () => {
				const landing = makeLanding();
				const killed = await runChild(LAND_CHILD, landing.request, {
					JABBU_TEST_HOOKS: "1",
					JABBU_TEST_CRASH_AT: point,
				});
				expect(killed.exitCode).toBe(137);
				expect(git(landing.repo, "rev-parse", "main")).toBe(landing.sha);

				const again = await runChild(LAND_CHILD, landing.request);
				expect(again.exitCode).toBe(0);
				const result = JSON.parse(again.stdout.trim()) as { state: string; cleanup?: string };
				expect(result.state).toBe("landed");
				expect(result.cleanup).toBeUndefined();
				expect(existsSync(landing.worktree)).toBe(false);
				expect(refOrEmpty(landing.repo, `refs/heads/${landing.branch}`)).toBe("");
				expect(landing.originMain()).toBe(landing.sha);
			}, 60_000);
		}

		test("a landing refused before it starts leaves the repository exactly as it was", async () => {
			const landing = makeLanding();
			const before = treeSnapshot(landing.repo, [".git"]);
			const missing = JSON.stringify({ ...JSON.parse(landing.request), sha: "f".repeat(40) });
			const run = await runChild(LAND_CHILD, missing);
			expect(run.exitCode).toBe(0);
			const result = JSON.parse(run.stdout.trim()) as { state: string; reason: string };
			expect(result.state).toBe("blocked");
			expect(result.reason).toContain("없습니다");
			expect(treeSnapshot(landing.repo, [".git"])).toEqual(before);
			expect(git(landing.repo, "rev-parse", "main")).toBe(git(landing.repo, "rev-parse", "origin/main"));
			expect(existsSync(landing.worktree)).toBe(true);
			expect(git(landing.repo, "rev-parse", `refs/heads/${landing.branch}`)).toBe(landing.sha);
		}, 60_000);
	});

	describe("the crash helper itself", () => {
		const allPoints = [
			"after_dispatch",
			"after_final_before_answered",
			"after_answered",
			"after_post_before_confirm",
			"apply_after_backup",
			"apply_after_drain",
			"apply_after_deps",
			"apply_after_restart",
			"land_after_merge_before_push",
			"land_after_push_before_cleanup",
		];

		test("only JABBU_TEST_HOOKS=1 arms it, and only for the named point", () => {
			const exits: number[] = [];
			const record = (code: number): never => {
				exits.push(code);
				throw new Error(`exit ${code}`);
			};
			const armed = crashHook({ JABBU_TEST_HOOKS: "1", JABBU_TEST_CRASH_AT: "apply_after_drain" }, record);
			expect(() => armed("apply_after_backup")).not.toThrow();
			expect(exits).toEqual([]);
			expect(() => armed("apply_after_drain")).toThrow("exit 137");
			expect(exits).toEqual([137]);

			const stray = crashHook({ JABBU_TEST_CRASH_AT: "apply_after_drain" }, record);
			expect(() => stray("apply_after_drain")).not.toThrow();
			expect(exits).toEqual([137]);
		});

		test("every declared point is accepted, and one the type does not declare is refused", () => {
			const never = (): never => {
				throw new Error("must not exit");
			};
			for (const point of allPoints) {
				expect(() => crashHook({ JABBU_TEST_HOOKS: "1", JABBU_TEST_CRASH_AT: point }, never)).not.toThrow();
			}
			expect(() => crashHook({ JABBU_TEST_HOOKS: "1", JABBU_TEST_CRASH_AT: "apply_after_nothing" }, never)).toThrow(
				"unknown crash point apply_after_nothing",
			);
		});
	});
});
