import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonTaskLanding } from "../src/daemon/daemon-task-land";
import { SWEEP_WORKER_TIMEOUT_MS } from "../src/daemon/daemon-task-resume";
import { realProcessRunner } from "../src/dispatch/process-runner";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import { acceptanceItems, docsDirOf, renderProgress, renderSpec } from "../src/tasks/docs";
import type { TaskRow } from "../src/tasks/ledger";
import { discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";

const CHANNEL = "111111111111111111";
const THREAD = "222222222222222222";
const GATED_HOST = "gated";

/** A Discord transport that knows the task's server channel and its thread. */
function threadTransport(): WaitingDiscordTransport {
	const discord = new WaitingDiscordTransport();
	discord.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	discord.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
	return discord;
}

interface Rig {
	daemon: Daemon;
	lines: string[];
	transport: WaitingDiscordTransport;
	repo: string;
	/** Moves the daemon's clock forward without waiting. */
	advance(ms: number): void;
	/** A wall-clock step with no monotonic time passing (an NTP/VM jump). */
	jumpWall(ms: number): void;
	/** Resolves once `done()` holds, re-checked at every daemon log line and probe gate (bounded, no polling). */
	until(done: () => boolean, timeoutMs?: number): Promise<void>;
	/** How many gated worker-status probes are waiting at the gate right now (cumulative). */
	probeWaits: () => number;
	/** Lets the next gated probe through (waits until one is waiting). */
	releaseProbe(): Promise<void>;
	/** Sets whether the ssh-omp worker-status probes block at the gate. */
	setGate(on: boolean): void;
	/** Seeds a task with real worktree and docs (an ssh-omp row sits on the `gated` host, whose ssh runs locally); complete docs run their `[check:]` job, incomplete docs never reach. */
	seed(acceptance: string[], complete: boolean, runtime?: "ssh-omp" | "headless"): TaskRow;
	/** Seeds a working task on a host that is not in `dispatchHosts` (removed after dispatch). */
	seedRemovedHost(): TaskRow;
	sweepDone(): number;
	checksDone(): number;
}

describe("daemon task sweep passes (r41 F2+F3)", () => {
	let home: TestHome;
	const repos: string[] = [];
	const daemons: Daemon[] = [];
	const worktrees: string[] = [];
	const sessions = new FakeSessionStore();

	beforeEach(() => {
		home = makeHome("jabbu-task-sweep-");
	});

	afterEach(async () => {
		for (const daemon of daemons.splice(0)) await daemon.stop();
		for (const worktree of worktrees.splice(0)) rmSync(worktree, { recursive: true, force: true });
		for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
		home.remove();
	});

	async function boot(taskSweepMs: number): Promise<Rig> {
		const lines: string[] = [];
		const checks = new Set<() => void>();
		const poke = () => {
			for (const check of [...checks]) check();
		};
		let skew = 0;
		let mono = 0;
		const clock = { now: () => Date.now() + skew, monoNow: () => mono };
		const transport = threadTransport();
		let gateProbes = false;
		let probeGate: PromiseWithResolvers<void> | null = null;
		let probeWaits = 0;
		let probeReleases = 0;
		const daemon = testDaemon({
			// The `gated` host is this machine: its ssh commands run locally, except the ssh-omp worker-status probe,
			// which is the sweep's async seam (held at the gate while `gateProbes` is on). As ssh does, the words after
			// the target are joined into one line for the remote shell.
			hostRun: async (cmd, opts) => {
				const remote = cmd.slice(cmd.indexOf("--") + 2).join(" ");
				if (remote.includes("HAS_SESS")) {
					if (gateProbes) {
						probeWaits += 1;
						const gate = Promise.withResolvers<void>();
						probeGate = gate;
						poke();
						await gate.promise;
					}
					return { code: 0, stdout: "working\nyes\n", timedOut: false };
				}
				return realProcessRunner(["bash", "-c", remote], opts);
			},
			config: { ...home.config, dispatchHosts: { [GATED_HOST]: { ssh: GATED_HOST } } },
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					poke();
				},
				clock,
				redact,
			}),
			bootId: "boot-task-sweep",
			taskSweepMs,
			gateSweepMs: 0,
			pendingRetryMs: 0,
			stopDrainMs: 250,
			sweepMs: 3_600_000, // sweeps are driven by the test
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemons.push(daemon);
		await daemon.start();
		const repo = makeRepo(repos);
		git(repo, "config", "user.name", "jabbu fixture");
		git(repo, "config", "user.email", "fixture@jabbu.invalid");
		const rig: Rig = {
			daemon,
			lines,
			transport,
			repo,
			advance: (ms) => {
				skew += ms;
				mono += ms;
			},
			jumpWall: (ms) => {
				skew += ms;
			},
			until(done, timeoutMs = 10_000) {
				const { promise, resolve, reject } = Promise.withResolvers<void>();
				const check = () => {
					if (!done()) return;
					clearTimeout(timer);
					checks.delete(check);
					resolve();
				};
				// sleep-ok: failure deadline only; `check` resolves on the awaited state and clears it
				const timer = setTimeout(() => {
					checks.delete(check);
					reject(new Error(`timed out; log so far:\n${lines.join("\n")}`));
				}, timeoutMs);
				checks.add(check);
				check();
				return promise;
			},
			probeWaits: () => probeWaits,
			async releaseProbe() {
				await rig.until(() => probeWaits > probeReleases);
				probeReleases += 1;
				const gate = probeGate;
				probeGate = null;
				gate?.resolve();
			},
			setGate: (on) => {
				gateProbes = on;
			},
			seed(acceptance, complete, runtime = "ssh-omp") {
				const tasks = daemon.store.tasks;
				const registered = tasks.register({
					title: "스윕 테스트",
					risk: "L2",
					originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
					threadRef: `${CHANNEL}:${THREAD}`,
					host: runtime === "headless" ? null : GATED_HOST,
					repo,
					acceptance: acceptanceItems(acceptance),
					runtime,
				});
				const { worktree, branch, taskId } = registered;
				worktrees.push(worktree);
				git(repo, "worktree", "add", "-q", "-b", branch, worktree, "main");
				tasks.setBaseSha(taskId, git(worktree, "rev-parse", "HEAD"));
				const docs = docsDirOf(registered);
				mkdirSync(docs, { recursive: true });
				const meta = {
					taskId,
					hostLabel: "local",
					repo,
					worktree,
					branch,
					agent: registered.agent,
					threadLink: "x",
					registeredAt: Date.now(),
					timezone: "Asia/Seoul",
				};
				const spec = renderSpec(
					meta,
					{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo },
					registered.acceptance,
				);
				writeFileSync(join(docs, "spec.md"), complete ? spec.replaceAll("- [ ] AC-", "- [x] AC-") : spec);
				writeFileSync(join(docs, "PROGRESS.md"), renderProgress(taskId, Date.now(), "Asia/Seoul"));
				writeFileSync(
					join(docs, "outcome.md"),
					complete
						? `# ${taskId} Outcome 증거\n## 요약\n바뀌었습니다.\n## AC-1\n- test: sleep → 5s elapsed\n`
						: `# ${taskId} Outcome 증거\n## 요약\n바뀌었습니다.\n`,
				);
				git(worktree, "add", "docs");
				git(worktree, "commit", "-q", "-m", "docs: evidence");
				return tasks.require(taskId);
			},
			seedRemovedHost() {
				const tasks = daemon.store.tasks;
				const registered = tasks.register({
					title: "사라진 호스트 작업",
					risk: "L2",
					originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
					threadRef: `${CHANNEL}:${THREAD}`,
					host: "node2",
					repo,
					acceptance: acceptanceItems(["하나"]),
					runtime: "ssh-omp",
				});
				return tasks.require(registered.taskId);
			},
			sweepDone: () => lines.filter((line) => line.includes("task_sweep_done")).length,
			checksDone: () => lines.filter((line) => line.includes("task_checks_done")).length,
		};
		return rig;
	}

	test("F2: a sweep that keeps being woken stops re-passing after 2 immediate re-passes", async () => {
		const rig = await boot(0);
		// G: incomplete docs, so every pass blocks on its ssh-omp worker-status probe while the gate holds.
		rig.seed(["하나"], false);
		// Each job's check runs until the test writes its release file, so the jobs finish one at a time on cue.
		const releases = join(home.dir, "check-releases");
		mkdirSync(releases);
		const release = (index: number): void => writeFileSync(join(releases, String(index)), "");
		const jobs = Array.from({ length: 5 }, (_, index) => {
			const argv = ["sh", "-c", `until test -e ${join(releases, String(index))}; do sleep 0.01; done`];
			return rig.seed([`하나 [check: command ${JSON.stringify(argv)}]`], true, "headless");
		});
		// Sweep 1 queues all five jobs (serial); the gate is off so it completes at once.
		await rig.daemon.sweepTasks();
		expect(rig.sweepDone()).toBe(1);
		rig.setGate(true);
		const sweep2 = rig.daemon.sweepTasks();
		try {
			// Each job completion wakes a re-pass; the gate holds the next pass at G until the test lets it through.
			for (let k = 1; k <= 3; k += 1) {
				release(k - 1);
				await rig.until(() => rig.checksDone() >= k);
				await rig.releaseProbe();
			}
			// The cap (2 re-passes) is reached: this call returns while the last two jobs are still running.
			await sweep2;
			expect(rig.sweepDone()).toBe(4); // sweep 1 + 3 passes of sweep 2
			for (const [index, job] of jobs.entries()) {
				const checks = rig.daemon.store.tasks.require(job.taskId).checks;
				if (index < 3) expect(checks).not.toBeNull();
				else expect(checks).toBeNull();
			}
		} finally {
			for (const index of jobs.keys()) release(index);
		}
	});

	test("F3: a no-op cadence tick while a sweep runs does not eat the next cadence", async () => {
		const rig = await boot(60_000);
		// G: incomplete docs, so every sweep blocks on its ssh-omp worker-status probe while the gate holds.
		rig.seed(["하나"], false);
		// Sweep 1 stamps the cadence at T0 (gate off, completes at once).
		await rig.daemon.sweepTasks();
		expect(rig.sweepDone()).toBe(1);
		rig.setGate(true);
		rig.advance(60_000);
		await rig.daemon.sweep(); // sweep S starts, blocks at G
		await rig.until(() => rig.probeWaits() > 0);
		rig.advance(60_000);
		await rig.daemon.sweep(); // no-op tick: a sweep is already running
		rig.advance(60_000);
		await rig.daemon.sweep(); // no-op tick again
		await rig.releaseProbe(); // sweep S ends
		await rig.until(() => rig.sweepDone() >= 2);
		// T0+180s, last stamp still T0+60s: a fresh sweep is due (old code stamped the no-op ticks instead).
		rig.setGate(false);
		await rig.daemon.sweep();
		await rig.until(() => rig.sweepDone() >= 3);
	}, 15_000);

	test("a remote task's sweep reads go through hostRun, never a bare ssh from PATH (no host lookup of `gated`)", async () => {
		const rig = await boot(60_000);
		rig.seed(["하나"], false);
		await rig.daemon.sweepTasks();
		expect(rig.sweepDone()).toBe(1);
		expect(rig.lines.filter((line) => line.includes("task_read_failed"))).toEqual([]);
	});

	test("r56 D-F3: a working task on a removed host is skipped once with one owner notice, not failed every sweep", async () => {
		const rig = await boot(60_000);
		const row = rig.seedRemovedHost();
		await rig.daemon.sweepTasks();

		expect(rig.lines.filter((line) => line.includes("task_sweep_failed"))).toHaveLength(0);
		expect(rig.lines.filter((line) => line.includes("task_agent_status_failed"))).toHaveLength(0);
		expect(rig.lines.filter((line) => line.includes("task_host_removed"))).toHaveLength(1);
		const notices = rig.transport.posts((text) => text.includes(row.taskId) && text.includes("node2"));
		expect(notices).toHaveLength(1);
		const kept = rig.daemon.store.tasks.require(row.taskId);
		expect(kept.status).toBe("working");
		expect("host-removed:node2" in kept.notices).toBe(true);

		// A second sweep stays quiet: no second log line, no second notice, still no failure.
		await rig.daemon.sweepTasks();
		expect(rig.lines.filter((line) => line.includes("task_host_removed"))).toHaveLength(1);
		expect(rig.transport.posts((text) => text.includes(row.taskId) && text.includes("node2"))).toHaveLength(1);
		expect(rig.lines.filter((line) => line.includes("task_sweep_failed"))).toHaveLength(0);
	}, 15_000);

	test("F4: a forward wall jump does not fire the task sweep early (r50 F4)", async () => {
		const rig = await boot(60_000);
		rig.seed(["하나"], false);
		// Sweep 1 stamps the cadence on mono time.
		rig.advance(60_000);
		await rig.daemon.sweep();
		await rig.until(() => rig.sweepDone() >= 1);
		const done = rig.sweepDone();
		// A +2h wall step with no monotonic time passing: the throttle holds.
		rig.jumpWall(2 * 3_600_000);
		await rig.daemon.sweep();
		await Bun.sleep(100); // sleep-ok: a wrongly-started task sweep logs task_sweep_done asynchronously; the wait lets it surface
		expect(rig.sweepDone()).toBe(done);
		// Genuine monotonic time passing fires the next pass.
		rig.advance(60_000);
		await rig.daemon.sweep();
		await rig.until(() => rig.sweepDone() > done);
	}, 15_000);
});

/** `closeTaskAgent` with a removed dispatch host: the guard, not the throw. */
describe("closeTaskAgent", () => {
	const row = (host: string | null, runtime: TaskRow["runtime"] = "ssh-omp") =>
		({ taskId: "T-1", host, agent: "t-1", runtime, status: "done" }) as unknown as TaskRow;
	const landing = (config: Record<string, unknown>, run?: ProcessRunner) =>
		new DaemonTaskLanding({
			options: { config, ...(run === undefined ? {} : { hostRun: run }) },
			log: { info: () => undefined, warn: () => undefined, error: () => undefined },
		} as unknown as DaemonContext);

	test("a removed host is skipped, not thrown (afterDone never throws)", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 0, stdout: "inactive\n", timedOut: false };
		};
		const closed = await landing({ dispatchHosts: {} }, run).closeTaskAgent(row("gone-host"));
		expect(closed).toBeUndefined();
		expect(calls).toEqual([]); // no records commit, no close call: the guard runs first
	});

	test("a removed host is skipped for a headless row too: the records commit below the guard throws for it", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 0, stdout: "inactive\n", timedOut: false };
		};
		const closed = await landing({ dispatchHosts: {} }, run).closeTaskAgent(row("gone-host", "headless"));
		expect(closed).toBeUndefined();
		expect(calls).toEqual([]); // no records commit, no close call: the guard runs first
	});

	test("a configured host still closes over ssh; a legacy herdr row is skipped", async () => {
		const calls: string[][] = [];
		const timeouts: Array<number | undefined> = [];
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push(cmd);
			timeouts.push(opts?.timeoutMs);
			return { code: 0, stdout: "inactive\n", timedOut: false };
		};
		const kept = await landing(
			{ dispatchHosts: { box1: { ssh: "box1" } }, homeDir: "/tmp", workspaceDir: "/tmp" },
			run,
		).closeTaskAgent(row("box1"));
		expect(kept).toBeUndefined();
		expect(calls.some((cmd) => cmd.includes("box1"))).toBe(true);
		expect(timeouts).toEqual([SWEEP_WORKER_TIMEOUT_MS]); // the close's ssh call, not a 120 s default
		const local = await landing({ dispatchHosts: {} }, run).closeTaskAgent(row(null, "herdr"));
		expect(local).toBeUndefined();
	});
});
