import { describe, expect, test } from "bun:test";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import {
	laneRemoteTargetOf,
	makeRemoteLaneTargetFor,
	remoteLaneSessionSizeOf,
	remoteSessionDirForEpoch,
} from "../src/lanes/remote-lane-target";
import type { LaneRow } from "../src/lanes/status";
import type { TaskHostOps } from "../src/tasks/host";

const HOST = "h1";
const FILE = "/home/user/.omp/sessions/abc.jsonl";

function row(meta: Partial<LaneRow["meta"]>): LaneRow {
	return {
		name: "lane/test",
		title: "test",
		threadRef: "t",
		originKey: "lane/test",
		cwd: "/tmp",
		sessionDir: "/tmp/sessions",
		status: "working",
		history: [],
		meta: {
			startedAt: 0,
			lastProgressAt: 0,
			steerSeq: 0,
			...meta,
		},
		createdAt: 0,
		updatedAt: 0,
	};
}

describe("remoteSessionDirForEpoch", () => {
	const HOSTS: Record<string, DispatchHostConfig> = {
		h1: { ssh: "user@h1", laneSessionRoot: "/srv/jabbu/lanes" },
	};

	test("the remote session dir follows the origin epoch", () => {
		expect(remoteSessionDirForEpoch("/srv/jabbu/lanes/lane-1/e1", 2)).toBe("/srv/jabbu/lanes/lane-1/e2");
		expect(remoteSessionDirForEpoch("/srv/jabbu/lanes/lane-1/e1", 1)).toBe("/srv/jabbu/lanes/lane-1/e1");
	});

	test("a dir whose last component is not an epoch is left alone", () => {
		expect(remoteSessionDirForEpoch("/srv/jabbu/lanes/lane-1/session", 2)).toBe("/srv/jabbu/lanes/lane-1/session");
	});

	test("laneRemoteTargetOf derives e<N> from the epoch; without one it keeps the recorded dir", () => {
		const lane = row({ host: HOST, repo: "r", remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1" });
		expect(laneRemoteTargetOf(lane, HOSTS, 3)?.remoteSessionDir).toBe("/srv/jabbu/lanes/lane-1/e3");
		expect(laneRemoteTargetOf(lane, HOSTS)?.remoteSessionDir).toBe("/srv/jabbu/lanes/lane-1/e1");
	});

	test("makeRemoteLaneTargetFor reads the origin epoch on every call", () => {
		let epoch = 1;
		const lane = row({ host: HOST, repo: "r", remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1" });
		const targetFor = makeRemoteLaneTargetFor(
			() => ({ getLaneByOrigin: () => lane, getOrigin: () => ({ epoch }) }),
			() => HOSTS,
		);
		expect(targetFor("lane/test")?.remoteSessionDir).toBe("/srv/jabbu/lanes/lane-1/e1");
		epoch = 2; // `/new` bumped the ledger epoch
		expect(targetFor("lane/test")?.remoteSessionDir).toBe("/srv/jabbu/lanes/lane-1/e2");
	});
});

function sizeOf(input: {
	lane?: LaneRow;
	file?: string;
	stat?: { size: number; mtimeMs: number } | undefined;
	/** `null`: the ops have no statFiles at all. */
	statFiles?: TaskHostOps["statFiles"] | null;
	listSessionFiles?: TaskHostOps["listSessionFiles"];
	hostOpsFor?: (host: string | undefined) => TaskHostOps;
	hosts?: Record<string, DispatchHostConfig>;
}): ReturnType<typeof remoteLaneSessionSizeOf> {
	const ops = {
		...(input.statFiles === null
			? {}
			: {
					statFiles: input.statFiles ?? (async () => ({ ok: true as const, value: [input.stat] })),
				}),
		...(input.listSessionFiles === undefined ? {} : { listSessionFiles: input.listSessionFiles }),
	} as TaskHostOps;
	return remoteLaneSessionSizeOf(
		{ getLaneByOrigin: () => input.lane },
		() => ({ openSessionFile: async () => input.file }),
		() => ({ hostOpsFor: input.hostOpsFor ?? (() => ops) }),
		() => input.hosts ?? { h1: { ssh: "user@h1", laneSessionRoot: "/srv/jabbu/lanes" } },
	);
}

describe("remoteLaneSessionSizeOf", () => {
	test("a remote lane's session size comes from the driver-reported file, stat on its host", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/home/user/.omp/sessions" }),
			file: FILE,
			stat: { size: 33 * 1024 * 1024, mtimeMs: 0 },
		});
		await expect(size("lane/test")).resolves.toEqual({ file: FILE, bytes: 33 * 1024 * 1024 });
	});

	test("a local lane is undefined and never asks for a session file", async () => {
		let opened = 0;
		const size = remoteLaneSessionSizeOf(
			{ getLaneByOrigin: () => row({ repo: "r" }) },
			() => ({
				openSessionFile: async () => {
					opened += 1;
					return FILE;
				},
			}),
			() => ({ hostOpsFor: () => undefined as never }),
			() => ({ h1: { ssh: "user@h1" } }),
		);
		await expect(size("lane/test")).resolves.toBeUndefined();
		expect(opened).toBe(0);
	});

	test("a remote lane with no child and no list op is undefined", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/home/user/.omp/sessions" }),
		});
		await expect(size("lane/test")).resolves.toBeUndefined();
	});

	test("with no child, the newest listed session file is stat'ed (cold resume after a restart)", async () => {
		const newest = "/srv/jabbu/lanes/lane-1/e2/2026-12-09T00-00-00-000Z_aaa.jsonl";
		const older = "/srv/jabbu/lanes/lane-1/e1/2026-12-08T00-00-00-000Z_bbb.jsonl";
		let listedDir: string | undefined;
		let statPaths: readonly string[] | undefined;
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1" }),
			statFiles: async (paths) => {
				statPaths = paths;
				return {
					ok: true as const,
					value: paths.map((path) => (path === newest ? { size: 33 * 1024 * 1024, mtimeMs: 2 } : undefined)),
				};
			},
			listSessionFiles: async (dir) => {
				listedDir = dir;
				return {
					ok: true as const,
					value: [
						{ epochDir: "e2", path: newest, mtimeMs: 2, head: "" },
						{ epochDir: "e1", path: older, mtimeMs: 1, head: "" },
					],
				};
			},
		});
		await expect(size("lane/test")).resolves.toEqual({ file: newest, bytes: 33 * 1024 * 1024 });
		expect(listedDir).toBe("/srv/jabbu/lanes/lane-1");
		expect(statPaths).toEqual([newest]);
	});

	test("with no child and no listed session file, undefined", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1" }),
			listSessionFiles: async () => ({ ok: true as const, value: [] }),
		});
		await expect(size("lane/test")).resolves.toBeUndefined();
	});

	test("with no child and a failed listing, undefined", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1" }),
			listSessionFiles: async () => ({ ok: false as const, error: "host unreachable" }),
		});
		await expect(size("lane/test")).resolves.toBeUndefined();
	});

	test("with no child, undefined when the newest file cannot be stat'ed", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1" }),
			statFiles: async () => ({ ok: false as const, error: "host unreachable" }),
			listSessionFiles: async () => ({
				ok: true as const,
				value: [{ epochDir: "e2", path: "/srv/jabbu/lanes/lane-1/e2/x.jsonl", mtimeMs: 2, head: "" }],
			}),
		});
		await expect(size("lane/test")).resolves.toBeUndefined();
	});

	test("an unknown host is undefined, never a throw", async () => {
		const size = sizeOf({
			lane: row({ host: "gone", repo: "r", remoteSessionDir: "/home/user/.omp/sessions" }),
			file: FILE,
			hostOpsFor: () => {
				throw new Error("알 수 없는 호스트: gone");
			},
		});
		await expect(size("lane/test")).resolves.toBeUndefined();
	});

	test("a host without statFiles is undefined", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/home/user/.omp/sessions" }),
			file: FILE,
			statFiles: null,
		});
		await expect(size("lane/test")).resolves.toBeUndefined();
	});
});
