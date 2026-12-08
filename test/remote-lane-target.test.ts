import { describe, expect, test } from "bun:test";
import { remoteLaneSessionSizeOf } from "../src/lanes/remote-lane-target";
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

function sizeOf(input: {
	lane?: LaneRow;
	file?: string;
	stat?: { size: number; mtimeMs: number } | undefined;
	/** `null`: the ops have no statFiles at all. */
	statFiles?: TaskHostOps["statFiles"] | null;
	hostOpsFor?: (host: string | undefined) => TaskHostOps;
}): ReturnType<typeof remoteLaneSessionSizeOf> {
	const ops = {
		...(input.statFiles === null
			? {}
			: {
					statFiles: input.statFiles ?? (async () => ({ ok: true as const, value: [input.stat] })),
				}),
	} as TaskHostOps;
	return remoteLaneSessionSizeOf(
		{ getLaneByOrigin: () => input.lane },
		() => ({ openSessionFile: async () => input.file }),
		() => ({ hostOpsFor: input.hostOpsFor ?? (() => ops) }),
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
		);
		await expect(size("lane/test")).resolves.toBeUndefined();
		expect(opened).toBe(0);
	});

	test("a remote lane with no child is undefined", async () => {
		const size = sizeOf({
			lane: row({ host: HOST, repo: "r", remoteSessionDir: "/home/user/.omp/sessions" }),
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
