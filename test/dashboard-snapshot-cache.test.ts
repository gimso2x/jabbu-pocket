import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveView } from "../src/core/live-turn";
import { gatedLive, IDLE_RECHECK_MS, type LiveRead } from "../src/dashboard/live-gate";
import { type PeerInstall, resolvePeers } from "../src/dashboard/peers";
import { cacheSlowCommands, SLOW_COMMAND_TTL_MS } from "../src/dashboard/run-cache";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";
import {
	createSnapshotCache,
	createStampedSnapshotCache,
	homeChangeStamp,
	SNAPSHOT_MAX_AGE_MS,
	SNAPSHOT_TTL_MS,
} from "../src/dashboard/snapshot-cache";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { within } from "./helpers/within";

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
		const home = mkdtempSync(join(tmpdir(), "jabbu-stamp-"));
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
			rmSync(home, { recursive: true, force: true });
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
		const home = mkdtempSync(join(tmpdir(), "jabbu-live-gate-"));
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
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a running turn with nothing to show is re-read, never served from the idle cache (r48 W-F2)", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-live-gate-"));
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
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a failed read is not cached: the next call reads again and recovers", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-live-gate-"));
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
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("peer resolution memo", () => {
	test("a peer is read once while its config.json stays the same, also when it has none", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-peer-memo-"));
		try {
			const dashboard = { port: 1, peerHomes: [{ name: "bot-b", home }] };
			const first = resolvePeers(dashboard, "Asia/Seoul");
			expect(first[0]?.configError).toBeDefined();
			expect(resolvePeers(dashboard, "Asia/Seoul")[0]).toBe(first[0] as PeerInstall);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
