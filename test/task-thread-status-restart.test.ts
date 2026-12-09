import { describe, expect, test } from "bun:test";
import { DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { ChannelRegistry } from "../src/channel/registry";
import { taskThreadStatusSync } from "../src/daemon/task-thread-status";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { TaskLedger, TaskRow } from "../src/tasks/ledger";

const THREAD = "111111111111111111:222222222222222222";

/** A fake ledger + channel port shared by two sync instances: the second instance is a simulated restart. */
function rig() {
	let now = 1_000_000;
	let status: TaskRow["status"] = "working";
	let closedAt: number | null = null;
	const calls: Array<{ word: string; at: number }> = [];
	const logs: string[] = [];
	let nextError: Error | undefined;
	let followupsOpen = 0;
	const port = {
		platform: "discord",
		setThreadStatus: async (_target: unknown, word: string) => {
			calls.push({ word, at: now });
			if (nextError !== undefined) {
				const error = nextError;
				nextError = undefined;
				throw error;
			}
		},
	};
	const channels = {
		forConversation: () => ({ port, target: { conversationId: "111111111111111111" } }),
	} as unknown as ChannelRegistry;
	const tasks = {
		listActive: () => (status === "working" || status === "blocked" ? [{ threadRef: THREAD, status }] : []),
		listInReview: () => (status === "review" ? [{ threadRef: THREAD, status }] : []),
		listClosedSince: (since: number) =>
			closedAt !== null && closedAt >= since ? [{ threadRef: THREAD, status, closedAt }] : [],
	} as unknown as TaskLedger;
	const makeSync = () =>
		taskThreadStatusSync({
			tasks,
			channels,
			clock: { now: () => now },
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
			followups: { openCount: () => followupsOpen },
		});
	return {
		calls,
		logs,
		makeSync,
		advance: (ms: number) => {
			now += ms;
		},
		close: (next: "done" | "cancelled") => {
			status = next;
			closedAt = now;
		},
		setFollowupsOpen: (n: number) => {
			followupsOpen = n;
		},
		failNext: (error: Error) => {
			nextError = error;
		},
	};
}

describe("[TASK] thread rename across a restart (r70 F6)", () => {
	test("a fresh sync instance after the task closes still renames the thread [done]", async () => {
		const r = rig();
		const before = r.makeSync();
		await before();
		expect(r.calls).toEqual([{ word: "working", at: 1_000_000 }]);
		r.close("done");
		// Simulated restart: a new sync instance, same ledger, empty in-memory words.
		const after = r.makeSync();
		await after();
		expect(r.calls).toEqual([
			{ word: "working", at: 1_000_000 },
			{ word: "done", at: 1_000_000 },
		]);
		// The replay is one-shot: a later sweep asks nothing again.
		await after();
		expect(r.calls).toHaveLength(2);
	});

	test("a cancelled task's thread is replayed the same way", async () => {
		const r = rig();
		const before = r.makeSync();
		await before();
		r.close("cancelled");
		const after = r.makeSync();
		await after();
		expect(r.calls.map((c) => c.word)).toEqual(["working", "done"]);
	});

	test("a closed task with an open follow-up replays [waiting], then [done] once it closes", async () => {
		const r = rig();
		const before = r.makeSync();
		await before();
		r.setFollowupsOpen(1);
		r.close("done");
		const after = r.makeSync();
		await after();
		expect(r.calls.map((c) => c.word)).toEqual(["working", "waiting"]);
		r.setFollowupsOpen(0);
		await after();
		expect(r.calls.map((c) => c.word)).toEqual(["working", "waiting", "done"]);
	});

	test("a 429 on the replayed rename cools down in the new instance and retries after the Retry-After", async () => {
		const r = rig();
		const before = r.makeSync();
		await before();
		r.close("done");
		const after = r.makeSync();
		r.failNext(new DiscordRateLimitedError(60_000));
		await after();
		expect(r.calls.map((c) => c.word)).toEqual(["working", "done"]);
		// Inside the cooldown the replay is not asked again.
		r.advance(30_000);
		await after();
		expect(r.calls).toHaveLength(2);
		// After the cooldown the replay retries once and lands.
		r.advance(45_000);
		await after();
		expect(r.calls.map((c) => c.word)).toEqual(["working", "done", "done"]);
		expect(r.logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(1);
	});

	test("a task closed before the replay window is not replayed", async () => {
		const r = rig();
		const before = r.makeSync();
		await before();
		r.close("done");
		// More than the replay window passes before the restart: the thread stays as it was.
		r.advance(25 * 60 * 60_000);
		const after = r.makeSync();
		await after();
		expect(r.calls.map((c) => c.word)).toEqual(["working"]);
	});
});
