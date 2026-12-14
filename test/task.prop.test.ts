import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { ChannelRegistry } from "../src/channel/registry";
import { taskThreadStatusSync } from "../src/daemon/task-thread-status";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { TaskLedger, TaskRow } from "../src/tasks/ledger";
import { assertAsyncProp } from "./helpers/prop";
import { type GateRig, gateQaExhaustedReason, makeGateRig, runGateWithQaStarts } from "./helpers/task-gate-rig";

// r42 F7 (property): however many QA starts were already used, the gate never restarts for the same tip once
// the run ends — the exhausted notice is what `pending()` reads, so it must be there exactly when the run
// ended on the exhausted claim.
describe("TaskGateRunner second-kind exhaustion properties (r42 F7)", () => {
	test("after the run ends, pending() is false; the exhausted notice is present exactly when both QA starts were used", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.integer({ min: 0, max: 2 }), async (qaStartsUsed) => {
				const rig: GateRig = makeGateRig();
				try {
					const { runner, end, rt } = await runGateWithQaStarts(rig, qaStartsUsed);
					const notices = rig.ledger.require(rig.row.taskId).notices;
					const exhausted = `gate:${rig.tip}:${rt}:exhausted` in notices;
					const pending = await runner.pending(rig.ledger.require(rig.row.taskId), rig.policy);
					if (pending) throw new Error(`qaStartsUsed=${qaStartsUsed}: pending() is true after the run ended`);
					if (qaStartsUsed === 2) {
						if (!exhausted) throw new Error("both QA starts used but no exhausted notice");
						if (!end.blockers.includes(gateQaExhaustedReason()))
							throw new Error(`expected the exhausted reason in ${JSON.stringify(end.blockers)}`);
					} else {
						if (exhausted) throw new Error(`qaStartsUsed=${qaStartsUsed}: exhausted notice without an exhausted claim`);
						if (end.blockers.includes(gateQaExhaustedReason()))
							throw new Error(`expected no exhausted reason in ${JSON.stringify(end.blockers)}`);
					}
				} finally {
					rig.cleanup();
				}
			}),
			// 8 runs: the fixed seed needs that many to cover the whole {0, 1, 2} domain.
			8,
		);
	}, 30_000);
});

describe("task-thread-status.prop", () => {
	const THREAD = "111111111111111111:222222222222222222";

	type Outcome = "ok" | "rate" | "fail";

	const stepArb = fc.record({
		advance: fc.integer({ min: 0, max: 120_000 }),
		outcome: fc.constantFrom<Outcome>("ok", "rate", "fail"),
		word: fc.constantFrom<"working" | "waiting">("working", "waiting"),
		retryAfterMs: fc.constantFrom(0, 1_000, 30_000, 60_000, 120_000),
	});

	describe("[TASK] thread rename 429 queue properties (r59 F3)", () => {
		test("a 429 is never retried before its Retry-After, never warns, and a retry always carries the newest word", async () => {
			await assertAsyncProp(
				fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 12 }), async (steps) => {
					let now = 1_000_000;
					let status: TaskRow["status"] = "working";
					const calls: Array<{ word: string; at: number; outcome: Outcome; retryAfterMs: number; desired: string }> =
						[];
					const logs: string[] = [];
					let nextOutcome: Outcome = "ok";
					let nextRetryAfterMs = 0;
					const port = {
						platform: "discord",
						setThreadStatus: async (_target: unknown, word: string) => {
							const outcome = nextOutcome;
							const retryAfterMs = nextRetryAfterMs;
							nextOutcome = "ok";
							calls.push({
								word,
								at: now,
								outcome,
								retryAfterMs,
								desired: status === "working" ? "working" : "waiting",
							});
							if (outcome === "rate") throw new DiscordRateLimitedError(retryAfterMs);
							if (outcome === "fail") throw new DiscordCallError("definitive", "discord_http_500", 500);
						},
					};
					const channels = {
						forConversation: () => ({ port, target: { conversationId: "111111111111111111" } }),
					} as unknown as ChannelRegistry;
					const sync = taskThreadStatusSync({
						tasks: {
							listActive: () => [{ threadRef: THREAD, status }] as unknown as TaskRow[],
							listInReview: () => [],
							listClosedSince: () => [],
						} as unknown as TaskLedger,
						channels,
						clock: { now: () => now },
						log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
						followups: { openCount: () => 0 },
					});
					for (const step of steps) {
						now += step.advance;
						status = step.word === "working" ? "working" : "blocked";
						nextOutcome = step.outcome;
						nextRetryAfterMs = step.retryAfterMs;
						await sync();
					}
					// A 429 is never retried before its Retry-After ends.
					for (let i = 1; i < calls.length; i++) {
						const prev = calls[i - 1] as (typeof calls)[number];
						const call = calls[i] as (typeof calls)[number];
						if (prev.outcome === "rate") expect(call.at).toBeGreaterThanOrEqual(prev.at + prev.retryAfterMs);
					}
					// Every rename asks for the word desired when it is asked, never a stale queued one.
					for (const call of calls) expect(call.word).toBe(call.desired);
					// A 429 logs info once and never warns; a plain failure warns.
					expect(logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(
						calls.filter((call) => call.outcome === "rate").length,
					);
					expect(logs.filter((line) => line.includes("task_thread_status_failed"))).toHaveLength(
						calls.filter((call) => call.outcome === "fail").length,
					);
				}),
			);
		});
	});
});
