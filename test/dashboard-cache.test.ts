import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { LiveView } from "../src/core/live-turn";
import { readEditOverlaps } from "../src/dashboard/edit-overlap";
import { gatedLive, IDLE_RECHECK_MS, type LiveRead } from "../src/dashboard/live-gate";
import { readPeerHealth } from "../src/dashboard/peer-health";
import { type PeerInstall, resolvePeers } from "../src/dashboard/peers";
import { closeReadDbs, readDb } from "../src/dashboard/read-db";
import { cacheSlowCommands, SLOW_COMMAND_TTL_MS } from "../src/dashboard/run-cache";
import { createSessionDirScanner } from "../src/dashboard/session-dir-scan";
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import {
	createSnapshotCache,
	createStampedSnapshotCache,
	homeChangeStamp,
	SNAPSHOT_MAX_AGE_MS,
	SNAPSHOT_STALE_MAX_MS,
	SNAPSHOT_STILL_STALE_MAX_MS,
	SNAPSHOT_TTL_MS,
} from "../src/dashboard/snapshot-cache";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { newestSessionFile } from "../src/omp/session-heal";
import { openStore } from "../src/store/db";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";
import { within } from "./helpers/within";

describe("dashboard-snapshot-cache", () => {
	const tempDir = useTempDirs();

	const ok = { code: 0, stdout: "x", stderr: "", timedOut: false };

	describe("slow command cache", () => {
		test("a slow command runs once per ttl, other commands every time", async () => {
			const clock = { t: 1_000 };
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push(cmd);
				return ok;
			};
			const cached = cacheSlowCommands(run, () => clock.t);
			for (const cmd of [
				["git", "rev-parse"],
				["/opt/bin/herdr", "agent", "list"],
				["ssh", "h", "herdr"],
				["systemctl", "show"],
			]) {
				await cached(cmd, { timeoutMs: 1 });
				await cached(cmd, { timeoutMs: 1 });
			}
			expect(calls).toHaveLength(4);
			await cached(["echo", "a"], { timeoutMs: 1 });
			await cached(["echo", "a"], { timeoutMs: 1 });
			expect(calls).toHaveLength(6);
			clock.t += SLOW_COMMAND_TTL_MS;
			await cached(["git", "rev-parse"], { timeoutMs: 1 });
			expect(calls).toHaveLength(7);
		});

		test("a failed run is reused too, and a different argument runs on its own", async () => {
			let runs = 0;
			const run: ProcessRunner = async () => {
				runs++;
				return { code: null, stdout: "", stderr: "", timedOut: true };
			};
			const cached = cacheSlowCommands(run, () => 5);
			expect((await cached(["ssh", "a"], { timeoutMs: 1 })).timedOut).toBe(true);
			await cached(["ssh", "a"], { timeoutMs: 1 });
			expect(runs).toBe(1);
			await cached(["ssh", "b"], { timeoutMs: 1 });
			expect(runs).toBe(2);
		});
	});

	describe("stamped snapshot cache", () => {
		const make = () => {
			const clock = { t: 100_000 };
			const state = { stamp: "a", builds: 0 };
			const read = createStampedSnapshotCache(
				async () => ({ generatedAt: String(++state.builds) }) as unknown as DashboardSnapshot,
				() => clock.t,
				() => state.stamp,
			);
			return { clock, state, read };
		};

		test("a still home is built once a minute, not once per poll", async () => {
			const { clock, state, read } = make();
			await read();
			for (let i = 0; i < 7; i++) {
				clock.t += 7_500;
				await read();
			}
			expect(state.builds).toBe(1);
			clock.t += SNAPSHOT_MAX_AGE_MS;
			await read();
			expect(state.builds).toBe(2);
		});

		test("a change is not rebuilt inside ten seconds; the first read after them is answered from the old build and shows the new one at the next", async () => {
			const { clock, state, read } = make();
			await read();
			state.stamp = "b";
			clock.t += 5_000;
			await read();
			expect(state.builds).toBe(1);
			clock.t += 5_000;
			expect((await read()).generatedAt).toBe("1");
			await read.idle();
			expect((await read()).generatedAt).toBe("2");
			clock.t += 20_000;
			await read();
			expect(state.builds).toBe(2);
		});

		test("a stamp change while a build is in flight shares it instead of orphaning it, and the next read rebuilds (r56 S-F1)", async () => {
			const clock = { t: 100_000 };
			const state = { stamp: "a", builds: 0 };
			let resolveFirst: (snapshot: DashboardSnapshot) => void = () => undefined;
			const firstBuild = new Promise<DashboardSnapshot>((resolve) => {
				resolveFirst = resolve;
			});
			const read = createStampedSnapshotCache(
				async () => {
					state.builds += 1;
					return state.builds === 1
						? firstBuild
						: ({ generatedAt: String(state.builds) } as unknown as DashboardSnapshot);
				},
				() => clock.t,
				() => state.stamp,
				50,
			);
			const outcome = (promise: Promise<DashboardSnapshot>) =>
				promise.then(
					() => "resolved",
					(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
				);
			// The first build hangs; its waiter times out.
			expect(await within(outcome(read()), 2_000, "the hung build")).toStartWith("rejected:");
			// The stamp moves while build 1 is still in flight, past the TTL: the second caller shares it.
			state.stamp = "b";
			clock.t += SNAPSHOT_TTL_MS;
			expect(await within(outcome(read()), 2_000, "the shared build")).toStartWith("rejected:");
			expect(state.builds).toBe(1);
			// Once build 1 settles, the next read rebuilds on the changed stamp.
			resolveFirst({ generatedAt: "1" } as unknown as DashboardSnapshot);
			// The settled build clears `pending` only after its promise chain runs: the async build's adoption, the
			// cache's `.then`, then the `.finally` — one microtask each, so flush three ticks before the next read.
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect((await within(read(), 2_000, "the rebuilt build")).generatedAt).toBe("2");
			expect(state.builds).toBe(2);
		});

		test("a failed build is remembered for the TTL: reads inside it do not rebuild, the next one after it does (r67 F6)", async () => {
			const clock = { t: 100_000 };
			let builds = 0;
			const read = createSnapshotCache(
				async () => {
					builds += 1;
					if (builds < 3) throw new Error("peer db broken");
					return { generatedAt: "ok" } as unknown as DashboardSnapshot;
				},
				() => clock.t,
			);
			await expect(read()).rejects.toThrow("peer db broken");
			await expect(read()).rejects.toThrow("peer db broken");
			expect(builds).toBe(1);
			clock.t += SNAPSHOT_TTL_MS;
			await expect(read()).rejects.toThrow("peer db broken");
			expect(builds).toBe(2);
			clock.t += SNAPSHOT_TTL_MS;
			expect((await read()).generatedAt).toBe("ok");
			expect(builds).toBe(3);
			// The success is cached for the TTL, like before.
			await read();
			expect(builds).toBe(3);
		});

		test("a failed stamped build is not retried inside the max age, then rebuilds once (r67 F6)", async () => {
			const clock = { t: 100_000 };
			let builds = 0;
			const read = createStampedSnapshotCache(
				async () => {
					builds += 1;
					throw new Error("peer db broken");
				},
				() => clock.t,
				() => "a",
			);
			await expect(read()).rejects.toThrow("peer db broken");
			await expect(read()).rejects.toThrow("peer db broken");
			expect(builds).toBe(1);
			// Past the 10 s TTL but inside the 60 s max age, the stamped wrapper still serves the remembered failure.
			clock.t += SNAPSHOT_TTL_MS;
			await expect(read()).rejects.toThrow("peer db broken");
			expect(builds).toBe(1);
			clock.t += SNAPSHOT_MAX_AGE_MS;
			await expect(read()).rejects.toThrow("peer db broken");
			expect(builds).toBe(2);
		});
	});

	describe("home change stamp", () => {
		test("a ledger commit by another connection and a job file change move the stamp; nothing else does", () => {
			const home = tempDir("jabbu-stamp-");
			try {
				const path = join(home, "jabbu.db");
				const writer = new Database(path, { create: true });
				writer.run("CREATE TABLE t (x INTEGER)");
				const stamp = homeChangeStamp(home, [{ home: join(home, "nowhere") }]);
				const first = stamp();
				expect(stamp()).toBe(first);
				writer.run("INSERT INTO t VALUES (1)");
				const second = stamp();
				expect(second).not.toBe(first);
				expect(stamp()).toBe(second);
				mkdirSync(join(home, "jobs"));
				writeFileSync(join(home, "jobs", "a.json"), "{}");
				expect(stamp()).not.toBe(second);
				writer.close();
			} finally {
			}
		});
	});

	const running = (seq: number): LiveView => ({
		seq,
		updatedAt: seq,
		inboundId: "m1",
		text: "",
		thinking: "",
		toolCalls: [],
		running: [],
		done: [],
	});

	describe("gated live read", () => {
		test("an idle answer is reused until the ledger is committed to or the recheck time passes; a running turn is always read", async () => {
			const home = tempDir("jabbu-live-gate-");
			try {
				const writer = new Database(join(home, "jabbu.db"), { create: true });
				writer.run("CREATE TABLE t (x INTEGER)");
				const clock = { t: 1_000 };
				const answers: Array<LiveRead> = [
					{ live: null, running: false },
					{ live: null, running: false },
					{ live: running(1), running: true },
					{ live: running(1), running: true },
					{ live: null, running: false },
					{ live: null, running: false },
				];
				let reads = 0;
				const read = async () => {
					reads++;
					return answers.shift() ?? { live: null, running: false };
				};
				const gated = () => gatedLive(home, "origin", read, () => clock.t);
				expect(await gated()).toBeNull();
				expect(await gated()).toBeNull();
				expect(reads).toBe(1);
				writer.run("INSERT INTO t VALUES (1)");
				expect(await gated()).toBeNull();
				expect(reads).toBe(2);
				clock.t += IDLE_RECHECK_MS;
				expect((await gated())?.seq).toBe(1);
				expect((await gated())?.seq).toBe(1);
				expect(reads).toBe(4);
				expect(await gated()).toBeNull();
				expect(await gated()).toBeNull();
				expect(reads).toBe(5);
				writer.close();
			} finally {
			}
		});

		test("a running turn with nothing to show is re-read, never served from the idle cache (r48 W-F2)", async () => {
			const home = tempDir("jabbu-live-gate-");
			try {
				const writer = new Database(join(home, "jabbu.db"), { create: true });
				writer.run("CREATE TABLE t (x INTEGER)");
				const clock = { t: 1_000 };
				const answers: Array<LiveRead> = [
					{ live: null, running: true },
					{ live: null, running: true },
					{ live: running(1), running: true },
					{ live: null, running: false },
				];
				let reads = 0;
				const read = async () => {
					reads++;
					return answers.shift() ?? { live: null, running: false };
				};
				const gated = () => gatedLive(home, "origin", read, () => clock.t);
				// The turn runs but has produced no event yet: the empty view is not idle, so it is read again.
				expect(await gated()).toBeNull();
				expect(await gated()).toBeNull();
				expect(reads).toBe(2);
				expect((await gated())?.seq).toBe(1);
				expect(reads).toBe(3);
				// Once the turn ends the empty view is idle again and is cached until the ledger moves.
				expect(await gated()).toBeNull();
				expect(await gated()).toBeNull();
				expect(reads).toBe(4);
				writer.close();
			} finally {
			}
		});

		test("a failed read is not cached: the next call reads again and recovers", async () => {
			const home = tempDir("jabbu-live-gate-");
			try {
				const writer = new Database(join(home, "jabbu.db"), { create: true });
				writer.run("CREATE TABLE t (x INTEGER)");
				const clock = { t: 1_000 };
				let reads = 0;
				const read = async () => {
					reads += 1;
					if (reads === 1) throw new Error("daemon down");
					return { live: running(1), running: true };
				};
				const gated = () => gatedLive(home, "origin", read, () => clock.t);
				await expect(gated()).rejects.toThrow("daemon down");
				expect((await gated())?.seq).toBe(1);
				expect(reads).toBe(2);
				writer.close();
			} finally {
			}
		});
	});

	describe("peer resolution memo", () => {
		test("a peer is read once while its config.json stays the same, also when it has none", () => {
			const home = tempDir("jabbu-peer-memo-");
			try {
				const dashboard = { port: 1, peerHomes: [{ name: "bot-b", home }] };
				const first = resolvePeers(dashboard, "Asia/Seoul");
				expect(first[0]?.configError).toBeDefined();
				expect(resolvePeers(dashboard, "Asia/Seoul")[0]).toBe(first[0] as PeerInstall);
			} finally {
			}
		});
	});
});

describe("dashboard-snapshot-stale-first", () => {
	const snap = (name: string) => ({ generatedAt: name }) as unknown as DashboardSnapshot;

	function make(options: { fail?: () => boolean; hang?: () => Promise<void> } = {}) {
		// `step` moves the clock a little at every reading of it, to tell two readings apart; 0 keeps it still.
		const clock = { t: 100_000, step: 0 };
		const state = { stamp: "a", builds: 0 };
		const errors: unknown[] = [];
		const read = createStampedSnapshotCache(
			async () => {
				state.builds += 1;
				await options.hang?.();
				if (options.fail?.() === true) throw new Error("build broke");
				return snap(String(state.builds));
			},
			() => {
				const t = clock.t;
				clock.t += clock.step;
				return t;
			},
			() => state.stamp,
			50,
			(error) => errors.push(error),
		);
		const get = async () => (await within(read(), 2_000, "a read")).generatedAt;
		return { clock, state, errors, read, get };
	}

	describe("stale-first stamped snapshot cache", () => {
		test("the first read waits for the build; later reads inside the TTL share it", async () => {
			const { clock, state, get } = make();
			expect(await get()).toBe("1");
			clock.t += SNAPSHOT_TTL_MS - 1;
			expect(await get()).toBe("1");
			expect(state.builds).toBe(1);
		});

		test("after the TTL a changed home is answered with the old snapshot at once and rebuilt once in the background", async () => {
			const { clock, state, read, get } = make();
			await get();
			state.stamp = "b";
			clock.t += SNAPSHOT_TTL_MS;
			// Three polls before the background build gets to run: all get the old value, none starts a second build.
			expect(await Promise.all([get(), get(), get()])).toEqual(["1", "1", "1"]);
			await read.idle();
			expect(state.builds).toBe(2);
			expect(await get()).toBe("2");
			expect(state.builds).toBe(2);
		});

		test("a poll every 15 s on a changing home never waits for a build and sees a snapshot at most one poll old", async () => {
			const { clock, state, read, get } = make();
			await get();
			const seen: string[] = [];
			for (let poll = 0; poll < 6; poll++) {
				state.stamp = `s${poll}`;
				clock.t += 15_000;
				seen.push(await get());
				await read.idle();
			}
			// Each poll gets the build that the previous poll started; one build per poll.
			expect(seen).toEqual(["1", "2", "3", "4", "5", "6"]);
			expect(state.builds).toBe(7);
		});

		test("a still home is refreshed at the max age in the background, and the old snapshot answers meanwhile", async () => {
			const { clock, state, read, get } = make();
			await get();
			clock.t += SNAPSHOT_MAX_AGE_MS - 1_000;
			expect(await get()).toBe("1");
			await read.idle();
			expect(state.builds).toBe(1);
			clock.t += 1_000;
			expect(await get()).toBe("1");
			await read.idle();
			expect(state.builds).toBe(2);
			expect(await get()).toBe("2");
		});

		test("a snapshot of a changed home older than the stale max is not answered: the read waits for a new build", async () => {
			const { clock, state, get } = make();
			await get();
			state.stamp = "b";
			clock.t += SNAPSHOT_STALE_MAX_MS - 1;
			expect(await get()).toBe("1");
			clock.t += 1;
			expect(await get()).toBe("2");
			expect(state.builds).toBe(2);
		});

		test("an unchanged home is answered from its old snapshot past the stale max, up to the still-home max", async () => {
			const { clock, state, read, get } = make();
			await get();
			clock.t += SNAPSHOT_STALE_MAX_MS;
			expect(await get()).toBe("1");
			clock.t += SNAPSHOT_STILL_STALE_MAX_MS - SNAPSHOT_STALE_MAX_MS;
			expect(await get()).toBe("2");
			await read.idle();
			expect(state.builds).toBe(2);
			// A clock that went back is treated the same way.
			clock.t -= 1_000_000;
			expect(await get()).toBe("3");
		});

		test("a failed background build is reported, the last good snapshot keeps being served, and a later build recovers", async () => {
			let broken = false;
			const { clock, state, errors, read, get } = make({ fail: () => broken });
			await get();
			broken = true;
			state.stamp = "b";
			clock.t += SNAPSHOT_TTL_MS;
			expect(await get()).toBe("1");
			await read.idle();
			expect(errors).toHaveLength(1);
			expect((errors[0] as Error).message).toBe("build broke");
			clock.t += 15_000;
			expect(await get()).toBe("1");
			await read.idle();
			broken = false;
			state.stamp = "c";
			clock.t += 4_000;
			expect(await get()).toBe("1");
			await read.idle();
			expect(await get()).toBe(String(state.builds));
			expect(state.builds).toBeGreaterThan(1);
		});

		test("when background builds keep failing the read fails once the last good snapshot is past the stale max", async () => {
			let broken = false;
			const { clock, state, read, get } = make({ fail: () => broken });
			await get();
			broken = true;
			state.stamp = "b";
			clock.t += 15_000;
			expect(await get()).toBe("1");
			await read.idle();
			clock.t += SNAPSHOT_STALE_MAX_MS;
			await expect(within(read(), 2_000, "the failing read")).rejects.toThrow("build broke");
		});

		test("a hung background build is not started twice and does not hold the polls", async () => {
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			let hang = false;
			const { clock, state, read, get } = make({
				hang: () => {
					if (!hang) return Promise.resolve();
					started.resolve();
					return release.promise;
				},
			});
			await get();
			hang = true;
			state.stamp = "b";
			clock.t += SNAPSHOT_TTL_MS;
			expect(await get()).toBe("1");
			await within(started.promise, 2_000, "the background build to start");
			clock.t += 15_000;
			expect(await get()).toBe("1");
			expect(state.builds).toBe(2);
			release.resolve();
			await read.idle();
			expect(await get()).toBe("2");
		});

		test("a changed home is answered from its old snapshot at 29.9 s and waits for a new build at 30.1 s; an unchanged home is answered at 30.1 s", async () => {
			const early = make();
			await early.get();
			early.state.stamp = "b";
			early.clock.t += 29_900;
			expect(await early.get()).toBe("1");
			const late = make();
			await late.get();
			late.state.stamp = "b";
			late.clock.t += 30_100;
			expect(await late.get()).toBe("2");
			const still = make();
			await still.get();
			still.clock.t += 30_100;
			expect(await still.get()).toBe("1");
			await still.read.idle();
			expect(still.state.builds).toBe(1);
		});

		test("a build shared by the background refresh and a waiting read is adopted once: the age of the snapshot stays that of its first adoption", async () => {
			const release = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			let hang = false;
			const { clock, state, read, get } = make({
				hang: () => {
					if (!hang) return Promise.resolve();
					started.resolve();
					return release.promise;
				},
			});
			await get();
			hang = true;
			state.stamp = "b";
			clock.t += SNAPSHOT_TTL_MS;
			expect(await get()).toBe("1");
			await within(started.promise, 2_000, "the background build to start");
			// Past the stale max of the changed home, the read waits and joins the build the refresh is running.
			clock.t += SNAPSHOT_STALE_MAX_MS;
			const waiting = get();
			// Every reading of the clock from now on moves it by 100 ms. The first reading is the inner cache stamping its
			// build, the second the adoption of the snapshot; a third (a second adoption) would show as a later age.
			const builtAt = clock.t;
			clock.step = 100;
			release.resolve();
			expect(await waiting).toBe("2");
			await read.idle();
			clock.step = 0;
			state.stamp = "c";
			clock.t = builtAt + 100 + SNAPSHOT_STALE_MAX_MS;
			expect(await get()).toBe("3");
		});

		test("the background rebuild starts after a delay on a timer that does not keep the process alive", async () => {
			const timers: { ms: unknown; timer: unknown }[] = [];
			const real = globalThis.setTimeout;
			const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
				fn: () => void,
				ms?: number,
				...rest: unknown[]
			) => {
				const timer = (real as (...args: unknown[]) => unknown)(fn, ms, ...rest);
				timers.push({ ms, timer });
				return timer;
			}) as unknown as typeof setTimeout);
			try {
				const { clock, state, read, get } = make();
				await get();
				state.stamp = "b";
				clock.t += SNAPSHOT_TTL_MS;
				expect(await get()).toBe("1");
				// The answer is out before the rebuild has begun.
				expect(state.builds).toBe(1);
				const refresh = timers.filter((entry) => entry.ms === 20);
				expect(refresh).toHaveLength(1);
				expect(refresh.map((entry) => (entry.timer as { hasRef: () => boolean }).hasRef())).toEqual([false]);
				await read.idle();
				expect(state.builds).toBe(2);
			} finally {
				spy.mockRestore();
			}
		});
	});
});

describe("dashboard-read-db", () => {
	const tempDir = useTempDirs();

	// The dashboard keeps one read-only handle per peer database between snapshot builds. What matters to its users: the
	// handle shows what the daemon wrote since, follows a restored (renamed-over) file, does not hold back the daemon's WAL
	// checkpoint, and does not collect a statement per build.

	const NOW = Date.parse("2026-11-05T10:00:00Z");
	const MINUTE = 60_000;

	let dir: string;
	beforeEach(() => {
		dir = tempDir("jabbu-read-db-");
	});
	afterEach(() => {
		closeReadDbs();
	});

	function makeDb(path: string, rows: number[], journal = "WAL"): Database {
		const db = new Database(path, { strict: true });
		db.exec(`PRAGMA journal_mode = ${journal}; CREATE TABLE t (a INTEGER)`);
		for (const row of rows) db.run("INSERT INTO t (a) VALUES (?)", [row]);
		return db;
	}

	const column = (db: Database): number[] =>
		(db.query("SELECT a FROM t ORDER BY a").all() as Array<{ a: number }>).map((r) => r.a);

	describe("readDb", () => {
		test("one handle per file that shows what another connection wrote since", () => {
			const path = join(dir, "jabbu.db");
			const writer = makeDb(path, [1, 2]);
			const reader = readDb(path);
			expect(readDb(path)).toBe(reader);
			expect(column(reader)).toEqual([1, 2]);
			writer.run("INSERT INTO t (a) VALUES (3)");
			expect(column(readDb(path))).toEqual([1, 2, 3]);
			writer.close();
		});

		test("a file renamed over the path is read fresh, the way a restore installs its copy", () => {
			const path = join(dir, "jabbu.db");
			makeDb(path, [1]).close();
			const before = readDb(path);
			expect(column(before)).toEqual([1]);
			const copy = join(dir, "restored.db");
			makeDb(copy, [7, 8]).close();
			renameSync(copy, path);
			const after = readDb(path);
			expect(after).not.toBe(before);
			expect(column(after)).toEqual([7, 8]);
			expect(() => before.query("SELECT 1").get()).toThrow(); // the old handle was closed, not leaked
		});

		test("an idle handle does not stop the daemon's WAL checkpoint, but an unfinished read would", () => {
			const path = join(dir, "jabbu.db");
			const writer = makeDb(path, [1, 2, 3]);
			const reader = readDb(path);
			expect(column(reader)).toEqual([1, 2, 3]);
			reader.query("SELECT a FROM t").get(); // a `get` of a many-row query ends its read too
			for (const row of [4, 5, 6]) writer.run("INSERT INTO t (a) VALUES (?)", [row]);
			expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual({ busy: 0, log: 0, checkpointed: 0 });
			// The contrast that makes the check above mean something: a read left half-way blocks the same checkpoint.
			const unfinished = reader.query("SELECT a FROM t").iterate();
			unfinished.next();
			writer.run("INSERT INTO t (a) VALUES (7)");
			expect(writer.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toMatchObject({ busy: 1 });
			for (const _ of unfinished) {
				// drain
			}
			writer.close();
		});

		test("a statement the handle already ran sees a schema the daemon upgraded since", () => {
			const path = join(dir, "jabbu.db");
			const writer = makeDb(path, [1]);
			const read = () => Object.keys(readDb(path).query("SELECT * FROM t").get() as object);
			expect(read()).toEqual(["a"]);
			writer.exec("ALTER TABLE t ADD COLUMN b TEXT DEFAULT 'x'");
			expect(read()).toEqual(["a", "b"]);
			writer.close();
		});

		test("handles of files that are gone are closed when the next file is opened, and a missing file fails as before", () => {
			const first = join(dir, "first.db");
			makeDb(first, [1]).close();
			const gone = readDb(first);
			rmSync(first);
			const second = join(dir, "second.db");
			makeDb(second, [2]).close();
			expect(column(readDb(second))).toEqual([2]);
			expect(() => gone.query("SELECT 1").get()).toThrow();
			expect(() => readDb(join(dir, "missing.db"))).toThrow(/unable to open database file/);
		});

		test("a handle whose statement fails on a damaged file is replaced by the next call, in place of being kept until restart", () => {
			const path = join(dir, "jabbu.db");
			makeDb(path, [1, 2], "DELETE").close(); // a rollback-journal file, so the damage reaches the open handle at once
			const sound = readFileSync(path);
			const handle = readDb(path);
			expect(column(handle)).toEqual([1, 2]);
			const clobber = (bytes: Buffer): void => {
				const fd = openSync(path, "r+"); // the same file (same dev and ino), damaged in place
				writeSync(fd, bytes, 0, bytes.length, 0);
				closeSync(fd);
			};
			clobber(Buffer.alloc(100, 0x41));
			expect(() => column(handle)).toThrow(/not a database/);
			const fresh = readDb(path);
			expect(fresh).not.toBe(handle);
			expect(() => handle.query("SELECT 1").get()).toThrow(); // closed, not left open
			expect(() => column(fresh)).toThrow(/not a database/); // the file is still damaged, the new handle says so too
			writeFileSync(path, sound);
			const healed = readDb(path);
			expect(healed).not.toBe(fresh);
			expect(column(healed)).toEqual([1, 2]);
			expect(readDb(path)).toBe(healed); // a sound handle is kept
		});

		test("a missing table or column fails the handle's statement without costing the handle", () => {
			const path = join(dir, "jabbu.db");
			makeDb(path, [1]).close();
			const handle = readDb(path);
			expect(() => handle.query("SELECT * FROM nope").all()).toThrow(/no such table/);
			expect(() => handle.query("SELECT zz FROM t").get()).toThrow(/no such column/);
			expect(readDb(path)).toBe(handle);
		});

		test("a peer read that swallows the database error still gets a fresh handle on the next build", () => {
			const home = join(dir, "peer");
			mkdirSync(home);
			const path = join(home, "jabbu.db");
			const seed = new Database(path, { strict: true });
			seed.exec(
				"PRAGMA journal_mode = DELETE; CREATE TABLE inbound (state TEXT, last_event_at INTEGER, dispatched_at INTEGER, created_at INTEGER);" +
					"CREATE TABLE alert_incidents (status TEXT); INSERT INTO inbound VALUES ('answered', 1, 1, 1); INSERT INTO alert_incidents VALUES ('alerted')",
			);
			seed.close();
			const sound = readFileSync(path);
			const peers = [{ name: "bot-a", home, workspaceDir: join(home, "w"), timezone: "Asia/Seoul" }];
			const first = readPeerHealth(peers, 2);
			expect(first[0]).toMatchObject({ turns24h: { answered: 1, open: 0, failed: 0 }, openAlerts: 1 });
			const handle = readDb(path);
			const fd = openSync(path, "r+");
			writeSync(fd, Buffer.alloc(100, 0x41), 0, 100, 0);
			closeSync(fd);
			const damaged = readPeerHealth(peers, 2); // both reads fail inside the function and are swallowed
			expect(damaged[0]?.turns24h).toBeUndefined();
			expect(damaged[0]?.openAlerts).toBe(0);
			writeFileSync(path, sound);
			const after = readPeerHealth(peers, 2);
			expect(after[0]).toMatchObject({ turns24h: { answered: 1, open: 0, failed: 0 }, openAlerts: 1 });
			expect(readDb(path)).not.toBe(handle);
		});
	});

	describe("snapshot builds over peer databases", () => {
		function deps(home: string, now: number): SnapshotDeps {
			return stubSnapshotDeps({
				homeDir: home,
				now: () => now,
			});
		}

		test("a peer's handle holds the same statements after each build, however the clock moves", async () => {
			const home = join(dir, "own");
			const peerHome = join(dir, "peer");
			const peerDb = join(peerHome, "jabbu.db");
			for (const path of [join(home, "jabbu.db"), peerDb]) {
				mkdirSync(dirname(path), { recursive: true });
				openStore({ timezone: "Asia/Seoul", path, clock: { now: () => NOW }, redact: (text) => text }).close();
			}
			const peers = resolvePeers({ port: 1, peerHomes: [{ name: "bot-a", home: peerHome }] }, "Asia/Seoul");
			const statements = new Set<string>();
			const prototype = Database.prototype as unknown as { query: (sql: string, ...rest: unknown[]) => unknown };
			const original = prototype.query;
			prototype.query = function (this: Database, sql: string, ...rest: unknown[]) {
				if (this.filename === peerDb) statements.add(sql);
				return original.call(this, sql, ...rest);
			};
			try {
				const sizes: number[] = [];
				for (const build of [0, 1, 2]) {
					await buildSnapshot({ ...deps(home, NOW + build * 7 * MINUTE), peers });
					sizes.push(statements.size);
				}
				expect(sizes[0]).toBeGreaterThan(0);
				expect(new Set(sizes).size).toBe(1);
			} finally {
				prototype.query = original;
			}
		});
	});
});

// A kept directory scan must answer what `existsSync(agy marker)` + `newestSessionFile` answer after every change.
describe("dashboard-session-dir-scan", () => {
	const tempDir = useTempDirs();

	let root: string;
	let dir: string;
	beforeEach(() => {
		root = tempDir("session-dir-scan-");
		dir = join(root, "e1");
		mkdirSync(dir);
	});
	const oracle = (d: string) => ({
		agy: existsSync(join(d, "agy-conversation.json")),
		newest: existsSync(d) ? newestSessionFile(d) : undefined,
	});

	let tick = 0;
	/** Each call stamps `d` an hour or more in the past and later than the last stamp: a settled directory that changed. */
	const settle = (d: string): void => {
		tick += 1;
		const at = new Date(Date.now() - 3_600_000 * 24 + tick * 1_000);
		utimesSync(d, at, at);
	};
	const put = (name: string, text: string, ageSec: number): string => {
		const file = join(dir, name);
		writeFileSync(file, text);
		const at = new Date(Date.now() - ageSec * 1_000);
		utimesSync(file, at, at);
		return file;
	};

	describe("session directory scan", () => {
		test("matches the uncached answer after each kind of change", () => {
			const scan = createSessionDirScanner();
			const outside = join(root, "other.jsonl");
			writeFileSync(outside, "{}\n");
			// [what changed, the change, whether the directory's own entries changed (its mtime moves)]
			const steps: Array<[string, () => void, boolean]> = [
				["empty directory", () => {}, true],
				["a first session", () => void put("a.jsonl", "{}\n", 300), true],
				["a newer one", () => void put("b.jsonl", "{}\n", 100), true],
				["an empty newest file is skipped", () => void put("c.jsonl", "", 10), true],
				["the empty file gets content", () => void put("c.jsonl", "{}\n", 10), false],
				["an older file is written in place and becomes the newest", () => void put("a.jsonl", "{}\n{}\n", 1), false],
				["a non-jsonl file", () => void writeFileSync(join(dir, "notes.txt"), "x"), true],
				["a link out of the directory is no session", () => symlinkSync(outside, join(dir, "z.jsonl")), true],
				["a hardlinked newest is no session", () => linkSync(join(dir, "a.jsonl"), join(root, "alias.jsonl")), false],
				["the hardlink is removed", () => unlinkSync(join(root, "alias.jsonl")), false],
				["an agy pointer", () => void writeFileSync(join(dir, "agy-conversation.json"), "{}"), true],
				["the newest is deleted", () => unlinkSync(join(dir, "a.jsonl")), true],
				["the agy pointer is deleted", () => unlinkSync(join(dir, "agy-conversation.json")), true],
				["the directory is removed", () => rmSync(dir, { recursive: true }), false],
				["the directory is back and empty", () => mkdirSync(dir), true],
			];
			for (const [label, change, entriesChanged] of steps) {
				change();
				if (entriesChanged && existsSync(dir)) settle(dir);
				expect({ label, ...scan(dir) }).toEqual({ label, ...oracle(dir) });
				expect({ label, ...scan(dir) }).toEqual({ label, ...oracle(dir) });
			}
		});

		test("lists a settled directory once until it changes", () => {
			const listed: string[] = [];
			const scan = createSessionDirScanner(Date.now, (d) => {
				listed.push(d);
				return ["a.jsonl"];
			});
			put("a.jsonl", "{}\n", 5);
			settle(dir);
			scan(dir);
			scan(dir);
			scan(dir);
			expect(listed).toEqual([dir]);
			put("b.jsonl", "{}\n", 1);
			settle(dir);
			scan(dir);
			expect(listed).toEqual([dir, dir]);
		});

		test("a directory changed a moment ago is listed every time", () => {
			const listed: string[] = [];
			const scan = createSessionDirScanner(Date.now, (d) => {
				listed.push(d);
				return [];
			});
			scan(dir);
			scan(dir);
			expect(listed).toHaveLength(2);
		});

		test("a missing directory is not remembered", () => {
			const scan = createSessionDirScanner();
			const gone = join(root, "missing");
			expect(scan(gone)).toEqual({ agy: false, newest: undefined });
			mkdirSync(gone);
			put("a.jsonl", "{}\n", 5);
			writeFileSync(join(gone, "s.jsonl"), "{}\n");
			expect(scan(gone).newest).toBe(oracle(gone).newest);
		});

		test("forgets the oldest listings once it holds a very large number of directories", () => {
			const listed: string[] = [];
			const scan = createSessionDirScanner(Date.now, (d) => {
				listed.push(d);
				return [];
			});
			const dirs = Array.from({ length: 2_001 }, (_, i) => join(root, `d${i}`));
			for (const d of dirs) {
				mkdirSync(d);
				settle(d);
				scan(d);
			}
			expect(listed).toHaveLength(2_001);
			scan(dirs.at(-1) as string);
			expect(listed).toHaveLength(2_001);
			scan(dirs[0] as string);
			expect(listed).toHaveLength(2_002);
		});
	});

	describe("readEditOverlaps over kept directory scans", () => {
		const NOW = Date.parse("2026-11-25T03:00:00Z");

		/** A session jsonl in `d` whose one edit call wrote `path` a minute before NOW; its mtime is NOW (+ `lateSec`). */
		const sessionIn = (d: string, name: string, path: string, lateSec = 0): void => {
			const record = {
				type: "message",
				timestamp: new Date(NOW - 60_000).toISOString(),
				message: { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path } }] },
			};
			const file = join(d, name);
			writeFileSync(file, `${JSON.stringify(record)}\n`);
			utimesSync(file, NOW / 1000 + lateSec, NOW / 1000 + lateSec);
		};

		test("a new session file, a removed one and an agy pointer show up on the next snapshot", async () => {
			const [a, b] = [join(root, "a"), join(root, "b")];
			for (const d of [a, b]) mkdirSync(d);
			sessionIn(a, "s.jsonl", "/r/shared.ts");
			sessionIn(b, "s.jsonl", "/r/shared.ts");
			const db = new Database(join(root, "jabbu.db"), { strict: true });
			db.run("CREATE TABLE origins (origin_key TEXT, session_dir TEXT, session_file TEXT, updated_at INTEGER)");
			db.run("CREATE TABLE lanes (origin_key TEXT, name TEXT, status TEXT)");
			db.run("CREATE TABLE tasks (task_id TEXT, agent TEXT, host TEXT, status TEXT)");
			db.run("INSERT INTO origins VALUES ('oa', ?, NULL, 2)", [a]);
			db.run("INSERT INTO origins VALUES ('ob', ?, NULL, 1)", [b]);
			const snapshot = async () => {
				for (const d of [a, b]) settle(d);
				return (await readEditOverlaps({ db, now: NOW, peers: [], threads: [], listing: () => undefined })).overlaps;
			};
			try {
				expect((await snapshot())?.lines).toEqual(["파일 겹침 /r/shared.ts · oa ↔ ob"]);
				expect((await snapshot())?.lines).toEqual(["파일 겹침 /r/shared.ts · oa ↔ ob"]);
				// omp resumed `b` into a newer session file that edits something else: `b` no longer overlaps.
				sessionIn(b, "next.jsonl", "/r/other.ts", 30);
				expect(await snapshot()).toBeUndefined();
				unlinkSync(join(b, "next.jsonl"));
				expect((await snapshot())?.lines).toEqual(["파일 겹침 /r/shared.ts · oa ↔ ob"]);
				writeFileSync(join(a, "agy-conversation.json"), "{}");
				expect(await snapshot()).toEqual({ hints: {}, lines: [], agy: ["oa"] });
			} finally {
				db.close();
			}
		});
	});
});
