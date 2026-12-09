import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { ProcessRunner, RunProcessResult } from "../src/dispatch/omp";
import { gcRemoteSessions, pruneRemoteSessions, type RemoteGcLane } from "../src/ops/gc-remote";
import type { Store } from "../src/store/db";
import type { TaskHostOps } from "../src/tasks/host";
import type { SessionFileStat } from "../src/tasks/remote-session-io";

const CUTOFF = 1_750_000_000_000;
const STALE = 1_700_000_000_000;
const FRESH = 1_800_000_000_000;

function stat(epochDir: string, path: string, mtimeMs: number): SessionFileStat {
	return { epochDir, path, mtimeMs };
}

function lane(overrides: Partial<RemoteGcLane> & { originKey: string }): RemoteGcLane {
	return {
		epoch: 5,
		sessionFile: null,
		host: "node2",
		remoteSessionDir: "/remote/node2/sess/e1",
		...overrides,
	};
}

function fakeOps(listed: readonly SessionFileStat[], removed: string[]): TaskHostOps {
	return {
		listRemoteSessionFileStats: async () => ({ ok: true as const, value: listed }),
		removeSession: async (path: string) => {
			removed.push(path);
			return { ok: true as const, value: null };
		},
	} as unknown as TaskHostOps;
}

describe("r67 F4: pruneRemoteSessions", () => {
	test("main layout (all in e1): stale files go, the live file stays, the dir stays", async () => {
		const removed: string[] = [];
		const files = [
			stat("e1", "/remote/node2/sess/e1/2026_old.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_older.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_live.jsonl", FRESH),
		];
		const result = await pruneRemoteSessions({
			lanes: [lane({ originKey: "discord/dm/1" })],
			cutoff: CUTOFF,
			opsFor: () => fakeOps(files, removed),
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1/2026_old.jsonl", "/remote/node2/sess/e1/2026_older.jsonl"]);
		expect(result.retained).toEqual(["/remote/node2/sess/e1/2026_live.jsonl"]);
		expect(result.skipped).toEqual([]);
		expect(removed).toEqual(result.removed);
	});

	test("main layout, idle lane: the live file (newest in e1) is kept even when stale", async () => {
		const removed: string[] = [];
		const files = [
			stat("e1", "/remote/node2/sess/e1/2026_old.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_live.jsonl", STALE + 1000),
		];
		const result = await pruneRemoteSessions({
			lanes: [lane({ originKey: "discord/dm/1" })],
			cutoff: CUTOFF,
			opsFor: () => fakeOps(files, removed),
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1/2026_old.jsonl"]);
		expect(result.retained).toEqual(["/remote/node2/sess/e1/2026_live.jsonl"]);
	});

	test("epoch dirs: a wholly stale dir goes whole, a mixed dir loses only its stale files, the live dir stays", async () => {
		const removed: string[] = [];
		const files = [
			stat("e1", "/remote/node2/sess/e1/2026_a.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_b.jsonl", STALE),
			stat("e2", "/remote/node2/sess/e2/2026_c.jsonl", STALE),
			stat("e2", "/remote/node2/sess/e2/2026_d.jsonl", FRESH),
			stat("e5", "/remote/node2/sess/e5/2026_live.jsonl", FRESH),
		];
		const result = await pruneRemoteSessions({
			lanes: [lane({ originKey: "discord/dm/1", remoteSessionDir: "/remote/node2/sess/e5" })],
			cutoff: CUTOFF,
			opsFor: () => fakeOps(files, removed),
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1", "/remote/node2/sess/e2/2026_c.jsonl"]);
		expect(result.retained).toEqual(["/remote/node2/sess/e2/2026_d.jsonl", "/remote/node2/sess/e5/2026_live.jsonl"]);
		expect(result.skipped).toEqual([]);
	});

	test("a pinned file's epoch is kept: neighbours go, the pinned file stays", async () => {
		const removed: string[] = [];
		const pinned = "/remote/node2/sess/e3/2026_pinned.jsonl";
		const files = [
			stat("e3", pinned, STALE),
			stat("e3", "/remote/node2/sess/e3/2026_other.jsonl", STALE),
			stat("e5", "/remote/node2/sess/e5/2026_live.jsonl", FRESH),
		];
		const result = await pruneRemoteSessions({
			lanes: [lane({ originKey: "discord/dm/1", remoteSessionDir: "/remote/node2/sess/e5", sessionFile: pinned })],
			cutoff: CUTOFF,
			opsFor: () => fakeOps(files, removed),
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e3/2026_other.jsonl"]);
		expect(result.retained).toEqual([pinned, "/remote/node2/sess/e5/2026_live.jsonl"]);
	});

	test("the live-file fallback reads the epoch-current dir, not the frozen e1 (r70 F1)", async () => {
		const removed: string[] = [];
		const files = [
			stat("e1", "/remote/node2/sess/e1/2026_old.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_newer.jsonl", STALE + 1000),
			stat("e5", "/remote/node2/sess/e5/2026_live.jsonl", FRESH),
		];
		const result = await pruneRemoteSessions({
			lanes: [lane({ originKey: "discord/dm/1", sessionDir: "/remote/node2/sess/e5" })],
			cutoff: CUTOFF,
			opsFor: () => fakeOps(files, removed),
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1"]);
		expect(result.retained).toEqual(["/remote/node2/sess/e5/2026_live.jsonl"]);
	});

	test("dry run lists removals without calling remove", async () => {
		const removed: string[] = [];
		const files = [
			stat("e1", "/remote/node2/sess/e1/2026_old.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_live.jsonl", FRESH),
		];
		const result = await pruneRemoteSessions({
			lanes: [lane({ originKey: "discord/dm/1" })],
			cutoff: CUTOFF,
			dryRun: true,
			opsFor: () => fakeOps(files, removed),
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1/2026_old.jsonl"]);
		expect(removed).toEqual([]);
	});

	test("skips: unknown host, missing op, failed list, failed remove — the rest still prunes", async () => {
		const removed: string[] = [];
		const files = [
			stat("e1", "/remote/node2/sess/e1/2026_old.jsonl", STALE),
			stat("e1", "/remote/node2/sess/e1/2026_live.jsonl", FRESH),
		];
		const failingList = {
			listRemoteSessionFileStats: async () => ({ ok: false as const, error: "host unreachable" }),
		} as unknown as TaskHostOps;
		const failingRemove = {
			listRemoteSessionFileStats: async () => ({ ok: true as const, value: files }),
			removeSession: async () => ({ ok: false as const, error: "rm failed" }),
		} as unknown as TaskHostOps;
		const result = await pruneRemoteSessions({
			lanes: [
				lane({ originKey: "discord/dm/1", host: "node9" }),
				lane({ originKey: "discord/dm/2" }),
				lane({ originKey: "discord/dm/3", host: "node3" }),
			],
			cutoff: CUTOFF,
			opsFor: (host) => {
				if (host === "node9") return undefined;
				if (host === "node2") return failingList;
				return failingRemove;
			},
		});
		expect(result.removed).toEqual([]);
		expect(result.skipped).toEqual([
			"/remote/node2/sess",
			"/remote/node2/sess",
			"/remote/node2/sess/e1/2026_old.jsonl",
		]);
		// The third lane's failed remove did not stop the pass: nothing else was listed for it.
		expect(removed).toEqual([]);
	});
});

describe("r67 F4: gcRemoteSessions", () => {
	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-gc-remote-"));
		store = openBotStore(join(dir, "jabbu.db"), { now: () => 1_000_000 }, "Asia/Seoul");
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("a seeded remote lane prunes through its host; an unconfigured host is skipped", async () => {
		const originKey = "discord/dm/200000000000000001";
		store.insertLane({
			name: "lane-1",
			title: "lane",
			threadRef: "111:222222222222222222",
			originKey,
			cwd: dir,
			sessionDir: join(dir, "sessions", "lane-1"),
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				host: "node2",
				remoteSessionDir: "/remote/node2/sess/e1",
			},
		});
		// Epoch 3 with a pinned file in e1.
		store.newEpoch(originKey, "/remote/node2/sess/e1", undefined, "/remote/node2/sess/e1/2026_live.jsonl");
		store.newEpoch(originKey, "/remote/node2/sess/e1", undefined, "/remote/node2/sess/e1/2026_live.jsonl");
		const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			const words = cmd
				.slice(7)
				.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
			calls.push(words);
			if (words[0] === "python3")
				return {
					code: 0,
					stdout: [
						`F ${STALE} ${b64("e1")} ${b64("/remote/node2/sess/e1/2026_old.jsonl")}`,
						`F ${FRESH} ${b64("e1")} ${b64("/remote/node2/sess/e1/2026_live.jsonl")}`,
					].join("\n"),
					timedOut: false,
				} satisfies RunProcessResult;
			return { code: 0, stdout: "", timedOut: false } satisfies RunProcessResult;
		};
		const result = await gcRemoteSessions({
			homeDir: dir,
			dispatchHosts: { node2: { ssh: "node2" } },
			cutoff: CUTOFF,
			run,
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1/2026_old.jsonl"]);
		expect(result.retained).toEqual(["/remote/node2/sess/e1/2026_live.jsonl"]);
		expect(result.skipped).toEqual([]);
		expect(calls.some((words) => words[0] === "rm" && words.includes("/remote/node2/sess/e1/2026_old.jsonl"))).toBe(
			true,
		);
		expect(calls.some((words) => words[0] === "rm" && words.includes("/remote/node2/sess/e1/2026_live.jsonl"))).toBe(
			false,
		);
	});

	test("a closed lane's previous epochs prune like an open lane's (r70 F1)", async () => {
		const originKey = "discord/dm/200000000000000001";
		store.insertLane({
			name: "lane-1",
			title: "lane",
			threadRef: "111:222222222222222222",
			originKey,
			cwd: dir,
			sessionDir: join(dir, "sessions", "lane-1"),
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				host: "node2",
				remoteSessionDir: "/remote/node2/sess/e1",
			},
		});
		// Epoch 3 with a pinned file in e1, then the lane closes (working -> done-claimed -> closed).
		store.newEpoch(originKey, "/remote/node2/sess/e1", undefined, "/remote/node2/sess/e1/2026_live.jsonl");
		store.newEpoch(originKey, "/remote/node2/sess/e1", undefined, "/remote/node2/sess/e1/2026_live.jsonl");
		store.transitionLane("lane-1", "done-claimed", { event: "claim" });
		store.transitionLane("lane-1", "closed", { event: "close" });
		expect(store.getLane("lane-1")?.status).toBe("closed");
		const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			const words = cmd
				.slice(7)
				.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
			calls.push(words);
			if (words[0] === "python3")
				return {
					code: 0,
					stdout: [
						`F ${STALE} ${b64("e1")} ${b64("/remote/node2/sess/e1/2026_old.jsonl")}`,
						`F ${FRESH} ${b64("e1")} ${b64("/remote/node2/sess/e1/2026_live.jsonl")}`,
					].join("\n"),
					timedOut: false,
				} satisfies RunProcessResult;
			return { code: 0, stdout: "", timedOut: false } satisfies RunProcessResult;
		};
		const result = await gcRemoteSessions({
			homeDir: dir,
			dispatchHosts: { node2: { ssh: "node2" } },
			cutoff: CUTOFF,
			run,
		});
		expect(result.removed).toEqual(["/remote/node2/sess/e1/2026_old.jsonl"]);
		expect(result.retained).toEqual(["/remote/node2/sess/e1/2026_live.jsonl"]);
		expect(result.skipped).toEqual([]);
		expect(calls.some((words) => words[0] === "rm" && words.includes("/remote/node2/sess/e1/2026_old.jsonl"))).toBe(
			true,
		);
		expect(calls.some((words) => words[0] === "rm" && words.includes("/remote/node2/sess/e1/2026_live.jsonl"))).toBe(
			false,
		);
	});

	test("no ledger, or no remote lanes, prunes nothing", async () => {
		const empty = mkdtempSync(join(tmpdir(), "jabbu-gc-remote-empty-"));
		try {
			const result = await gcRemoteSessions({ homeDir: empty, cutoff: CUTOFF });
			expect(result).toEqual({ removed: [], retained: [], skipped: [] });
			const seeded = await gcRemoteSessions({ homeDir: dir, cutoff: CUTOFF });
			expect(seeded).toEqual({ removed: [], retained: [], skipped: [] });
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});
});
