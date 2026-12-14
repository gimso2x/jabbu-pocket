import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../src/log";
import type { OmpFinal } from "../src/omp/driver";
import { exitMessage, keepTail, STDOUT_LAST_BYTES, stdoutLastOf } from "../src/omp/rpc-child";
import { RpcOmpDriver, type RpcOmpDriverOptions } from "../src/omp/rpc-driver";
import { runFailure } from "../src/omp/rpc-helpers";
import { DEFAULT_SETTLEMENT_RETRY_DELAYS_MS, readSettlementText } from "../src/omp/rpc-settle";
import { redact } from "../src/redact";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("rpc-child", () => {
	const bytes = (text: string) => Buffer.byteLength(text, "utf8");
	const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

	describe("stdoutLastOf", () => {
		test("keeps only the allowed fields of a frame and masks the error message", () => {
			const line = JSON.stringify({
				type: "message_update",
				id: "x",
				error: { message: "boom xoxb-TEST-0abc" },
				assistantMessageEvent: { delta: "secret body" },
				text: "private text",
			});
			const out = stdoutLastOf(line) as string;
			const parsed = JSON.parse(out) as Record<string, unknown>;
			expect(parsed.type).toBe("message_update");
			expect(parsed.id).toBe("x");
			expect(parsed).not.toHaveProperty("assistantMessageEvent");
			expect(parsed).not.toHaveProperty("text");
			expect(out).not.toContain("secret body");
			expect(out).not.toContain("xoxb-TEST");
		});

		test("undefined stays undefined", () => {
			expect(stdoutLastOf(undefined)).toBeUndefined();
		});

		test("a 200 KB non-JSON line is cut to the byte budget", () => {
			const out = stdoutLastOf("x".repeat(200_000)) as string;
			expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
		});

		test("a frame with a 100 KB string field is cut to the byte budget", () => {
			const out = stdoutLastOf(JSON.stringify({ type: "response", errorMessage: "e".repeat(100_000) })) as string;
			expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
			expect(JSON.parse(out).type).toBe("response");
		});

		test("a token straddling the byte limit is masked before the cut, so no piece of it survives", () => {
			const out = stdoutLastOf(`${"a".repeat(490)}xoxb-TEST-0${"z".repeat(50)}`) as string;
			expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
			expect(out).not.toContain("xoxb");
			expect(out).not.toContain("TEST-0");
		});

		test("multibyte text stays valid UTF-8 within the budget and a following token stays masked", () => {
			const out = stdoutLastOf(`${"가".repeat(170)}xoxb-TEST-0${"z".repeat(50)}`) as string;
			expect(bytes(out)).toBeLessThanOrEqual(STDOUT_LAST_BYTES);
			expect(out).not.toMatch(LONE_SURROGATE);
			expect(out).not.toContain("\uFFFD");
			expect(out).not.toContain("xoxb");
			expect(out).not.toContain("TEST-0");
		});
	});

	describe("keepTail", () => {
		test("text within the limit is unchanged", () => {
			expect(keepTail("short text", 100)).toBe("short text");
		});

		test("a cut that starts inside a token drops the token run", () => {
			const tail = "TEST-0abcdef rest of line";
			const out = keepTail(`prefix xoxb-${tail}`, tail.length);
			expect(out).not.toContain("TEST-0");
			expect(out).not.toContain("abcdef");
			expect(out).toContain("rest of line");
		});

		test("an orphan low surrogate at the cut edge is dropped", () => {
			const out = keepTail("ab😀 cd", 4); // the last 4 units start on the low half of the emoji
			expect(out).not.toMatch(LONE_SURROGATE);
			expect(out).toBe(" cd");
		});
	});

	describe("exitMessage", () => {
		test("empty stderr reports the lifetime instead of a blank", () => {
			const out = exitMessage({ code: 1, signal: null, uptimeMs: 42_000, stderr: "" });
			expect(out).toContain("omp exited (code 1)");
			expect(out).toContain("no stderr");
			expect(out).toContain("uptime 42s");
			expect(out).not.toMatch(/[:\s]$/);
		});

		test("a signal is named", () => {
			const out = exitMessage({ code: null, signal: "SIGKILL", uptimeMs: 1000, stderr: "  \n" });
			expect(out).toContain("by SIGKILL");
			expect(out).toContain("no stderr");
		});

		test("a non-empty stderr is the detail", () => {
			expect(exitMessage({ code: 1, signal: null, uptimeMs: 5, stderr: "kaboom\n" })).toBe(
				"omp exited (code 1): kaboom",
			);
		});
	});
});

describe("rpc-settle", () => {
	const tempDirs: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);
	afterAll(() => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	async function startPeerDriver(peer = new FakeOmpPeer(), extra: Partial<RpcOmpDriverOptions> = {}) {
		const dir = tempDir("jabbu-settle-");
		const logs: string[] = [];
		const driver = new RpcOmpDriver({
			ompExecutable: fakeOmpExecutable(dir),
			cwd: join(dir, "ws"),
			sessionDir: join(dir, "s"),
			spawn: peer.spawn,
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
			...extra,
		});
		await driver.start();
		const finals: OmpFinal[] = [];
		const waiters: Array<{ count: number; resolve: () => void }> = [];
		driver.onFinal((final) => {
			finals.push(final);
			for (const waiter of waiters.filter((w) => finals.length >= w.count)) waiter.resolve();
		});
		const untilFinals = (count: number): Promise<void> => {
			if (finals.length >= count) return Promise.resolve();
			const reached = Promise.withResolvers<void>();
			waiters.push({ count, resolve: reached.resolve });
			return reached.promise;
		};
		return { driver, peer, finals, untilFinals, logs };
	}

	describe("readSettlementText", () => {
		test("succeeds on the first attempt without waiting or retrying", async () => {
			const waits: number[] = [];
			const retries: number[] = [];
			const res = await readSettlementText({
				readText: async () => "first try",
				isExited: () => false,
				isStopped: () => false,
				wait: async (ms) => {
					waits.push(ms);
				},
				onRetry: (attempt) => retries.push(attempt),
			});
			expect(res).toEqual({ ok: true, text: "first try", attempts: 1 });
			expect(waits).toEqual([]);
			expect(retries).toEqual([]);
		});

		test("recovers on the 2nd or 3rd attempt after transient errors with default backoff schedule", async () => {
			let calls = 0;
			const waits: number[] = [];
			const retries: Array<[number, string]> = [];
			const res = await readSettlementText({
				readText: async () => {
					calls += 1;
					if (calls < 3) throw new Error(`transient-${calls}`);
					return null;
				},
				isExited: () => false,
				isStopped: () => false,
				wait: async (ms) => {
					waits.push(ms);
				},
				onRetry: (attempt, error) => retries.push([attempt, error]),
			});
			expect(res).toEqual({ ok: true, text: "", attempts: 3 });
			expect(waits).toEqual([...DEFAULT_SETTLEMENT_RETRY_DELAYS_MS]);
			expect(retries).toEqual([
				[1, "transient-1"],
				[2, "transient-2"],
			]);
		});

		test("stops immediately when child exits or driver stops (both before and after wait)", async () => {
			let exited = false;
			let calls = 0;
			const exitedBeforeWait = await readSettlementText({
				readText: async () => {
					calls += 1;
					exited = true;
					throw new Error("pipe closed");
				},
				isExited: () => exited,
				isStopped: () => false,
				wait: async () => {
					throw new Error("should not wait after exit");
				},
			});
			expect(exitedBeforeWait).toEqual({ ok: false, exited: true, error: "pipe closed", attempts: 1 });
			expect(calls).toBe(1);

			let stopped = false;
			const stoppedDuringWait = await readSettlementText({
				readText: async () => {
					throw new Error("timed out");
				},
				isExited: () => false,
				isStopped: () => stopped,
				wait: async () => {
					stopped = true;
				},
			});
			expect(stoppedDuringWait).toEqual({ ok: false, exited: false, error: "timed out", attempts: 1 });

			let exitedDuringWait = false;
			const afterWaitExit = await readSettlementText({
				readText: async () => {
					throw new Error("timed out");
				},
				isExited: () => exitedDuringWait,
				isStopped: () => false,
				wait: async () => {
					exitedDuringWait = true;
				},
			});
			expect(afterWaitExit).toEqual({ ok: false, exited: true, error: "timed out", attempts: 1 });
		});

		test("returns failed result after exhausting retries while child stays alive", async () => {
			let calls = 0;
			const waits: number[] = [];
			const res = await readSettlementText({
				readText: async () => {
					calls += 1;
					throw new Error("still busy");
				},
				isExited: () => false,
				isStopped: () => false,
				retryDelaysMs: [10, 20],
				wait: async (ms) => {
					waits.push(ms);
				},
			});
			expect(res).toEqual({ ok: false, exited: false, error: "still busy", attempts: 3 });
			expect(calls).toBe(3);
			expect(waits).toEqual([10, 20]);
		});
	});

	describe("RpcOmpDriver settlement retry & stopReason classification", () => {
		test("retries get_last_assistant_text without replaying prompt and recovers full text", async () => {
			const peer = new FakeOmpPeer();
			let reads = 0;
			peer.replies.set("get_last_assistant_text", () => {
				reads += 1;
				return reads === 1 ? { error: "temporary busy" } : { data: { text: "recovered answer" } };
			});
			const { driver, finals, untilFinals, logs } = await startPeerDriver(peer, {
				settlementRetryDelaysMs: [5, 10],
				settlementWait: async () => {},
			});
			try {
				const opRef = await driver.prompt("once");
				peer.push({ type: "prompt_result", id: opRef, agentInvoked: true, status: "completed", sessionSettled: true });
				await untilFinals(1);
				expect(finals).toEqual([{ opRef, status: "completed", text: "recovered answer" }]);
				expect(peer.commands.filter((c) => c.type === "prompt")).toHaveLength(1);
				expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toHaveLength(2);
				expect(logs.some((line) => line.includes("event=get_last_assistant_text_retry"))).toBe(true);
			} finally {
				await driver.stop();
			}
		});

		test("stops retrying settlement read immediately when child exits during retry wait", async () => {
			const peer = new FakeOmpPeer();
			peer.replies.set("get_last_assistant_text", () => ({ error: "temporary busy" }));
			const exited = Promise.withResolvers<void>();
			const { driver, finals, untilFinals } = await startPeerDriver(peer, {
				settlementRetryDelaysMs: [5, 10],
				settlementWait: async () => {
					peer.exit(9);
					await exited.promise;
				},
			});
			driver.onExit(() => exited.resolve());
			try {
				const opRef = await driver.prompt("go");
				peer.push({ type: "prompt_result", id: opRef, agentInvoked: true, status: "completed", sessionSettled: true });
				await untilFinals(1);
				expect(finals).toEqual([
					{ opRef, status: "error", text: "", error: expect.stringContaining("get_last_assistant_text failed") },
				]);
				expect(peer.commands.filter((c) => c.type === "get_last_assistant_text")).toHaveLength(1);
			} finally {
				await driver.stop();
			}
		});

		test("runFailure flags incomplete stopReasons (refusal, content_filter, length, max_tokens, cancelled)", () => {
			for (const reason of ["refusal", "content_filter", "length", "max_tokens"] as const) {
				expect(runFailure([{ role: "assistant", stopReason: reason }])).toEqual({
					status: "error",
					error: { message: `omp run ended with stopReason ${reason}` },
				});
				expect(runFailure([{ role: "assistant", stopReason: reason, errorMessage: "custom block" }])).toEqual({
					status: "error",
					error: { message: "custom block" },
				});
			}
			expect(runFailure([{ role: "assistant", stopReason: "cancelled" }])).toEqual({ status: "aborted" });
			for (const okReason of ["stop", "end_turn", "toolUse", "tool_use"]) {
				expect(runFailure([{ role: "assistant", stopReason: okReason }])).toBeUndefined();
			}
		});

		test("tail_wait ends with error when agent_end carries refusal or max_tokens, and aborted on cancelled", async () => {
			for (const [stopReason, expectedStatus] of [
				["refusal", "error"],
				["max_tokens", "error"],
				["cancelled", "aborted"],
			] as const) {
				const peer = new FakeOmpPeer();
				peer.replies.set("get_state", () => ({
					data: {
						sessionId: "fake-session",
						isStreaming: false,
						isCompacting: false,
						isSettled: false,
						queuedMessageCount: 0,
						messageCount: 0,
					},
				}));
				const { driver, finals, untilFinals } = await startPeerDriver(peer);
				const tailStarted = Promise.withResolvers<void>();
				const off = driver.onEvent((event) => {
					if (event.type === "tail_wait_start") {
						off();
						tailStarted.resolve();
					}
				});
				try {
					const opRef = await driver.prompt("go");
					peer.push({
						type: "prompt_result",
						id: opRef,
						agentInvoked: true,
						status: "completed",
						sessionSettled: false,
					});
					await tailStarted.promise;
					peer.push({
						type: "agent_end",
						messages: [{ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason }],
					});
					await untilFinals(1);
					expect(finals[0]?.status).toBe(expectedStatus);
					if (expectedStatus === "error") expect(finals[0]?.error).toContain(stopReason);
				} finally {
					await driver.stop();
				}
			}
		});
	});
});
