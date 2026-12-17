// The orphan reaper (`src/ops/orphan-reaper.ts`): the omp RPC trees a dead daemon left behind are told by the
// `OMP_HOST_HOME` mark they carry, never by parentage. They get SIGTERM, and SIGKILL once the kill delay is over.
// The daemon's periodic sweep, the doctor's read-only check and the env mark they judge by follow the reaper's cases.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxProc, type ProcSource, type ProcStat, type SignalSender } from "../src/core/terminate-tree";
import type { DaemonContext } from "../src/daemon/daemon-context";
import {
	DaemonOrphanSweep,
	ORPHAN_KILL_AFTER_MS,
	ORPHAN_SWEEP_INTERVAL_MS,
	type OrphanSweepDeps,
	withHostMark,
} from "../src/daemon/daemon-orphan-sweep";
import { checkOrphanOmp } from "../src/daemon/doctor-orphan-check";
import { botRpcEnv } from "../src/daemon/run";
import { acquireLock, currentBootId, pidAlive } from "../src/lock";
import type { LogFields, Logger } from "../src/log";
import {
	findOrphans,
	HOST_HOME_MARK,
	linuxProcDetails,
	type OrphanInput,
	type OrphanPlan,
	type PendingSignal,
	type ProcDetails,
	type ReapContext,
	type ReapReport,
	reapOrphans,
} from "../src/ops/orphan-reaper";
import { FakeClock } from "./helpers/fake-clock";
import { within } from "./helpers/within";

/** This home's mark in the fake tables below. */
const HOME = "/home";
/** What the daemon spawns an omp RPC child with. */
const RPC = ["omp", "--mode", "rpc", "--no-title"];
/** What `process.kill` throws for a pid that is gone. */
const ESRCH = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });

/** One entry of the fake `/proc/<pid>/cmdline` and `/proc/<pid>/environ`. */
type Details = { argv?: string[]; env?: Record<string, string> };
/** A child `spawnReady` started. */
type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

/** `/proc` as a test lays it out; setting `table` anew changes what the same source answers (a pid dying, its number reused). */
function fakeProc(initial: ProcStat[]): ProcSource & { table: ProcStat[] } {
	const source: ProcSource & { table: ProcStat[] } = {
		table: initial,
		list: () => [...source.table],
		get: (pid) => source.table.find((row) => row.pid === pid),
	};
	return source;
}

/**
 * `/proc/<pid>/cmdline` and `/proc/<pid>/environ` as a test lays them out: a pid that is not in `table` reads
 * `undefined`. Counts what it was asked to read.
 */
function fakeDetails(table: Record<number, Details>): ProcDetails & { cmdlineCalls: number; environCalls: number } {
	const source: ProcDetails & { cmdlineCalls: number; environCalls: number } = {
		cmdlineCalls: 0,
		environCalls: 0,
		cmdline: (pid) => {
			source.cmdlineCalls++;
			return table[pid]?.argv;
		},
		environ: (pid) => {
			source.environCalls++;
			return table[pid]?.env;
		},
	};
	return source;
}

/** One process; its start time is `s<pid>` unless given (`s20-new` on pid 20 is another process on a reused pid). */
const stat = (pid: number, ppid: number, starttime = `s${pid}`): ProcStat => ({ pid, ppid, starttime });

/** An omp RPC child's entry carrying `home` as its mark; left out, its `environ` cannot be read. */
const rpc = (home?: string, argv: string[] = RPC): Details => ({
	argv,
	env: home === undefined ? undefined : { [HOST_HOME_MARK]: home },
});

/** `findOrphans` for this home, as every fake case calls it. */
const find = (input: Omit<OrphanInput, "homeMark">): OrphanPlan => findOrphans({ homeMark: HOME, ...input });

/** A `process.kill` stand-in noting each call as `[pid, signal]`; `fail` makes every signal to that pid throw `error`. */
function recorder(): {
	send: SignalSender;
	calls: Array<[pid: number, signal: NodeJS.Signals]>;
	fail: (pid: number, error: Error) => void;
} {
	const calls: Array<[pid: number, signal: NodeJS.Signals]> = [];
	const failures = new Map<number, Error>();
	return {
		send: (pid, signal) => {
			calls.push([pid, signal]);
			const error = failures.get(pid);
			if (error !== undefined) throw error;
		},
		calls,
		fail: (pid, error) => {
			failures.set(pid, error);
		},
	};
}

describe("the fake /proc", () => {
	test("① a marked omp RPC child that is the daemon's descendant is not a target", () => {
		const proc = fakeProc([stat(1, 0), stat(10, 1), stat(11, 10), stat(12, 11)]);
		const details = fakeDetails({ 11: rpc(HOME), 12: { argv: ["sh"], env: { [HOST_HOME_MARK]: HOME } } });
		expect(find({ daemonPid: 10, proc, details })).toEqual({ roots: [], members: [], unowned: 0, liveOwned: 1 });
	});

	test("② a marked process without `--mode rpc` (an interactive terminal window) is not a target, and its mark is not even read", () => {
		const proc = fakeProc([stat(1, 0), stat(10, 1), stat(30, 1)]);
		const details = fakeDetails({ 30: { argv: ["omp", "-p"], env: { [HOST_HOME_MARK]: HOME } } });
		expect(find({ daemonPid: 10, proc, details })).toEqual({ roots: [], members: [], unowned: 0, liveOwned: 0 });
		expect(details.environCalls).toBe(0);
	});

	test("③ another home's mark, or an environ that cannot be read, is never a target: both count as unowned", () => {
		const proc = fakeProc([stat(1, 0), stat(10, 1), stat(40, 1), stat(41, 1), stat(20, 1)]);
		const plan = find({ daemonPid: 10, proc, details: fakeDetails({ 40: rpc("/other"), 41: rpc(), 20: rpc(HOME) }) });
		expect(plan.roots.map((root) => root.pid)).toEqual([20]);
		expect(plan.members).toEqual([]);
		expect(plan.unowned).toBe(2);
		expect(plan.liveOwned).toBe(0);
	});

	test("④ a root and its children and grandchildren by `ppid` are all targets; `rpc-ui` is an omp RPC child too, `--mode=rpc` and `--mode print` are not", () => {
		const proc = fakeProc([stat(1, 0), stat(10, 1), stat(20, 1), stat(21, 20), stat(22, 21)]);
		const plan = find({ daemonPid: 10, proc, details: fakeDetails({ 20: rpc(HOME) }) });
		expect(plan.roots.map((root) => root.pid)).toEqual([20]);
		expect(plan.members.map((member) => member.pid)).toEqual([21, 22]);

		/** Every target of the same table (roots, then members) once pid 20's argv is `argv`. */
		const targets = (argv: string[]) => {
			const found = find({ daemonPid: 10, proc, details: fakeDetails({ 20: rpc(HOME, argv) }) });
			return [...found.roots, ...found.members].map((target) => target.pid);
		};
		expect(targets(["omp", "--mode", "rpc-ui"])).toEqual([20, 21, 22]);
		expect(targets(["omp", "--mode=rpc"])).toEqual([]);
		expect(targets(["omp", "--mode", "print"])).toEqual([]);
	});

	test("⑤ a reused pid (another start time) or a pid that is gone gets no signal: skipped, and nothing is left pending", () => {
		const proc = fakeProc([stat(1, 0), stat(10, 1), stat(20, 1, "s20")]);
		const plan = find({ daemonPid: 10, proc, details: fakeDetails({ 20: rpc(HOME) }) });
		expect(plan.roots.map((root) => root.pid)).toEqual([20]);
		const sent = recorder();
		const pending = new Map<number, PendingSignal>();

		proc.table = proc.table.map((row) => (row.pid === 20 ? { ...row, starttime: "s20-new" } : row));
		let report = reapOrphans(plan, { proc, send: sent.send, now: () => 0, pending }, ORPHAN_KILL_AFTER_MS);
		expect(sent.calls).toEqual([]);
		expect(report).toMatchObject({ termed: 0, killed: 0, skipped: 1 });
		expect(pending.size).toBe(0);

		proc.table = proc.table.filter((row) => row.pid !== 20);
		report = reapOrphans(plan, { proc, send: sent.send, now: () => 0, pending }, ORPHAN_KILL_AFTER_MS);
		expect(sent.calls).toEqual([]);
		expect(report.skipped).toBe(1);
		expect(pending.size).toBe(0);
	});

	test("⑥ SIGTERM first, SIGKILL only once the kill delay has passed: no second SIGTERM and nothing in between", () => {
		/** The plan `roots [20]`, `members [21, 22]`, all alive, on a clock at 1000, with what a sweep owns. */
		const setup = () => {
			const proc = fakeProc([stat(1, 0), stat(10, 1), stat(20, 1), stat(21, 20), stat(22, 21)]);
			const plan = find({ daemonPid: 10, proc, details: fakeDetails({ 20: rpc(HOME) }) });
			expect(plan.roots.map((root) => root.pid)).toEqual([20]);
			expect(plan.members.map((member) => member.pid)).toEqual([21, 22]);
			const sent = recorder();
			const clock = new FakeClock(1000);
			const ctx: ReapContext = { proc, send: sent.send, now: clock.now, pending: new Map() };
			const reap = (killAfterMs: number = ORPHAN_KILL_AFTER_MS): ReapReport => reapOrphans(plan, ctx, killAfterMs);
			return { proc, sent, clock, ctx, reap };
		};

		const run = setup();
		const first = run.reap();
		expect(run.sent.calls).toEqual([
			[20, "SIGTERM"],
			[21, "SIGTERM"],
			[22, "SIGTERM"],
		]);
		expect(first).toMatchObject({ roots: 1, members: 2, termed: 3, killed: 0, skipped: 0 });
		expect(first.signalled).toEqual([
			{ pid: 20, starttime: "s20", signal: "SIGTERM" },
			{ pid: 21, starttime: "s21", signal: "SIGTERM" },
			{ pid: 22, starttime: "s22", signal: "SIGTERM" },
		]);
		expect([...run.ctx.pending]).toEqual([
			[20, { starttime: "s20", termAt: 1000 }],
			[21, { starttime: "s21", termAt: 1000 }],
			[22, { starttime: "s22", termAt: 1000 }],
		]);

		// One millisecond short of the delay: neither wave.
		run.clock.advance(ORPHAN_KILL_AFTER_MS - 1);
		expect(run.reap()).toMatchObject({ termed: 0, killed: 0, skipped: 0 });
		expect(run.sent.calls).toHaveLength(3);
		expect(run.ctx.pending.size).toBe(3);

		run.clock.advance(1);
		expect(run.reap()).toMatchObject({ termed: 0, killed: 3, skipped: 0 });
		expect(run.sent.calls.slice(3)).toEqual([
			[20, "SIGKILL"],
			[21, "SIGKILL"],
			[22, "SIGKILL"],
		]);
		expect(run.ctx.pending.size).toBe(0);

		// A member gone in between: no SIGKILL for it, and its entry is dropped.
		const gone = setup();
		gone.reap();
		gone.proc.table = gone.proc.table.filter((row) => row.pid !== 22);
		gone.clock.advance(ORPHAN_KILL_AFTER_MS);
		expect(gone.reap()).toMatchObject({ termed: 0, killed: 2, skipped: 0 });
		expect(gone.sent.calls.slice(3)).toEqual([
			[20, "SIGKILL"],
			[21, "SIGKILL"],
		]);
		expect(gone.ctx.pending.size).toBe(0);

		// A SIGTERM `send` that throws: the others still get theirs, this one is skipped, the call does not throw.
		const failing = setup();
		failing.sent.fail(21, ESRCH);
		expect(failing.reap()).toMatchObject({ termed: 2, killed: 0, skipped: 1 });
		expect(failing.sent.calls.map(([pid]) => pid)).toEqual([20, 21, 22]);
		expect([...failing.ctx.pending.keys()]).toEqual([20, 22]);

		// A SIGKILL `send` that throws: skipped, and the entry is dropped all the same.
		const stuck = fakeProc([stat(1, 0), stat(20, 1)]);
		const sent = recorder();
		sent.fail(20, ESRCH);
		const pending = new Map<number, PendingSignal>([[20, { starttime: "s20", termAt: 1000 }]]);
		const report = reapOrphans(
			{ roots: [], members: [], unowned: 0, liveOwned: 0 },
			{ proc: stuck, send: sent.send, now: () => 1000 + ORPHAN_KILL_AFTER_MS, pending },
			ORPHAN_KILL_AFTER_MS,
		);
		expect(sent.calls).toEqual([[20, "SIGKILL"]]);
		expect(report).toMatchObject({ killed: 0, skipped: 1 });
		expect(pending.size).toBe(0);

		// An endless delay, as at boot: SIGTERM only, however far the clock goes, and the entries stay.
		const boot = setup();
		boot.reap(Number.POSITIVE_INFINITY);
		boot.clock.advance(24 * ORPHAN_KILL_AFTER_MS);
		boot.reap(Number.POSITIVE_INFINITY);
		expect(boot.sent.calls).toHaveLength(3);
		expect(boot.ctx.pending.size).toBe(3);
	});

	test("⑦ an empty process table: an empty plan with nothing read, no signal, and a pending entry whose pid is gone is dropped", () => {
		const proc = fakeProc([]);
		const details = fakeDetails({ 20: rpc(HOME) });
		const plan = find({ daemonPid: 10, proc, details });
		expect(plan).toEqual({ roots: [], members: [], unowned: 0, liveOwned: 0 });
		expect(details.cmdlineCalls).toBe(0);
		const sent = recorder();
		const pending = new Map<number, PendingSignal>([[20, { starttime: "s20", termAt: 0 }]]);
		const report = reapOrphans(plan, { proc, send: sent.send, now: () => 1_000_000, pending }, ORPHAN_KILL_AFTER_MS);
		expect(sent.calls).toEqual([]);
		expect(report).toMatchObject({ termed: 0, killed: 0, skipped: 0 });
		expect(pending.size).toBe(0);
	});

	test("⑧ the daemon itself and its ancestors are not targets, marked or not: they are the daemon's live own", () => {
		const proc = fakeProc([stat(1, 0), stat(10, 1), stat(20, 1)]);
		const plan = find({ daemonPid: 10, proc, details: fakeDetails({ 1: rpc(HOME), 10: rpc(HOME), 20: rpc(HOME) }) });
		expect(plan.roots.map((root) => root.pid)).toEqual([20]);
		expect(plan.members).toEqual([]);
		expect(plan.liveOwned).toBe(2);
		expect(plan.unowned).toBe(0);
	});
});

describe("linuxProcDetails", () => {
	test("this process's cmdline has no empty token and a first one, its environ has keys, and a pid that is not there reads undefined", () => {
		if (process.platform !== "linux") return;
		const argv = linuxProcDetails.cmdline(process.pid);
		expect(argv?.length).toBeGreaterThan(0);
		expect(argv?.[0]).not.toBe("");
		expect(argv?.includes("")).toBe(false);
		expect(Object.keys(linuxProcDetails.environ(process.pid) ?? {}).length).toBeGreaterThan(0);
		expect(linuxProcDetails.cmdline(99999999)).toBeUndefined();
		expect(linuxProcDetails.environ(99999999)).toBeUndefined();
	});
});

describe("the real /proc", () => {
	if (process.platform !== "linux") return;
	const root = mkdtempSync(join(tmpdir(), "jabbu-orphan-reaper-"));
	/** This home's mark: a path of this run alone, so no other omp on the host carries it. */
	const mark = join(root, "home");
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	/** What a sweep reads: the marked omp RPC processes that are not `daemonPid`'s, from the real `/proc`. */
	const orphansOf = (daemonPid: number) =>
		findOrphans({ homeMark: mark, daemonPid, proc: linuxProc, details: linuxProcDetails });

	/** Ends a child `spawnReady` started: closes what it reads on, kills it if still up, waits for its exit. */
	async function stop(child: Child | undefined): Promise<void> {
		if (child === undefined) return;
		child.stdin.end();
		// `signalCode` too: a child a signal ended keeps `exitCode` `null`, and its pid must not be signalled again.
		if (child.exitCode === null && child.signalCode === null) {
			try {
				process.kill(child.pid, "SIGKILL");
			} catch {
				// it ended in between
			}
		}
		await within(child.exited, 10_000, "child cleanup");
	}

	/**
	 * A `sh` named like an omp RPC child (`sh --mode rpc` in its argv) that runs `script`, which prints `READY` on
	 * its first line; `homeMark` is its `OMP_HOST_HOME`. Not this process's whole environment: that may carry one.
	 */
	async function spawnReady(script: string, homeMark?: string): Promise<Child> {
		const child = Bun.spawn(["sh", "-c", script, "sh", "--mode", "rpc"], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				...(homeMark === undefined ? {} : { OMP_HOST_HOME: homeMark }),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const reader = child.stdout.getReader();
		const decoder = new TextDecoder();
		const firstLine = (async () => {
			let text = "";
			while (!text.includes("\n")) {
				const { done, value } = await reader.read();
				if (done) break;
				text += decoder.decode(value, { stream: true });
			}
			return text.split("\n")[0] ?? "";
		})();
		try {
			expect(await within(firstLine, 10_000, "READY")).toBe("READY");
		} catch (error) {
			await stop(child);
			throw error;
		}
		return child;
	}

	test("only the marked child is terminated; the unmarked sibling stays", async () => {
		const script = "trap 'exit 7' TERM; echo READY; read _";
		let marked: Child | undefined;
		let sibling: Child | undefined;
		try {
			marked = await spawnReady(script, mark);
			sibling = await spawnReady(script);
			// The sibling is a leaf, neither the marked child's parent nor its ancestor: seen from its pid, the marked
			// child is an orphan.
			const plan = orphansOf(sibling.pid);
			expect(plan.roots.map((root) => root.pid)).toEqual([marked.pid]);
			expect(plan.members).toEqual([]);
			const report = reapOrphans(plan, { proc: linuxProc, now: () => 0, pending: new Map() }, ORPHAN_KILL_AFTER_MS);
			expect(report).toMatchObject({ termed: 1, killed: 0 });
			// 7 is the trap's exit: the SIGTERM is what ended it.
			expect(await within(marked.exited, 10_000, "the marked child's exit")).toBe(7);
			expect(sibling.exitCode).toBeNull();
		} finally {
			await stop(marked);
			await stop(sibling);
		}
	}, 20_000);

	test("a child ignoring SIGTERM is SIGKILLed by the second call", async () => {
		const script = "trap '' TERM; echo READY; read _";
		let child: Child | undefined;
		try {
			child = await spawnReady(script, mark);
			// No daemon at all, the pid `jabbu doctor` judges by: the only marked omp RPC process is the orphan.
			const daemonPid = -1;
			const pending = new Map<number, PendingSignal>();
			const first = reapOrphans(orphansOf(daemonPid), { proc: linuxProc, now: () => 0, pending }, ORPHAN_KILL_AFTER_MS);
			expect(first).toMatchObject({ termed: 1, killed: 0 });
			expect(child.exitCode).toBeNull(); // the SIGTERM changed nothing
			// Read afresh, as the next sweep does, once the kill delay has passed.
			const second = reapOrphans(
				orphansOf(daemonPid),
				{ proc: linuxProc, now: () => ORPHAN_KILL_AFTER_MS, pending },
				ORPHAN_KILL_AFTER_MS,
			);
			expect(second).toMatchObject({ termed: 0, killed: 1 });
			expect(await within(child.exited, 10_000, "the child's exit")).toBe(137);
			expect(child.signalCode).toBe("SIGKILL");
		} finally {
			await stop(child);
		}
	}, 20_000);
});

/** A new temp root with a `home` in it: the home a sweep or the doctor's check is given. The caller removes `root`. */
function tempHome(prefix: string): { root: string; homeDir: string } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const homeDir = join(root, "home");
	mkdirSync(homeDir);
	return { root, homeDir };
}

/** One `info` or `warn` a sweep logged, as the recorder notes it: level, event, fields. */
type LogLine = ["info" | "warn", string, LogFields | undefined];
/** A `Logger` noting each `info` and `warn` as a `LogLine`; the other two levels go nowhere. */
type LogRecorder = Logger & { calls: LogLine[] };
/** What `recorder` hands back: the `process.kill` stand-in, its calls, and how to make one pid's signals throw. */
type SignalLog = {
	send: SignalSender;
	calls: Array<[pid: number, signal: NodeJS.Signals]>;
	fail: (pid: number, error: Error) => void;
};
/** The fake `/proc` of the tables, with a count of its `list()` calls. */
type ListingProc = ProcSource & { table: ProcStat[]; listCalls: number };
/** A sweep under test with everything it was given: its `/proc`, its signals and lines, its clock. */
interface Rigged {
	proc: ListingProc;
	sent: SignalLog;
	clock: FakeClock;
	log: LogRecorder;
	sweep: DaemonOrphanSweep;
}

function logging(): LogRecorder {
	const calls: LogLine[] = [];
	const note =
		(level: "info" | "warn") =>
		(event: string, fields?: LogFields): void => {
			calls.push([level, event, fields]);
		};
	return { calls, debug: () => undefined, info: note("info"), warn: note("warn"), error: () => undefined };
}

describe("withHostMark", () => {
	const { root, homeDir } = tempHome("jabbu-orphan-mark-");
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("the child env gains OMP_HOST_HOME, the real path of homeDir; baseEnv and the builder's arguments stay as they are", () => {
		const base = { B: "2" };
		const seen: Array<[string | undefined, Record<string, string | undefined> | undefined]> = [];
		const wrapped = withHostMark((ompProfile, given) => {
			seen.push([ompProfile, given]);
			return { env: { A: "1" }, baseEnv: { B: "2" } };
		}, homeDir);
		expect(wrapped("profile-x", base)).toEqual({
			env: { A: "1", OMP_HOST_HOME: realpathSync(homeDir) },
			baseEnv: { B: "2" },
		});
		// The builder was asked once, with what the caller gave.
		expect(seen).toHaveLength(1);
		expect(seen[0]?.[0]).toBe("profile-x");
		expect(seen[0]?.[1]).toBe(base);
	});

	test("an OMP_HOST_HOME the builder set on its own is overwritten; the mark's key is that one", () => {
		expect(HOST_HOME_MARK).toBe("OMP_HOST_HOME");
		const out = withHostMark(() => ({ env: { [HOST_HOME_MARK]: "/other" } }), homeDir)(undefined);
		expect(out).toEqual({ env: { OMP_HOST_HOME: realpathSync(homeDir) } });
	});

	test("around the real botRpcEnv the mark sits next to the driver's keys, and baseEnv is the profile's parent env", () => {
		expect(withHostMark(botRpcEnv, homeDir)("profile-x", { HOME: "/x" })).toEqual({
			env: {
				OMP_WIKI_NOTE_DISABLE: "1",
				PI_INTENT_TRACING: "1",
				OMP_HOST_DRIVER: "jabbu-pocket",
				OMP_HOST_HOME: realpathSync(homeDir),
			},
			// What `withOmpProfile` makes of the parent env: plus `OMP_PROFILE`.
			baseEnv: { HOME: "/x", OMP_PROFILE: "profile-x" },
		});
	});

	test("the real botRpcEnv on its own sets no OMP_HOST_HOME: the mark is the wrapper's alone", () => {
		const { env } = botRpcEnv("p", {});
		expect("OMP_HOST_HOME" in env).toBe(false);
		expect(env).toEqual({ OMP_WIKI_NOTE_DISABLE: "1", PI_INTENT_TRACING: "1", OMP_HOST_DRIVER: "jabbu-pocket" });
	});

	test("a homeDir that is not there is the mark, as given", () => {
		const missing = join(root, "no-such-home");
		expect(withHostMark(() => ({ env: {} }), missing)(undefined)).toEqual({ env: { OMP_HOST_HOME: missing } });
		// Around the real builder just the same.
		expect(withHostMark(botRpcEnv, missing)("p").env.OMP_HOST_HOME).toBe(missing);
	});
});

describe("DaemonOrphanSweep", () => {
	const { root, homeDir } = tempHome("jabbu-orphan-sweep-");
	/** The mark of this home in the tables below: the home's real path. */
	const mark = realpathSync(homeDir);
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	/** The daemon (pid 10) next to the orphan tree the daemon before it left: 20, and its child 21. */
	const orphanTree = (): ProcStat[] => [stat(1, 0), stat(10, 1), stat(20, 1), stat(21, 20)];

	/** The fake `/proc` of `table`, counting its `list()` calls in `listCalls`. */
	function listingProc(table: ProcStat[]): ListingProc {
		const proc = Object.assign(fakeProc(table), { listCalls: 0 });
		const list = proc.list;
		proc.list = () => {
			proc.listCalls++;
			return list();
		};
		return proc;
	}

	/**
	 * A sweep over the fake `/proc` of `table` and the fake `details`, on a clock at 1000; the daemon is pid 10 unless
	 * `deps` leaves it to the default. What it signalled and logged, and its `/proc`, come back with it.
	 */
	function rigged(
		table: ProcStat[],
		details: ProcDetails,
		deps: Pick<OrphanSweepDeps, "daemonPid"> = { daemonPid: 10 },
		home: string = homeDir,
	): Rigged {
		const proc = listingProc(table);
		const sent = recorder();
		const clock = new FakeClock(1000);
		const log = logging();
		const ctx = { clock, log, options: { config: { homeDir: home } } } as unknown as DaemonContext;
		return { proc, sent, clock, log, sweep: new DaemonOrphanSweep(ctx, { proc, details, send: sent.send, ...deps }) };
	}

	/** The line one reap logs, as the recorder notes it. */
	const reapedLine = (fields: LogFields): LogLine => ["info", "orphan_reaped", fields];

	/** What `signalled` holds for `pids`, each on the start time it has in the tables (`s<pid>`). */
	const signalled = (signal: NodeJS.Signals, ...pids: number[]) =>
		pids.map((pid) => ({ pid, starttime: `s${pid}`, signal }));

	test("at boot the root gets SIGTERM, then its child; nothing is killed yet, one orphan_reaped line says so and nothing is warned", () => {
		const run = rigged(orphanTree(), fakeDetails({ 20: rpc(mark) }));
		run.sweep.reapAtBoot();
		expect(run.sent.calls).toEqual([
			[20, "SIGTERM"],
			[21, "SIGTERM"],
		]);
		expect(run.log.calls).toEqual([
			reapedLine({
				roots: 1,
				members: 1,
				termed: 2,
				killed: 0,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: [
					{ pid: 20, starttime: "s20", signal: "SIGTERM" },
					{ pid: 21, starttime: "s21", signal: "SIGTERM" },
				],
			}),
		]);
	});

	test("the boot reap counts as a check: none for a minute after it, and that next one sends the SIGKILL", () => {
		const run = rigged(orphanTree(), fakeDetails({ 20: rpc(mark) }));
		run.sweep.reapAtBoot();
		expect(run.proc.listCalls).toBe(1);

		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS - 1);
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(1); // too early: `/proc` is not even listed
		expect(run.sent.calls).toHaveLength(2);

		// A minute after boot, so half a minute past the kill delay: same pids, same start times.
		run.clock.advance(1);
		run.sweep.maybeSweep();
		expect(run.sent.calls.slice(2)).toEqual([
			[20, "SIGKILL"],
			[21, "SIGKILL"],
		]);
		expect(run.log.calls).toEqual([
			reapedLine({
				roots: 1,
				members: 1,
				termed: 2,
				killed: 0,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGTERM", 20, 21),
			}),
			reapedLine({
				roots: 1,
				members: 1,
				termed: 0,
				killed: 2,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGKILL", 20, 21),
			}),
		]);

		// The minute starts again at that check: the call right after it is too early.
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(2);
		// A SIGKILL ends a process: both are gone from `/proc`, and nothing waits for a kill any more.
		run.proc.table = run.proc.table.filter((row) => row.pid !== 20 && row.pid !== 21);
		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(3);
		expect(run.sent.calls).toHaveLength(4);
		expect(run.log.calls).toHaveLength(2);
	});

	test("the time since a SIGTERM is read on the monotonic clock: a wall-clock jump alone kills nothing", () => {
		const run = rigged(orphanTree(), fakeDetails({ 20: rpc(mark) }));
		run.sweep.reapAtBoot();
		// The wall clock jumps a minute: the check is due, but no time has passed for the kill delay.
		run.clock.advanceWall(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(2);
		expect(run.sent.calls).toHaveLength(2);
		// The kill delay passes on the monotonic clock while the wall clock stands still: no check is due.
		run.clock.advanceMono(ORPHAN_KILL_AFTER_MS);
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(2);
		expect(run.sent.calls).toHaveLength(2);
		// The next due check kills.
		run.clock.advanceWall(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		expect(run.sent.calls.slice(2)).toEqual([
			[20, "SIGKILL"],
			[21, "SIGKILL"],
		]);
	});

	test("an orphan that turns up between checks is terminated at the next one and killed at the first check a minute later", () => {
		const run = rigged([stat(1, 0), stat(10, 1)], fakeDetails({ 20: rpc(mark) }));
		run.sweep.reapAtBoot();
		expect(run.sent.calls).toEqual([]);
		expect(run.log.calls).toEqual([]);

		// A marked omp RPC child outside the daemon's tree is in `/proc` now.
		run.proc.table = [stat(1, 0), stat(10, 1), stat(20, 1)];
		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS - 1);
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(1);
		expect(run.sent.calls).toEqual([]);

		run.clock.advance(1);
		run.sweep.maybeSweep();
		expect(run.sent.calls).toEqual([[20, "SIGTERM"]]);
		expect(run.log.calls).toEqual([
			reapedLine({
				roots: 1,
				members: 0,
				termed: 1,
				killed: 0,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGTERM", 20),
			}),
		]);

		// Right after: too early for another check.
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(2);
		// The kill delay is over, but no check is due for another half minute.
		run.clock.advance(ORPHAN_KILL_AFTER_MS);
		run.sweep.maybeSweep();
		expect(run.proc.listCalls).toBe(2);
		expect(run.sent.calls).toEqual([[20, "SIGTERM"]]);

		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS - ORPHAN_KILL_AFTER_MS);
		run.sweep.maybeSweep();
		expect(run.sent.calls.slice(1)).toEqual([[20, "SIGKILL"]]);
		expect(run.log.calls.slice(1)).toEqual([
			reapedLine({
				roots: 1,
				members: 0,
				termed: 0,
				killed: 1,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGKILL", 20),
			}),
		]);
	});

	test("a waiting pid that is another process by the next check gets no SIGKILL: its wait is dropped and it is left alone", () => {
		const entries: Record<number, Details> = { 20: rpc(mark) };
		const run = rigged(orphanTree(), fakeDetails(entries));
		run.sweep.reapAtBoot();
		// pid 20 ended, and its number went to an ordinary process.
		run.proc.table = run.proc.table.map((row) => (row.pid === 20 ? stat(20, 1, "s20-new") : row));
		entries[20] = { argv: ["sh"] };

		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		// 21 waited just as long and is still the same process: it is killed. 20 is not touched.
		expect(run.sent.calls.slice(2)).toEqual([[21, "SIGKILL"]]);
		run.proc.table = run.proc.table.filter((row) => row.pid !== 21);
		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		expect(run.sent.calls.slice(3)).toEqual([]);
		// The boot line, then the one for 21's SIGKILL; the check after that has nothing to say.
		expect(run.log.calls).toEqual([
			reapedLine({
				roots: 1,
				members: 1,
				termed: 2,
				killed: 0,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGTERM", 20, 21),
			}),
			reapedLine({
				roots: 0,
				members: 0,
				termed: 0,
				killed: 1,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGKILL", 21),
			}),
		]);
	});

	test("a waiting pid that is another process by the next check gets no SIGKILL, but as this home's marked omp RPC child it is terminated like a new orphan", () => {
		const run = rigged(orphanTree(), fakeDetails({ 20: rpc(mark) }));
		run.sweep.reapAtBoot();
		// pid 20 ended; its number went to another marked omp RPC child of this home, outside the daemon's tree.
		run.proc.table = run.proc.table.map((row) => (row.pid === 20 ? stat(20, 1, "s20-new") : row));

		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		// No SIGKILL for 20: the wait belonged to the process signalled at boot. 21's still holds.
		expect(run.sent.calls.slice(2)).toEqual([[21, "SIGKILL"]]);
		run.proc.table = run.proc.table.filter((row) => row.pid !== 21);

		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		// What sits on pid 20 now is judged by its mark, as at any check: an orphan, so it gets a SIGTERM of its own.
		expect(run.sent.calls.slice(3)).toEqual([[20, "SIGTERM"]]);
		expect(run.log.calls.slice(2)).toEqual([
			reapedLine({
				roots: 1,
				members: 0,
				termed: 1,
				killed: 0,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: [{ pid: 20, starttime: "s20-new", signal: "SIGTERM" }],
			}),
		]);
	});

	test("a /proc read that throws fails the check, not the sweep: one orphan_reap_failed warning, and the next check judges again", () => {
		const good = fakeDetails({ 20: rpc(mark) });
		let unreadable = true;
		const details: ProcDetails = {
			cmdline: (pid) => {
				if (unreadable) throw new Error("cmdline unreadable");
				return good.cmdline(pid);
			},
			environ: good.environ,
		};
		const run = rigged([stat(1, 0), stat(10, 1), stat(20, 1)], details);
		expect(() => run.sweep.reapAtBoot()).not.toThrow();
		expect(run.sent.calls).toEqual([]);
		expect(run.log.calls).toEqual([["warn", "orphan_reap_failed", { error: "Error: cmdline unreadable" }]]);

		unreadable = false;
		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		expect(() => run.sweep.maybeSweep()).not.toThrow();
		expect(run.sent.calls).toEqual([[20, "SIGTERM"]]);
		expect(run.log.calls.slice(1)).toEqual([
			reapedLine({
				roots: 1,
				members: 0,
				termed: 1,
				killed: 0,
				skipped: 0,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGTERM", 20),
			}),
		]);
	});

	test("a SIGTERM that cannot be sent costs its target a skip: no throw, no warning", () => {
		const run = rigged(orphanTree(), fakeDetails({ 20: rpc(mark) }));
		run.sent.fail(21, ESRCH);
		expect(() => run.sweep.reapAtBoot()).not.toThrow();
		expect(run.sent.calls).toEqual([
			[20, "SIGTERM"],
			[21, "SIGTERM"],
		]);
		expect(run.log.calls).toEqual([
			reapedLine({
				roots: 1,
				members: 1,
				termed: 1,
				killed: 0,
				skipped: 1,
				unowned: 0,
				live_owned: 0,
				signalled: signalled("SIGTERM", 20),
			}),
		]);
	});

	test("the daemon's own marked omp RPC child and that child's child are not targets: no signal and nothing logged", () => {
		const run = rigged(
			[stat(1, 0), stat(10, 1), stat(11, 10), stat(12, 11)],
			fakeDetails({ 11: rpc(mark), 12: { argv: ["sh"], env: { [HOST_HOME_MARK]: mark } } }),
		);
		run.sweep.reapAtBoot();
		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		expect(run.sent.calls).toEqual([]);
		expect(run.log.calls).toEqual([]);
	});

	test("without a daemonPid seam the daemon is this process, and its own marked omp RPC child is not a target either", () => {
		const run = rigged([stat(1, 0), stat(process.pid, 1), stat(20, process.pid)], fakeDetails({ 20: rpc(mark) }), {});
		run.sweep.reapAtBoot();
		run.clock.advance(ORPHAN_SWEEP_INTERVAL_MS);
		run.sweep.maybeSweep();
		expect(run.sent.calls).toEqual([]);
		expect(run.log.calls).toEqual([]);
	});

	test("a homeDir that is a symlink is judged by what it points to: only the real path is this home's mark", () => {
		const link = join(root, "link");
		symlinkSync(homeDir, link, "dir");
		const run = rigged(
			[stat(1, 0), stat(10, 1), stat(20, 1), stat(30, 1)],
			fakeDetails({ 20: rpc(mark), 30: rpc(link) }),
			{ daemonPid: 10 },
			link,
		);
		run.sweep.reapAtBoot();
		expect(run.sent.calls).toEqual([[20, "SIGTERM"]]);
		expect(run.log.calls).toEqual([
			reapedLine({
				roots: 1,
				members: 0,
				termed: 1,
				killed: 0,
				skipped: 0,
				unowned: 1,
				live_owned: 0,
				signalled: signalled("SIGTERM", 20),
			}),
		]);
	});

	test("a check with nothing of this home's to reap is silent: other homes' orphans are not reported", () => {
		const run = rigged(
			[stat(1, 0), stat(10, 1), stat(30, 1), stat(31, 1)],
			fakeDetails({ 30: rpc("/other"), 31: rpc() }),
		);
		run.sweep.reapAtBoot();
		expect(run.sent.calls).toEqual([]);
		expect(run.log.calls).toEqual([]);
	});
});

describe("checkOrphanOmp", () => {
	const { root, homeDir } = tempHome("jabbu-orphan-check-");
	/** The mark of this home in the tables below: the home's real path. No lock is in this home unless a test puts one. */
	const mark = realpathSync(homeDir);
	const lockPath = join(homeDir, "jabbu.lock");
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	/** The check over the fake `/proc` of `table` and the fake `details`: `check` runs it, `calls` are its warnings. */
	function checking(
		table: ProcStat[],
		details: Record<number, Details>,
	): { check: () => void; calls: Array<[string, string]> } {
		const calls: Array<[string, string]> = [];
		const check = () =>
			checkOrphanOmp(
				homeDir,
				(name, detail) => {
					calls.push([name, detail]);
				},
				{ proc: fakeProc(table), details: fakeDetails(details) },
			);
		return { check, calls };
	}

	/** A pid no process has: counted down from the top of Linux's pid range until `kill(pid, 0)` found nothing there. */
	function deadPid(): number {
		for (let pid = 2 ** 22 - 1; pid > 0; pid--) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				if (error instanceof Error && "code" in error && error.code === "ESRCH") return pid;
			}
		}
		throw new Error("no pid without a process found");
	}

	test("without a marked omp RPC process of this home there is no warning", () => {
		const run = checking([stat(1, 0), stat(10, 1), stat(20, 1), stat(21, 1)], {
			20: rpc("/other"),
			21: { argv: ["omp", "-p"], env: { [HOST_HOME_MARK]: mark } },
		});
		run.check();
		expect(run.calls).toEqual([]);
	});

	test("with no lock the daemon is dead: every marked omp RPC process counts, this home's only, in one warning", () => {
		const run = checking([stat(1, 0), stat(20, 1), stat(30, 1), stat(40, 1)], {
			20: rpc(mark),
			30: rpc(mark),
			40: rpc("/other"),
		});
		run.check();
		expect(run.calls).toHaveLength(1);
		expect(run.calls[0]?.[0]).toBe("orphan omp");
		expect(run.calls[0]?.[1]).toMatch(/^2 omp rpc process/);
		expect(run.calls[0]?.[1]).toContain("(pids 20,30)");
		expect(run.calls[0]?.[1]).not.toContain("40");
		expect(run.calls[0]?.[1]).toContain("the daemon's next start stops them");
	});

	test("a live daemon holding the lock: the marked omp RPC child in its tree is left out, the one outside is warned about", () => {
		const run = checking([stat(1, 0), stat(process.pid, 1), stat(11, process.pid), stat(30, 1)], {
			11: rpc(mark),
			30: rpc(mark),
		});
		// This test process holds the lock, as a live daemon does.
		const lock = acquireLock(lockPath);
		try {
			run.check();
		} finally {
			lock.release();
		}
		expect(run.calls).toHaveLength(1);
		expect(run.calls[0]?.[1]).toMatch(/^1 omp rpc process/);
		expect(run.calls[0]?.[1]).toContain("(pids 30)");
		expect(run.calls[0]?.[1]).not.toContain("11");
		expect(run.calls[0]?.[1]).toContain("the running daemon's next sweep (within a minute) stops them");
		expect(run.calls[0]?.[1]).not.toContain("the daemon's next start stops them");
	});

	test("a lock of a dead holder, or of another shape, is no lock: nothing throws and every marked omp RPC process counts", () => {
		const dead = deadPid();
		expect(pidAlive(dead)).toBe(false);
		const texts = [JSON.stringify({ pid: dead, bootId: currentBootId(), startedAt: Date.now() }), "{", '{"pid":"x"}'];
		try {
			for (const text of texts) {
				writeFileSync(lockPath, text);
				const run = checking([stat(1, 0), stat(20, 1), stat(30, 1)], { 20: rpc(mark), 30: rpc(mark) });
				expect(() => run.check()).not.toThrow();
				expect(run.calls).toHaveLength(1);
				expect(run.calls[0]?.[1]).toContain("(pids 20,30)");
			}
		} finally {
			rmSync(lockPath, { force: true });
		}
	});
});
