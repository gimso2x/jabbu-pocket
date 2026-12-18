import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileSink } from "bun";
import {
	HEAVY_RUN_HELD_ENV,
	type HeavyRunPaths,
	type HeavyRunState,
	heavyRunLabel,
	heavyRunPaths,
	markHeavyRunRunning,
	readHeavyRunStates,
	writeHeavyRunState,
} from "../src/heavy-run";
import { isFullTestArgv } from "../src/lanes/full-test";
import { createTaskHostOps } from "../src/lanes/host";
import type { ProcessRunner } from "../src/omp/process-runner-types";

const FULL = [
	["bun", "test"],
	["bun", "test", "test/"],
	["bun", "test", "test"],
	["bun", "test", "./test"],
	["bun", "run", "test"],
	["bun", "test", "--parallel=3"],
];
const NOT_FULL = [
	["bun", "test", "test/x.test.ts"],
	["bun", "test", "x.test"],
	["bun", "run", "check"],
	["bun", "x", "tsc"],
	["sh", "-c", "bun test"],
];

describe("isFullTestArgv", () => {
	test("whole-suite spellings", () => {
		for (const argv of FULL) expect(isFullTestArgv(argv)).toBe(true);
		expect(isFullTestArgv(["bun", "test", "--timeout", "5000"])).toBe(true);
		expect(isFullTestArgv(["bun", "test", "-t", "name", "test/"])).toBe(true);
	});
	test("file arguments and other commands are not", () => {
		for (const argv of NOT_FULL) expect(isFullTestArgv(argv)).toBe(false);
		expect(isFullTestArgv(["bun", "test", "--timeout", "5000", "test/x.test.ts"])).toBe(false);
	});
});

describe("runCheck queues whole-suite runs on heavy-run", () => {
	let dir: string;
	let calls: string[][];
	const run: ProcessRunner = async (cmd) => {
		calls.push(cmd);
		return { code: 0, stdout: "", timedOut: false };
	};

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-hr-check-")));
		calls = [];
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function withRunner(): void {
		mkdirSync(join(dir, "scripts"));
		writeFileSync(join(dir, "scripts", "heavy-run"), "#!/bin/sh\n");
		chmodSync(join(dir, "scripts", "heavy-run"), 0o755);
	}

	test("the runner goes in front of bun test, bun test test/ and bun run test, with the timeout plus 60 s", async () => {
		withRunner();
		const ops = createTaskHostOps({ run });
		for (const argv of [
			["bun", "test"],
			["bun", "test", "test/"],
			["bun", "test", "test"],
			["bun", "test", "./test"],
			["bun", "run", "test"],
		])
			await ops.runCheck({ worktree: dir, argv, timeoutMs: 900_000 });
		expect(calls).toEqual([
			["scripts/heavy-run", "--max-wait", "960", "--", "bun", "test"],
			["scripts/heavy-run", "--max-wait", "960", "--", "bun", "test", "test/"],
			["scripts/heavy-run", "--max-wait", "960", "--", "bun", "test", "test"],
			["scripts/heavy-run", "--max-wait", "960", "--", "bun", "test", "./test"],
			["scripts/heavy-run", "--max-wait", "960", "--", "bun", "run", "test"],
		]);
	});

	test("a file test and bun run check run as they are", async () => {
		withRunner();
		const ops = createTaskHostOps({ run });
		for (const argv of [
			["bun", "test", "test/x.test.ts"],
			["bun", "run", "check"],
		])
			await ops.runCheck({ worktree: dir, argv, timeoutMs: 900_000 });
		expect(calls).toEqual([
			["bun", "test", "test/x.test.ts"],
			["bun", "run", "check"],
		]);
	});

	test("a worktree without the runner (another repository, an old commit) runs the argv as it is", async () => {
		const ops = createTaskHostOps({ run });
		await ops.runCheck({ worktree: dir, argv: ["bun", "test"], timeoutMs: 900_000 });
		expect(calls).toEqual([["bun", "test"]]);
	});

	test("over ssh the line picks the runner on the remote worktree, else the bare argv; a file test stays bare", async () => {
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		await ops.runCheck({ worktree: "/r/wt", argv: ["bun", "test"], timeoutMs: 120_000 });
		await ops.runCheck({ worktree: "/r/wt", argv: ["bun", "test", "a.test.ts"], timeoutMs: 120_000 });
		const line = (cmd: string[]): string => cmd.slice(cmd.indexOf("wsl") + 1).join(" ");
		expect(line(calls[0] as string[])).toContain(
			"if [ -x scripts/heavy-run ]; then 'scripts/heavy-run' '--max-wait' '180' '--' 'bun' 'test' ; else 'bun' 'test' ; fi",
		);
		expect(line(calls[1] as string[])).not.toContain("heavy-run");
	});
});

describe("heavy-run", () => {
	const RUNNER = join(import.meta.dir, "..", "scripts", "heavy-run");
	const DEADLINE_MS = 20_000;
	/** Per-test budget of the tests that spawn runners: up to six bun starts plus flock, slow on a loaded CI runner. */
	const RUN_TEST_MS = DEADLINE_MS + 10_000;

	let home: string;
	let paths: HeavyRunPaths;
	const running: Array<Bun.Subprocess> = [];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "heavy-run-test-"));
		paths = heavyRunPaths(0, { JABBU_HEAVY_RUN_DIR: home });
	});

	afterEach(() => {
		for (const proc of running.splice(0)) proc.kill("SIGKILL");
		rmSync(home, { recursive: true, force: true });
	});

	function env(extra: Record<string, string> = {}): Record<string, string> {
		const base = { ...process.env, JABBU_HEAVY_RUN_DIR: home } as Record<string, string>;
		delete base[HEAVY_RUN_HELD_ENV];
		return { ...base, ...extra };
	}

	function runner(args: string[], extra: Record<string, string> = {}) {
		const proc = Bun.spawn([RUNNER, ...args], { env: env(extra), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		running.push(proc);
		return proc;
	}

	/** Resolves when `ready()` holds, re-checked on every change in the state directory; fails after the deadline. */
	async function untilState(ready: () => boolean): Promise<void> {
		mkdirSync(paths.states, { recursive: true });
		if (ready()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		const watcher = watch(paths.states, () => {
			if (ready()) resolve();
		});
		// sleep-ok: upper bound of an event wait (fs.watch), not a fixed delay
		const timer = setTimeout(() => resolve(), DEADLINE_MS);
		await promise;
		clearTimeout(timer);
		watcher.close();
		if (!ready()) throw new Error("timed out waiting for the state directory");
	}

	/** Fields of `/proc/<pid>/stat` after the command name: state, ppid, pgrp. */
	const procStat = (pid: number): string[] => {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	};

	const stateOf = (pid: number): HeavyRunState | undefined => readHeavyRunStates(paths).find((s) => s.pid === pid);

	/** Reads `stream` until `needle` shows up. */
	async function readUntil(stream: ReadableStream<Uint8Array>, needle: string): Promise<string> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let text = "";
		try {
			while (!text.includes(needle)) {
				const { value, done } = await reader.read();
				if (done) break;
				text += decoder.decode(value);
			}
		} finally {
			reader.releaseLock();
		}
		return text;
	}

	// A command that reports it started, then holds the lock until a line arrives on stdin.
	const HOLD = ["sh", "-c", "echo started; read line; echo released"];

	describe("heavy-run: serialising", () => {
		test(
			"the second run waits (waiting → running) until the first ends",
			async () => {
				const first = runner(["--", ...HOLD]);
				expect(await readUntil(first.stdout as ReadableStream<Uint8Array>, "started")).toContain("started");
				expect(stateOf(first.pid)?.state).toBe("running");

				const second = runner(["--", "echo", "second-ran"]);
				await untilState(() => stateOf(second.pid)?.state === "waiting");
				expect(stateOf(first.pid)?.state).toBe("running");

				(first.stdin as FileSink).write("go\n");
				(first.stdin as FileSink).end();
				expect(await first.exited).toBe(0);
				expect(await second.exited).toBe(0);
				expect(await new Response(second.stdout as ReadableStream).text()).toContain("second-ran");
				expect(readHeavyRunStates(paths)).toEqual([]);
			},
			RUN_TEST_MS,
		);

		test(
			"the waiting run starts after the running one's process group is kill -9'd",
			async () => {
				const first = runner(["--", "sh", "-c", "echo started; exec sleep 60"]);
				await readUntil(first.stdout as ReadableStream<Uint8Array>, "started");
				const locked = stateOf(first.pid)?.lockedPid;
				expect(locked).toBeGreaterThan(0);
				const pgid = Number(procStat(locked as number)[2]);
				expect(pgid).not.toBe(process.pid);
				const second = runner(["--", "echo", "after-kill"]);
				await untilState(() => stateOf(second.pid)?.state === "waiting");

				process.kill(-pgid, "SIGKILL");
				expect(await second.exited).toBe(0);
				expect(await new Response(second.stdout as ReadableStream).text()).toContain("after-kill");
			},
			RUN_TEST_MS,
		);
	});

	describe("heavy-run: exit codes and re-entry", () => {
		test(
			"the command's exit code is passed on",
			async () => {
				const proc = runner(["--", "sh", "-c", "exit 7"]);
				expect(await proc.exited).toBe(7);
			},
			RUN_TEST_MS,
		);

		test(
			"a run that waits past --max-wait exits 75 with heavy-run: busy",
			async () => {
				const first = runner(["--", ...HOLD]);
				await readUntil(first.stdout as ReadableStream<Uint8Array>, "started");
				const second = runner(["--max-wait", "0.1", "--", "echo", "never"]);
				expect(await second.exited).toBe(75);
				const err = await new Response(second.stderr as ReadableStream).text();
				expect(err).toContain("heavy-run: busy");
				expect(await new Response(second.stdout as ReadableStream).text()).not.toContain("never");
				expect(readHeavyRunStates(paths).map((s) => s.pid)).toEqual([first.pid]);
			},
			RUN_TEST_MS,
		);

		test(
			"HEAVY_RUN_HELD with the same lock path runs at once while the lock is taken",
			async () => {
				const first = runner(["--", ...HOLD]);
				await readUntil(first.stdout as ReadableStream<Uint8Array>, "started");
				const nested = runner(["--max-wait", "1", "--", "echo", "nested-ran"], { [HEAVY_RUN_HELD_ENV]: paths.lock });
				expect(await nested.exited).toBe(0);
				expect(await new Response(nested.stdout as ReadableStream).text()).toContain("nested-ran");
			},
			RUN_TEST_MS,
		);

		test(
			"heavy-run → heavy-run (the nested call inherits the held lock) does not deadlock",
			async () => {
				const proc = runner(["--max-wait", "5", "--", RUNNER, "--max-wait", "1", "--", "echo", "inner-ran"]);
				expect(await proc.exited).toBe(0);
				expect(await new Response(proc.stdout as ReadableStream).text()).toContain("inner-ran");
			},
			RUN_TEST_MS,
		);
	});

	describe("heavy-run: stale state files", () => {
		const fake = (pid: number): HeavyRunState => ({
			pid,
			cwd: "/x",
			argv: ["bun", "test"],
			label: "jabbu-t-x",
			state: "waiting",
			since: 1,
		});

		test("a state file of a pid that does not exist is ignored and deleted", () => {
			const dead = 2 ** 22 + 12345;
			writeHeavyRunState(paths, fake(dead));
			expect(readHeavyRunStates(paths)).toEqual([]);
			expect(() => readFileSync(join(paths.states, `${dead}.json`))).toThrow();
		});

		test("a state file of a zombie pid is ignored and deleted", async () => {
			// The parent forks a child that exits at once and never waits for it: a zombie.
			const parent = Bun.spawn(
				["python3", "-c", "import os,time\np=os.fork()\nif p==0: os._exit(0)\nprint(p,flush=True)\ntime.sleep(60)"],
				{ stdout: "pipe" },
			);
			running.push(parent);
			const zombie = Number((await readUntil(parent.stdout as ReadableStream<Uint8Array>, "\n")).trim());
			const isZombie = (): boolean => {
				const stat = readFileSync(`/proc/${zombie}/stat`, "utf8");
				return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
			};
			const deadline = Date.now() + DEADLINE_MS;
			while (!isZombie()) {
				if (Date.now() > deadline) throw new Error("child never became a zombie");
				await new Promise((resolve) => setImmediate(resolve));
			}
			writeHeavyRunState(paths, fake(zombie));
			writeHeavyRunState(paths, fake(parent.pid));
			expect(readHeavyRunStates(paths).map((s) => s.pid)).toEqual([parent.pid]);
			expect(() => readFileSync(join(paths.states, `${zombie}.json`))).toThrow();
		});

		test("a running state is judged by lockedPid, a waiting one by pid", () => {
			const dead = 2 ** 22 + 12345;
			// Outer runner gone, locked entry alive (this process): still running. Outer alive, locked entry gone: stale.
			writeHeavyRunState(paths, { ...fake(dead), state: "running", lockedPid: process.pid });
			writeHeavyRunState(paths, { ...fake(process.pid), state: "running", lockedPid: dead });
			expect(readHeavyRunStates(paths).map((s) => s.pid)).toEqual([dead]);
		});

		test("a half-written or foreign file in the state directory is skipped, not fatal", () => {
			mkdirSync(paths.states, { recursive: true });
			writeFileSync(join(paths.states, "1.json"), "{not json");
			writeFileSync(join(paths.states, "note.txt"), "x");
			expect(readHeavyRunStates(paths)).toEqual([]);
		});
	});

	describe("heavy-run: mark running", () => {
		test("a valid waiting state becomes running with the locked pid and the new time", () => {
			// A live pid throughout: readHeavyRunStates reaps the file when the recorded process is gone.
			const me = process.pid;
			writeHeavyRunState(paths, { pid: me, cwd: "/x", argv: ["bun", "test"], label: "l", state: "waiting", since: 1 });
			markHeavyRunRunning(join(paths.states, `${me}.json`), me, 2);
			expect(readHeavyRunStates(paths)).toEqual([
				{ pid: me, cwd: "/x", argv: ["bun", "test"], label: "l", state: "running", since: 2, lockedPid: me },
			]);
		});

		test("a corrupt or missing state file is skipped, not thrown (a348: the locked run must still start)", () => {
			mkdirSync(paths.states, { recursive: true });
			const file = join(paths.states, "124.json");
			writeFileSync(file, "{잘린 json");
			expect(() => markHeavyRunRunning(file, 999, 2)).not.toThrow();
			expect(readFileSync(file, "utf8")).toBe("{잘린 json");
			expect(() => markHeavyRunRunning(join(paths.states, "nope.json"), 999, 2)).not.toThrow();
		});
	});

	describe("heavy-run: label", () => {
		test("the worktree name under /work/, else the last segment", () => {
			expect(heavyRunLabel("/srv/work/jabbu-t-20261119-07/src")).toBe("jabbu-t-20261119-07");
			expect(heavyRunLabel("/srv/checkout")).toBe("checkout");
		});
	});
});
