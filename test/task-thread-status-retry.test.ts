import { describe, expect, test } from "bun:test";
import { DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { ChannelRegistry } from "../src/channel/registry";
import { taskThreadStatusSync } from "../src/daemon/task-thread-status";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { TaskLedger, TaskRow } from "../src/tasks/ledger";

const THREAD = "111111111111111111:222222222222222222";

function rig() {
	let now = 1_000_000;
	let status: TaskRow["status"] = "working";
	const calls: Array<{ word: string; at: number }> = [];
	const logs: string[] = [];
	let nextError: Error | undefined;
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
	const row = () => ({ threadRef: THREAD, status }) as unknown as TaskRow;
	const sync = taskThreadStatusSync({
		tasks: { listActive: () => [row()], listInReview: () => [], listClosedSince: () => [] } as unknown as TaskLedger,
		channels,
		clock: { now: () => now },
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
		followups: { openCount: () => 0 },
	});
	return {
		sync,
		calls,
		logs,
		advance: (ms: number) => {
			now += ms;
		},
		setStatus: (next: TaskRow["status"]) => {
			status = next;
		},
		failNext: (error: Error) => {
			nextError = error;
		},
	};
}

describe("[TASK] thread rename 429 cooldown (r59 F3)", () => {
	test("a 429 queues the word with retryAt: no warn, no retry inside the cooldown, one retry after it", async () => {
		const r = rig();
		await r.sync();
		expect(r.calls).toEqual([{ word: "working", at: 1_000_000 }]);
		r.setStatus("blocked");
		r.failNext(new DiscordRateLimitedError(60_000));
		await r.sync();
		expect(r.calls).toEqual([
			{ word: "working", at: 1_000_000 },
			{ word: "waiting", at: 1_000_000 },
		]);
		expect(r.logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(1);
		expect(r.logs.filter((line) => line.includes("task_thread_status_failed"))).toEqual([]);
		// Inside the Retry-After the rename is not asked again.
		r.advance(30_000);
		await r.sync();
		expect(r.calls).toHaveLength(2);
		expect(r.logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(1);
		// After the cooldown the tick asks once and the word lands.
		r.advance(45_000);
		await r.sync();
		expect(r.calls).toEqual([
			{ word: "working", at: 1_000_000 },
			{ word: "waiting", at: 1_000_000 },
			{ word: "waiting", at: 1_075_000 },
		]);
	});

	test("while cooling, the pending word follows the newest desired word", async () => {
		const r = rig();
		await r.sync();
		expect(r.calls).toEqual([{ word: "working", at: 1_000_000 }]);
		r.setStatus("blocked");
		r.failNext(new DiscordRateLimitedError(60_000));
		await r.sync();
		expect(r.calls).toHaveLength(2);
		// The word flips back to what is shown, then to the refused word again, all inside the cooldown.
		r.setStatus("working");
		r.advance(30_000);
		await r.sync();
		r.setStatus("blocked");
		await r.sync();
		expect(r.calls).toHaveLength(2);
		// The retry asks for the newest word (waiting), not the word the flips left behind.
		r.advance(45_000);
		await r.sync();
		expect(r.calls).toEqual([
			{ word: "working", at: 1_000_000 },
			{ word: "waiting", at: 1_000_000 },
			{ word: "waiting", at: 1_075_000 },
		]);
	});

	test("a desired word that already matches the set word is not renamed early: the thread stays skipped until the Retry-After ends", async () => {
		const r = rig();
		await r.sync();
		r.setStatus("blocked");
		r.failNext(new DiscordRateLimitedError(60_000));
		await r.sync();
		expect(r.calls).toHaveLength(2);
		// The word flips back to what is already shown: nothing is asked, and the thread stays skipped.
		r.setStatus("working");
		r.advance(30_000);
		await r.sync();
		expect(r.calls).toHaveLength(2);
		// Past the Retry-After there is still nothing to ask: the refused word is no longer wanted.
		r.advance(90_000);
		await r.sync();
		expect(r.calls).toHaveLength(2);
	});
});
