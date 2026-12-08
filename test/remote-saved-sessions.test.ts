import { describe, expect, test } from "bun:test";
import { remoteSavedSessionsOf } from "../src/lanes/remote-lane-target";
import type { LaneRow } from "../src/lanes/status";
import type { TaskHostOps } from "../src/tasks/host";
import type { ListedSessionFile } from "../src/tasks/remote-session-io";

const ORIGIN = "discord/dm/200000000000000001";

function lane(host: string | undefined, remoteSessionDir: string | undefined): LaneRow {
	return {
		name: "lane-1",
		meta: {
			...(host === undefined ? {} : { host }),
			...(remoteSessionDir === undefined ? {} : { remoteSessionDir }),
		},
	} as unknown as LaneRow;
}

function head(id: string, firstUser: string): string {
	return (
		[
			JSON.stringify({ type: "title", v: 1, title: "" }),
			JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-10-01T00:00:00Z" }),
			JSON.stringify({
				type: "message",
				id: "a",
				message: { role: "user", content: [{ type: "text", text: firstUser }] },
			}),
		].join("\n") + "\n"
	);
}

function build(options: {
	laneRow: LaneRow | undefined;
	hosts?: Record<string, { ssh: string }>;
	listed?: { ok: true; value: readonly ListedSessionFile[] } | { ok: false; error: string };
	hasOp?: boolean;
}): ReturnType<typeof remoteSavedSessionsOf> {
	const { laneRow, hosts, listed, hasOp = true } = options;
	const store = { getLaneByOrigin: () => laneRow };
	const ops = (
		hasOp
			? {
					listSessionFiles: async () => listed ?? { ok: true as const, value: [] as const },
				}
			: {}
	) as TaskHostOps;
	const lanes = { hostOpsFor: () => ops };
	return remoteSavedSessionsOf(
		store,
		() => hosts ?? { node2: { ssh: "node2" } },
		() => lanes,
	);
}

describe("r67 F3: remoteSavedSessionsOf", () => {
	test("a remote lane's files are described from their heads, newest first", async () => {
		const list = build({
			laneRow: lane("node2", "/remote/node2/sess/lane-1"),
			listed: {
				ok: true,
				value: [
					{
						epochDir: "e2",
						path: "/remote/node2/sess/lane-1/e2/2026_22222222-bbbb.jsonl",
						mtimeMs: 1_800_000_000_000,
						head: head("22222222-bbbb", "최근 작업"),
					},
					{
						epochDir: "e1",
						path: "/remote/node2/sess/lane-1/e1/2026_11111111-aaaa.jsonl",
						mtimeMs: 1_700_000_000_000,
						head: "",
					},
				],
			},
		});
		const sessions = await list(ORIGIN);
		expect(sessions).toEqual([
			{
				file: "/remote/node2/sess/lane-1/e2/2026_22222222-bbbb.jsonl",
				id: "22222222-bbbb",
				epochDir: "e2",
				modifiedAt: 1_800_000_000_000,
				preview: "최근 작업",
			},
			{
				file: "/remote/node2/sess/lane-1/e1/2026_11111111-aaaa.jsonl",
				id: "2026_11111111-aaaa",
				epochDir: "e1",
				modifiedAt: 1_700_000_000_000,
				preview: "",
			},
		]);
	});

	test("undefined for a local lane, an unconfigured host, no list op, or a failed list", async () => {
		const local = build({ laneRow: lane(undefined, undefined) });
		expect(await local(ORIGIN)).toBeUndefined();
		const unconfigured = build({ laneRow: lane("node9", "/remote/node9/sess"), hosts: { node2: { ssh: "node2" } } });
		expect(await unconfigured(ORIGIN)).toBeUndefined();
		const noLane = build({ laneRow: undefined });
		expect(await noLane(ORIGIN)).toBeUndefined();
		const noOp = build({ laneRow: lane("node2", "/remote/node2/sess"), hasOp: false });
		expect(await noOp(ORIGIN)).toBeUndefined();
		const failed = build({
			laneRow: lane("node2", "/remote/node2/sess"),
			listed: { ok: false, error: "host unreachable: boom" },
		});
		expect(await failed(ORIGIN)).toBeUndefined();
	});

	test("a throwing op is undefined, never a throw", async () => {
		const store = { getLaneByOrigin: () => lane("node2", "/remote/node2/sess") };
		const ops = {
			listSessionFiles: async (): Promise<never> => {
				throw new Error("boom");
			},
		} as unknown as TaskHostOps;
		const list = remoteSavedSessionsOf(
			store,
			() => ({ node2: { ssh: "node2" } }),
			() => ({ hostOpsFor: () => ops }),
		);
		expect(await list(ORIGIN)).toBeUndefined();
	});
});
