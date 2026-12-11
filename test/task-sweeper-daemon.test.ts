import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { previewLine } from "../src/core/preview-line";
import type { Daemon } from "../src/daemon/daemon";
import { SWEEP_HERDR_TIMEOUT_MS } from "../src/daemon/daemon-task-resume";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { setLocalHerdrBin } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { HERDR_PROMPT_PREVIEW_CHARS } from "../src/store/db";
import {
	acceptanceItems,
	docsDirOf,
	renderContext,
	renderOutcome,
	renderProgress,
	renderSpec,
} from "../src/tasks/docs";
import type { TaskRow } from "../src/tasks/ledger";
import { STALE_REMIND_MS } from "../src/tasks/sweeper";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { killSpawned, runMain } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { CH, inThread, T1, tempDir, textOf } from "./helpers/task-sweeper-harness";

describe("daemon: sweep, IPC and CLI on a real local worktree", () => {
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let worktreeRoot: string;
	/** Every argv the daemon handed to herdr (and its timeout), and the agents its fake `agent list` reports (idle). */
	let herdrCalls: string[][];
	let herdrTimeouts: Array<number | undefined>;
	let herdrAgents: string[];
	/** Added to the real time the daemon sees: moves a test past the staleness thresholds. */
	let skew = 0;
	const clock = { now: () => Date.now() + skew };

	/** Starts the daemon on the test's transport and clock; it sweeps only when a test asks. */
	async function start(over: Pick<DaemonOptions, "herdrRun" | "config">): Promise<void> {
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			...over,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	}

	beforeEach(async () => {
		skew = 0;
		home = makeHome("jabbu-task-daemon-");
		transport = new WaitingDiscordTransport();
		worktreeRoot = tempDir("jabbu-task-wt-");
		herdrCalls = [];
		herdrTimeouts = [];
		herdrAgents = [];
		await start({
			herdrRun: async (cmd, opts) => {
				herdrCalls.push(cmd);
				herdrTimeouts.push(opts.timeoutMs);
				const agents = herdrAgents.map((name) => ({ name, pane_id: `p-${name}`, agent_status: "idle" }));
				return { code: 0, stdout: JSON.stringify({ result: { agents } }), timedOut: false };
			},
			config: { ...home.config, herdr: {} },
		});
	});

	afterEach(async () => {
		await daemon.stop();
		killSpawned();
		home.remove();
	});

	/** A git command that must succeed (the task worktree is a real one: the sweep reads its branch diff). */
	function git(cwd: string, ...args: string[]): void {
		const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}

	/** Registers a task whose worktree is what `startTask` leaves: a branch off main opened by the docs commit. */
	function registerWithDocs(done: boolean): TaskRow {
		const acceptance = acceptanceItems(["회전 테스트가 통과한다"]);
		const row = daemon.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: join(worktreeRoot, "repo"),
			acceptance,
		});
		herdrAgents.push(row.agent);
		mkdirSync(row.repo);
		git(row.repo, "init", "-q", "-b", "main");
		git(row.repo, "config", "user.name", "t");
		git(row.repo, "config", "user.email", "t@t");
		git(row.repo, "commit", "-q", "--allow-empty", "-m", "init");
		git(row.repo, "worktree", "add", "-q", "-b", row.branch, row.worktree);
		daemon.store.tasks.setBaseSha(
			row.taskId,
			Bun.spawnSync(["git", "-C", row.worktree, "rev-parse", "HEAD"]).stdout.toString().trim(),
		);
		const dir = docsDirOf(row);
		mkdirSync(dir, { recursive: true });
		const meta = {
			taskId: row.taskId,
			hostLabel: "local",
			repo: row.repo,
			worktree: row.worktree,
			branch: row.branch,
			agent: row.agent,
			threadLink: "x",
			registeredAt: row.createdAt,
			timezone: "Asia/Seoul",
		};
		const spec = {
			title: "t",
			risk: "L1" as const,
			goal: "g",
			scope: [],
			exclusions: [],
			acceptance: [],
			repo: row.repo,
		};
		const specText = renderSpec(meta, spec, acceptance);
		writeFileSync(join(dir, "spec.md"), done ? specText.replace("- [ ]", "- [x]") : specText);
		writeFileSync(join(dir, "PROGRESS.md"), renderProgress(row.taskId, Date.now(), "Asia/Seoul"));
		writeFileSync(
			join(dir, "outcome.md"),
			done ? `${renderOutcome(row.taskId)}## AC-1\n- test: bun test → 5 pass\n` : renderOutcome(row.taskId),
		);
		writeFileSync(join(dir, "context.md"), renderContext(meta, { ...spec, acceptance: ["x"] }, "원문"));
		git(row.worktree, "add", "--", `docs/tasks/${row.taskId}`);
		git(row.worktree, "commit", "-q", "-m", `docs(task): ${row.taskId} 4문서`);
		return row;
	}

	test("sweepTasks: nothing while incomplete; once complete exactly one notice and 🔍, then silence", async () => {
		const row = registerWithDocs(false);
		await daemon.sweepTasks();
		// The only platform call is the thread's state word reading the thread name.
		expect(transport.calls).toEqual([{ method: "getChannel", channelId: T1 }]);
		expect(herdrCalls).toContainEqual(["herdr", "agent", "list"]);
		expect(daemon.store.tasks.require(row.taskId).status).toBe("working");

		const dir = docsDirOf(row);
		const spec = join(dir, "spec.md");
		writeFileSync(spec, (await Bun.file(spec).text()).replace("- [ ]", "- [x]"));
		writeFileSync(join(dir, "outcome.md"), `${renderOutcome(row.taskId)}## AC-1\n- test: bun test → 5 pass\n`);
		await daemon.sweepTasks();
		expect(transport.posts((t) => t.includes("Outcome 도달"))).toHaveLength(1);
		expect(transport.posts()[0]).toMatchObject(inThread(T1));
		expect(transport.calls.filter((c) => c.method === "addReaction")).toMatchObject([
			{ channelId: CH, messageId: T1, emoji: "🔍" },
		]);
		expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
		const count = transport.calls.length;
		await daemon.sweepTasks();
		expect(transport.calls).toHaveLength(count);
	});

	test("the sweep bounds its herdr calls at 20s (a wedged herdr stalls one row, not the sweep)", async () => {
		registerWithDocs(false);
		const before = herdrTimeouts.length;
		await daemon.sweepTasks();
		const during = herdrTimeouts.slice(before);
		expect(during.length).toBeGreaterThan(0);
		expect(during.every((timeoutMs) => timeoutMs === SWEEP_HERDR_TIMEOUT_MS)).toBe(true);
		expect(SWEEP_HERDR_TIMEOUT_MS).toBe(20_000);
	});

	test("with herdrBoard.url the daemon's Outcome card links the dashboard diff view of the task", async () => {
		await daemon.stop();
		await start({
			herdrRun: async () => ({ code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false }),
			config: { ...home.config, herdr: {}, herdrBoard: { url: "https://board.test/", api: "http://127.0.0.1:9" } },
		});
		const row = registerWithDocs(true);
		await daemon.sweepTasks();
		const [card] = transport.posts((t) => t.includes("Outcome 도달"));
		expect(textOf(card)).toContain(`변경 보기: https://board.test/?diff=task%3A${row.taskId}`);
	});

	test("AC-5: a stale task's reminder that herdr took is kept as a remind prompt of its agent", async () => {
		const row = registerWithDocs(false);
		skew = STALE_REMIND_MS + 60_000;
		await daemon.sweepTasks();
		const sent = herdrCalls.find((cmd) => cmd[1] === "agent" && cmd[2] === "prompt" && cmd[3] === row.agent)?.[4];
		expect(sent).toBeString();
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			const rows = db.query("SELECT host, agent, kind, preview, origin_key AS originKey FROM herdr_prompts").all();
			expect(rows).toEqual([
				{
					host: "",
					agent: row.agent,
					kind: "remind",
					preview: previewLine(sent ?? "", undefined, HERDR_PROMPT_PREVIEW_CHARS),
					originKey: `discord/ch/${CH}`,
				},
			]);
		} finally {
			db.close();
		}
	});

	test("jabbu-pocket tasks check goes through the daemon; close is human-only and flips the reaction to ✅", async () => {
		const row = registerWithDocs(true);
		const checked = await runMain(home.dir, ["tasks", "check", row.taskId]);
		expect(checked.code).toBe(0);
		const body = JSON.parse(checked.stdout) as { ok: boolean; status: string; actions: string[]; summary: string };
		expect(body).toMatchObject({ ok: true, status: "review", summary: expect.stringContaining("AC 1/1") });
		expect(body.actions).toEqual(["working → review, 🔍", "Outcome notice"]);
		expect(transport.posts((t) => t.includes("Outcome 도달"))).toHaveLength(1);

		const closed = await runMain(home.dir, ["tasks", "close", row.taskId, "--as", "done"]);
		expect(closed.code).toBe(0);
		expect(closed.stderr).toBe("");
		expect(daemon.store.tasks.require(row.taskId)).toMatchObject({ status: "done" });
		const last = transport.calls.filter((c) => c.method === "addReaction").at(-1);
		expect(last).toMatchObject({ channelId: CH, messageId: T1, emoji: "✅" });
	});
});

describe("daemon: herdr off (config without herdr)", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	const clock = { now: () => Date.now() };

	beforeEach(() => {
		home = makeHome("jabbu-herdr-off-");
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		setLocalHerdrBin(undefined);
		home.remove();
	});

	async function boot(config: ConstructorParameters<typeof Daemon>[0]["config"]) {
		const lines: string[] = [];
		const herdrCalls: string[][] = [];
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			herdrRun: async (cmd) => {
				herdrCalls.push(cmd);
				return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
			},
			config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			bootId: "boot-herdr-off",
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		return { lines, herdrCalls, daemon };
	}

	/** A working task in the thread `T1` whose repository is not on disk. */
	const registerWorking = (started: Daemon): TaskRow =>
		started.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: "/nonexistent/repo",
			acceptance: acceptanceItems(["x"]),
		});

	test("no TaskSweeper: sweeps never run; a working row at boot warns tasks_orphaned exactly once and stays", async () => {
		const first = await boot(home.config);
		expect(first.lines.filter((l) => l.includes("event=tasks_orphaned"))).toEqual([]);
		expect(first.lines.some((l) => l.includes("event=daemon_ready") && l.includes("herdr=off"))).toBe(true);
		const row = registerWorking(first.daemon);
		await first.daemon.stop();

		const second = await boot(home.config);
		await second.daemon.sweepTasks();
		await second.daemon.sweepTasks();
		expect(second.herdrCalls).toEqual([]);
		const orphaned = second.lines.filter((l) => l.includes("event=tasks_orphaned"));
		expect(orphaned).toHaveLength(1);
		expect(orphaned[0]).toContain("count=1");
		expect(second.daemon.store.tasks.require(row.taskId).status).toBe("working");
	});

	test("herdr on: the sweep asks herdr about the working row and daemon_ready says herdr=on", async () => {
		const first = await boot({ ...home.config, herdr: {} });
		expect(first.lines.some((l) => l.includes("event=daemon_ready") && l.includes("herdr=on"))).toBe(true);
		registerWorking(first.daemon);
		await first.daemon.sweepTasks();
		expect(first.herdrCalls.length).toBeGreaterThan(0);
		expect(first.lines.filter((l) => l.includes("event=tasks_orphaned"))).toEqual([]);
	});

	test("herdr health: on, each check asks the local herdr server and writes the stamp; off writes nothing", async () => {
		const off = await boot(home.config);
		await off.daemon.checkHerdrHealth();
		expect(off.herdrCalls).toEqual([]);
		expect(existsSync(join(home.dir, "herdr-health"))).toBe(false);
		await off.daemon.stop();

		const on = await boot({ ...home.config, herdr: {} });
		await on.daemon.checkHerdrHealth(); // the fake herdr prints no `status: running` line
		await on.daemon.checkHerdrHealth();
		expect(on.herdrCalls).toEqual([
			["herdr", "status", "server"],
			["herdr", "status", "server"],
		]);
		expect(readFileSync(join(home.dir, "herdr-health"), "utf8")).toMatch(/^ts=\S+ ok=0 fails=2 since=\S+ error=\S+\n$/);
		expect(on.lines.filter((l) => l.includes("event=herdr_health_failed"))).toHaveLength(2);
	});

	test("chat host tools: without herdr the dispatch tool still has taskSpec (headless workers), the same schema as herdr on", async () => {
		const off = await boot(home.config);
		const offTool = off.daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		expect(JSON.stringify(offTool?.parameters)).toContain("taskSpec");
		await off.daemon.stop();
		const on = await boot({ ...home.config, herdr: {} });
		const onTool = on.daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		expect(JSON.stringify(onTool?.parameters)).toBe(JSON.stringify(offTool?.parameters));
	});

	test("herdr.bin: the daemon's local herdr calls run that binary", async () => {
		const argvFile = join(home.dir, "herdr-argv");
		const bin = join(home.dir, "fake-herdr");
		writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${argvFile}'\necho '{"result":{"agents":[]}}'\n`, { mode: 0o755 });
		const { daemon: started } = await boot({ ...home.config, herdr: { bin } });
		const row = registerWorking(started);
		const tool = started.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		await tool?.execute({ mode: "worker", name: row.agent }, { signal: new AbortController().signal });
		expect(await Bun.file(argvFile).text()).toBe(`agent read ${row.agent}\n`);
	});
});
