import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	coldResumeContextBlock,
	coldResumeTokens,
	formatColdResumeNotice,
	formatLargeLaneSessionNotice,
	ROTATION_BLOCK_MAX_CHARS,
	SESSION_ROTATE_MAX_BYTES,
} from "../src/core/mailbox-cold-resume";
import { HANDOFF_CONTEXT_HEADER } from "../src/core/mailbox-handoff";
import { ROTATION_CONTEXT_HEADER } from "../src/core/mailbox-thread-context";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { laneOriginKey, monitorOrigin, taskOriginKey } from "../src/core/origin-prefixes";
import { type InboundRecord, parseCommand } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { INJECT_TARGET_HEAD } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import { recordSpawnPrompt } from "../src/turn/cache-miss-cause";
import { ColdResumeHarness, MIN, MODEL, ORIGIN, usageEvent } from "./helpers/cold-resume-harness";

describe("mailbox-cold-resume", () => {
	let h: ColdResumeHarness;

	afterEach(async () => {
		await h.close();
	});

	const rotationLogs = (): string[] => h.logs("epoch_new").filter((line) => line.includes("reason=cold_resume"));
	const epochOf = (origin = ORIGIN): number | undefined => h.store.getOrigin(origin)?.epoch;
	/** The prompt calls without the leading `[inject 대상]` block, so each test sees only the blocks it is about. */
	const promptsOf = (): string[] =>
		h.drivers.flatMap((driver) =>
			driver.calls
				.filter((call) => call.startsWith("prompt:"))
				.map((call) => call.replace(new RegExp(`^prompt:\\${INJECT_TARGET_HEAD}[^\n]*\n\n`), "prompt:")),
		);

	/** A turn that leaves a baseline of `prefix` tokens, then `idleMin` quiet minutes. */
	async function idleConversation(prefix: number, idleMin: number, origin = ORIGIN): Promise<void> {
		h.events = [usageEvent(prefix - 1_000, 1_000)];
		await h.turn("첫 질문", origin);
		h.clock.advance(idleMin * MIN);
	}

	/** A real omp session file of `origin` epoch 1 whose last record is an assistant call at `at`. */
	function writeSessionFile(origin: string, at: number, prefix: number, trailing: object[] = []): string {
		const file = join(h.sessionDir(origin, 1), "2026-11-27T00-00-00-000Z_cafe0001.jsonl");
		mkdirSync(dirname(file), { recursive: true });
		const records = [
			{ type: "session", id: "cafe0001", timestamp: new Date(at - MIN).toISOString() },
			{ type: "message", timestamp: new Date(at - MIN).toISOString(), message: { role: "user", content: [] } },
			{
				type: "message",
				timestamp: new Date(at).toISOString(),
				message: {
					role: "assistant",
					content: [],
					provider: "anthropic",
					model: MODEL,
					usage: { input: 3, output: 5, cacheRead: prefix - 1_000, cacheWrite: 1_000, cost: { cacheWrite: 0.006 } },
				},
			},
			...trailing,
		];
		writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
		return file;
	}

	describe("cold-resume rotation", () => {
		test("AC-1: a 101k conversation idle 61 minutes starts its new turn in a new epoch's session dir", async () => {
			h = new ColdResumeHarness({ tokens: 100_000 });
			await idleConversation(101_000, 61);
			const record = await h.turn("돌아왔어");
			expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 1), h.sessionDir(ORIGIN, 2)]);
			expect(epochOf()).toBe(2);
			expect(rotationLogs()).toHaveLength(1);
			expect(rotationLogs()[0]).toMatch(/prefix=101000/);
			expect(h.rotated).toEqual([
				expect.objectContaining({ originKey: ORIGIN, threadRef: record.threadRef, prefixTokens: 101_000 }),
			]);
		});

		describe("AC-2: no rotation below the thresholds or without the option", () => {
			const cases: Array<[string, number | undefined, number, number]> = [
				["99k", 100_000, 99_000, 61],
				["59 minutes", 100_000, 101_000, 59],
				["coldResumeRotateTokens 0", 0, 101_000, 61],
				["no mailbox option", undefined, 101_000, 61],
			];
			for (const [name, tokens, prefix, idleMin] of cases) {
				test(name, async () => {
					h = new ColdResumeHarness(tokens === undefined ? {} : { tokens });
					await idleConversation(prefix, idleMin);
					await h.turn("돌아왔어");
					expect(epochOf()).toBe(1);
					expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 1)]);
					expect(rotationLogs()).toHaveLength(0);
					expect(h.rotated).toHaveLength(0);
				});
			}
		});

		describe("AC-3: only chat conversations rotate", () => {
			const origins: Array<[string, string]> = [
				["monitor", monitorOrigin("abc12345")],
				["TASK", taskOriginKey("worker-1")],
				["lane", laneOriginKey("login-fix")],
			];
			for (const [name, origin] of origins) {
				test(`${name} origin keeps its epoch`, async () => {
					h = new ColdResumeHarness({ tokens: 100_000 });
					await idleConversation(150_000, 120, origin);
					await h.turn("again", origin);
					expect(epochOf(origin)).toBe(1);
					expect(rotationLogs()).toHaveLength(0);
					expect(h.rotated).toHaveLength(0);
				});
			}

			test("an agy bot's daemon hands the mailbox no threshold", async () => {
				expect(coldResumeTokens({ agent: "agy" })).toBe(0);
				expect(coldResumeTokens({ agent: "agy", coldResumeRotateTokens: 50_000 })).toBe(0);
				expect(coldResumeTokens({})).toBe(150_000);
				expect(coldResumeTokens({ coldResumeRotateTokens: 0 })).toBe(0);
				expect(coldResumeTokens({ agent: "omp", coldResumeRotateTokens: 70_000 })).toBe(70_000);
				h = new ColdResumeHarness({ tokens: coldResumeTokens({ agent: "agy" }) });
				await idleConversation(150_000, 120);
				await h.turn("again");
				expect(epochOf()).toBe(1);
			});
		});

		test("AC-4: the rotated first prompt carries the previous epoch's exchanges whole, names no session file, and ends with the request", async () => {
			h = new ColdResumeHarness({ tokens: 100_000 });
			const previousFile = writeSessionFile(ORIGIN, h.clock.now() - 5 * MIN, 101_000);
			const longAnswer = "가나다라마바사아자차".repeat(30); // 300 Korean characters
			h.respond = () => longAnswer;
			await idleConversation(101_000, 61);
			await h.turn("지금 요청입니다");
			const rotatedPrompt = promptsOf().at(-1) ?? "";
			expect(rotatedPrompt.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}\n`)).toBe(true);
			expect(rotatedPrompt).toContain("- 받은 질문(");
			expect(rotatedPrompt).toContain(`${longAnswer}`);
			// The raw previous session file is never named: its live attachment handles must not reach the prompt.
			expect(rotatedPrompt).not.toContain("이전 세션 파일");
			expect(rotatedPrompt).not.toContain(previousFile);
			expect(rotatedPrompt.endsWith("\n\n[현재 요청]\n지금 요청입니다")).toBe(true);
			const block = rotatedPrompt.slice("prompt:".length, rotatedPrompt.indexOf("\n\n[현재 요청]\n"));
			expect(block.length).toBeLessThanOrEqual(ROTATION_BLOCK_MAX_CHARS);
			// The turn after the rotated one carries no rotation block.
			await h.turn("다음 요청");
			expect(promptsOf().at(-1)).toBe("prompt:[현재 요청]\n다음 요청");
		});

		test("AC-4: a block over 8000 characters drops the oldest exchanges first", async () => {
			h = new ColdResumeHarness({ tokens: 100_000 });
			h.respond = (prompt) => `답:${prompt.at(-1)}${"긴".repeat(990)}`;
			h.events = [usageEvent(100_000, 1_000)];
			for (const tag of ["1", "2", "3", "4", "5"]) await h.turn(`질문${"길".repeat(990)}${tag}`);
			h.clock.advance(61 * MIN);
			await h.turn("지금");
			const rotatedPrompt = promptsOf().at(-1) ?? "";
			const block = rotatedPrompt.slice("prompt:".length, rotatedPrompt.indexOf("\n\n[현재 요청]\n"));
			expect(block.length).toBeLessThanOrEqual(ROTATION_BLOCK_MAX_CHARS);
			expect(block).toContain("답:5");
			expect(block).not.toContain("답:1");
		});

		test("AC-4b: the pending row survives the rotation in the new epoch, is sent once, and its delivery follows", async () => {
			h = new ColdResumeHarness({ tokens: 100_000 });
			await idleConversation(101_000, 61);
			const record = await h.turn("돌아와서 한 번만 보내야 함");
			const row = h.store.getInbound(record.platformMessageId);
			expect(row?.state).toBe("answered");
			expect(row?.epoch).toBe(2);
			expect(promptsOf().filter((prompt) => prompt.endsWith("돌아와서 한 번만 보내야 함"))).toHaveLength(1);
			const delivery = h.store.listDeliveries({ originKey: ORIGIN }).find((d) => d.opRef === row?.opRef);
			expect(delivery).toMatchObject({ threadRef: record.threadRef, state: "confirmed" });
			expect(h.store.listInbound({ originKey: ORIGIN, state: "discarded" })).toHaveLength(0);
		});

		test("AC-4d: a cold-resumed turn whose first prompt throws not_started retries with the rotation context", async () => {
			h = new ColdResumeHarness({ tokens: 100_000 });
			const previousFile = writeSessionFile(ORIGIN, h.clock.now() - 5 * MIN, 101_000);
			const longAnswer = "가나다라마바사아자차".repeat(30); // 300 Korean characters
			h.respond = () => longAnswer;
			await idleConversation(101_000, 61);
			h.failNextPrompt = new OmpDriverError("not_started", "driver not started");
			await h.turn("지금 요청입니다");
			const retriedPrompt = promptsOf().at(-1) ?? "";
			expect(retriedPrompt.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}\n`)).toBe(true);
			expect(retriedPrompt).toContain(`${longAnswer}`);
			expect(retriedPrompt).not.toContain("이전 세션 파일");
			expect(retriedPrompt).not.toContain(previousFile);
			expect(h.rotated).toHaveLength(1); // the rotation notice went out once, on the first attempt
			expect(promptsOf().filter((prompt) => prompt.endsWith("지금 요청입니다"))).toHaveLength(1);
		});

		test("AC-4c: a rotated turn calls onColdResumeRotated once and never onColdCache", async () => {
			h = new ColdResumeHarness({ tokens: 100_000 });
			await idleConversation(250_000, 120);
			await h.turn("돌아왔어");
			expect(h.rotated).toHaveLength(1);
			expect(h.coldCaches).toHaveLength(0);
		});

		test("AC-4c: a big cold turn that does not rotate still gets the cold-cache warning only", async () => {
			h = new ColdResumeHarness({ tokens: 0 });
			await idleConversation(250_000, 120);
			await h.turn("돌아왔어");
			expect(h.coldCaches).toHaveLength(1);
			expect(h.rotated).toHaveLength(0);
			expect(epochOf()).toBe(1);
		});

		describe("a rotation flag does not survive a fresh start", () => {
			const THREAD_ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";
			const THREAD_REF = "300000000000000001:100000000000000001";
			let threadCounter = 0;

			/** A finished turn in the thread, like `h.turn` but with the thread's own ref so the thread head exists. */
			async function threadTurn(text: string): Promise<InboundRecord> {
				const record: InboundRecord = {
					platformMessageId: `th${++threadCounter}`,
					originKey: THREAD_ORIGIN,
					ownerVerified: true,
					text,
					threadRef: THREAD_REF,
				};
				await h.router.route(record);
				const driver = h.drivers.at(-1);
				if (driver === undefined) throw new Error("no driver");
				const seen = new Promise<void>((resolve) => {
					const off = driver.onFinal(() => {
						off();
						resolve();
					});
				});
				driver.release();
				await seen;
				await h.router.mailbox(THREAD_ORIGIN).sweepIdle();
				for (const delivery of h.store.listDeliveries({ originKey: THREAD_ORIGIN })) {
					if (delivery.state !== "pending") continue;
					h.store.claimDue();
					h.store.confirmDelivery(delivery.deliveryId);
				}
				return record;
			}

			test("/new after a rotation: the next turn gets the fresh-session thread head, not the rotation block", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				h.turnUsage = () => ({ calls: 1, input: 3, output: 5, cacheRead: 0, rotated: true });
				await threadTurn("첫 질문");
				h.turnUsage = undefined;
				expect(h.store.getCursor(`rotation:${THREAD_ORIGIN}`)).toBe("1");
				await h.router.route({
					platformMessageId: `th${++threadCounter}`,
					originKey: THREAD_ORIGIN,
					ownerVerified: true,
					text: "/new-jabbu",
					threadRef: THREAD_REF,
				});
				expect(epochOf(THREAD_ORIGIN)).toBe(2);
				await threadTurn("다음 요청");
				const prompt = promptsOf().at(-1) ?? "";
				expect(prompt).not.toContain(ROTATION_CONTEXT_HEADER);
				expect(prompt).toContain("스레드 시작 메시지");
			});
		});

		describe("AC-5: without a mailbox baseline the session file decides, and no child is started for it", () => {
			test("a last assistant record 61 minutes old with 101k rotates before any child of the old epoch", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				writeSessionFile(ORIGIN, h.clock.now() - 61 * MIN, 101_000);
				await h.turn("데몬 재시작 뒤 첫 턴");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 2)]);
				expect(rotationLogs()).toHaveLength(1);
			});

			/** An assistant record after the valid call: `message` fields on top of the role. */
			const tail = (at: number, message: object): object => ({
				type: "message",
				timestamp: new Date(at).toISOString(),
				message: { role: "assistant", content: [], provider: "anthropic", model: MODEL, ...message },
			});
			const trailingCases: Array<[string, object]> = [
				["no usage (aborted)", { stopReason: "aborted" }],
				["zero tokens", { stopReason: "error", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
			];
			for (const [name, message] of trailingCases) {
				test(`a last assistant record with ${name} is skipped: the call before it is the baseline`, async () => {
					h = new ColdResumeHarness({ tokens: 100_000 });
					const at = h.clock.now() - 61 * MIN;
					writeSessionFile(ORIGIN, at, 101_000, [tail(at + 1_000, message)]);
					await h.turn("데몬 재시작 뒤 첫 턴");
					expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 2)]);
					expect(rotationLogs()).toHaveLength(1);
					expect(rotationLogs()[0]).toMatch(/prefix=101000/);
				});
			}

			test("a record 59 minutes old does not rotate", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				writeSessionFile(ORIGIN, h.clock.now() - 59 * MIN, 101_000);
				await h.turn("데몬 재시작 뒤 첫 턴");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 1)]);
				expect(rotationLogs()).toHaveLength(0);
			});

			/** A session file whose valid assistant call sits after `padBefore` bytes of padding and before `padAfter`. */
			function writeBigSessionFile(at: number, prefix: number, padBefore: number, padAfter: number): void {
				const file = join(h.sessionDir(ORIGIN, 1), "2026-11-27T00-00-00-000Z_cafe0001.jsonl");
				mkdirSync(dirname(file), { recursive: true });
				const head = [
					{ type: "session", id: "cafe0001", timestamp: new Date(at - MIN).toISOString() },
					{ type: "message", timestamp: new Date(at - MIN).toISOString(), message: { role: "user", content: [] } },
				];
				const call = {
					type: "message",
					timestamp: new Date(at).toISOString(),
					message: {
						role: "assistant",
						content: [],
						provider: "anthropic",
						model: MODEL,
						usage: { input: 3, output: 5, cacheRead: prefix - 1_000, cacheWrite: 1_000, cost: { cacheWrite: 0.006 } },
					},
				};
				const pad = (n: number): string => (n === 0 ? "" : `${" ".repeat(n)}\n`);
				writeFileSync(
					file,
					`${head.map((record) => JSON.stringify(record)).join("\n")}\n${pad(padBefore)}${JSON.stringify(call)}\n${pad(padAfter)}`,
				);
			}

			test("a valid call at the end of a 4.5 MB session file still rotates: only the tail is read", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				writeBigSessionFile(h.clock.now() - 61 * MIN, 101_000, 4_500_000, 0);
				await h.turn("데몬 재시작 뒤 첫 턴");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 2)]);
				expect(rotationLogs()).toHaveLength(1);
			});

			test("a valid call more than 4 MiB back is out of the tail: no rotation, no failure", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				writeBigSessionFile(h.clock.now() - 61 * MIN, 101_000, 0, 4_500_000);
				await h.turn("데몬 재시작 뒤 첫 턴");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 1)]);
				expect(rotationLogs()).toHaveLength(0);
				expect(h.logs("cold_resume_baseline_failed")).toHaveLength(0);
			});

			test("an unreadable session file means no rotation and a warning", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				h.store.ensureOrigin(ORIGIN, h.sessionDir(ORIGIN, 1));
				h.store.pinSessionFile(ORIGIN, join(h.dir, "missing-session.jsonl"));
				await h.turn("읽을 수 없는 세션");
				expect(epochOf()).toBe(1);
				expect(rotationLogs()).toHaveLength(0);
				expect(h.logs("cold_resume_baseline_failed")).toHaveLength(1);
			});

			test("an origin with no session file yet is not a failure", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				await h.turn("첫 대화");
				expect(epochOf()).toBe(1);
				expect(h.logs("cold_resume_baseline_failed")).toHaveLength(0);
			});
		});

		describe("a session file at SESSION_ROTATE_MAX_BYTES rotates even with a warm cache", () => {
			const sizeLogs = (): string[] => h.logs("epoch_new").filter((line) => line.includes("reason=session_size"));

			test("a warm 1-minute-old session file of the ceiling size rotates and says why", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				const file = writeSessionFile(ORIGIN, h.clock.now() - MIN, 101_000);
				truncateSync(file, SESSION_ROTATE_MAX_BYTES);
				await h.turn("커진 세션의 다음 턴");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 2)]);
				expect(sizeLogs()).toHaveLength(1);
				expect(h.rotated).toHaveLength(1);
				expect(h.rotated[0]?.sessionBytes).toBe(SESSION_ROTATE_MAX_BYTES);
				expect(formatColdResumeNotice(h.rotated[0] ?? { prefixTokens: 0 })).toContain("32MB");
			});

			test("one byte under the ceiling keeps the warm session", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				const file = writeSessionFile(ORIGIN, h.clock.now() - MIN, 101_000);
				truncateSync(file, SESSION_ROTATE_MAX_BYTES - 1);
				await h.turn("아직 작은 세션");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 1)]);
				expect(sizeLogs()).toHaveLength(0);
			});

			test("tokens 0 still rotates a ceiling-size file, for the size reason", async () => {
				h = new ColdResumeHarness({ tokens: 0 });
				const file = writeSessionFile(ORIGIN, h.clock.now() - MIN, 101_000);
				truncateSync(file, SESSION_ROTATE_MAX_BYTES);
				await h.turn("커진 세션의 다음 턴");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 2)]);
				expect(sizeLogs()).toHaveLength(1);
				expect(h.rotated).toHaveLength(1);
				expect(h.rotated[0]?.sessionBytes).toBe(SESSION_ROTATE_MAX_BYTES);
			});

			test("tokens 0 keeps a small warm session", async () => {
				h = new ColdResumeHarness({ tokens: 0 });
				const file = writeSessionFile(ORIGIN, h.clock.now() - MIN, 101_000);
				truncateSync(file, SESSION_ROTATE_MAX_BYTES - 1);
				await h.turn("아직 작은 세션");
				expect(h.factoryDirs).toEqual([h.sessionDir(ORIGIN, 1)]);
				expect(sizeLogs()).toHaveLength(0);
				expect(h.rotated).toHaveLength(0);
			});

			test("a lane at the ceiling keeps its session and warns its thread once", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				const lane = laneOriginKey("big");
				const file = writeSessionFile(lane, h.clock.now() - MIN, 101_000);
				truncateSync(file, SESSION_ROTATE_MAX_BYTES);
				await h.turn("레인", lane);
				await h.turn("레인 다음 턴", lane);
				expect(epochOf(lane)).toBe(1);
				expect(sizeLogs()).toHaveLength(0);
				expect(h.largeLanes.map((info) => info.sessionBytes)).toEqual([SESSION_ROTATE_MAX_BYTES]);
				expect(formatLargeLaneSessionNotice(h.largeLanes[0] ?? { sessionBytes: 0 })).toContain("32MB");
			});

			test("a lane under the ceiling is not warned", async () => {
				h = new ColdResumeHarness({ tokens: 100_000 });
				const lane = laneOriginKey("small");
				const file = writeSessionFile(lane, h.clock.now() - MIN, 101_000);
				truncateSync(file, SESSION_ROTATE_MAX_BYTES - 1);
				await h.turn("레인", lane);
				expect(h.largeLanes).toHaveLength(0);
			});
		});
	});

	describe("AC-9: child_restart miss lines name which prompt changed", () => {
		const digestLine = (data: string): string =>
			`${JSON.stringify({ type: "custom", customType: "system-prompt-digest", data, id: "d" })}\n`;

		/** A restarted daemon: a session whose baseline is 330k and 10 minutes old; the next call misses 302k. */
		async function restartedMiss(opts: {
			first: string;
			second: string;
			digest: string | undefined;
		}): Promise<string[]> {
			h = new ColdResumeHarness({ tokens: 0 });
			h.seedSession(ORIGIN, h.clock.now() - 10 * MIN, { cacheRead: 300_000, cacheWrite: 30_000 });
			const file = writeSessionFile(ORIGIN, h.clock.now() - 10 * MIN, 330_000);
			appendFileSync(file, digestLine("aaa"));
			recordSpawnPrompt(h.sessionDir(ORIGIN, 1), opts.first);
			h.spawnPrompt = opts.second;
			h.onSpawn = () => {
				if (opts.digest !== undefined) appendFileSync(file, digestLine(opts.digest));
			};
			h.events = [usageEvent(28_000, 302_000)];
			await h.turn("재시작 뒤 첫 턴");
			return h.logs("cache_miss").filter((line) => line.includes("reason=child_restart"));
		}

		test("the same spawn prompt and the same digest: both false", async () => {
			const lines = await restartedMiss({ first: "v1", second: "v1", digest: "aaa" });
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("jabbu_prompt_changed=false");
			expect(lines[0]).toContain("omp_digest_changed=false");
		});

		test("a different spawn prompt and a different digest: both true", async () => {
			const lines = await restartedMiss({ first: "v1", second: "v2", digest: "bbb" });
			expect(lines[0]).toContain("jabbu_prompt_changed=true");
			expect(lines[0]).toContain("omp_digest_changed=true");
		});

		test("no digest written after the spawn: omp_digest_changed=unknown", async () => {
			const lines = await restartedMiss({ first: "v1", second: "v1", digest: undefined });
			expect(lines[0]).toContain("omp_digest_changed=unknown");
		});

		test("other miss reasons carry neither field", async () => {
			h = new ColdResumeHarness({ tokens: 0 });
			h.events = [usageEvent(300_000, 30_000)];
			await h.turn("하나");
			h.events.splice(0, h.events.length, usageEvent(28_000, 302_000, "other-model")); // the live child reads the same array
			await h.turn("둘");
			const lines = h.logs("cache_miss").filter((line) => !line.includes("reason=child_restart"));
			expect(lines.some((line) => line.includes("reason=model_switch"))).toBe(true);
			for (const line of lines) {
				expect(line).not.toContain("jabbu_prompt_changed");
				expect(line).not.toContain("omp_digest_changed");
			}
		});
	});
});

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const blockOf = (question: string, answer: string): string => {
	const store = {
		listOriginExchanges: () => [{ question, answer, askedAt: 1_000, answeredAt: 2_000 }],
	};
	const block = coldResumeContextBlock(
		{ store, originKey: "discord:chan:1" } as never,
		{ id: 1 } as never,
		{ previousEpoch: 1, previousFile: undefined } as never,
	);
	if (block === null) throw new Error("expected a block");
	return block;
};

describe("cold-resume exchange preview", () => {
	test("a cut that lands inside an emoji does not leave a lone surrogate in the prompt block", () => {
		const block = blockOf(`${"a".repeat(999)}😀 뒤`, `${"b".repeat(999)}😀 뒤`);
		expect(LONE.test(block)).toBe(false);
		expect(new TextDecoder().decode(new TextEncoder().encode(block))).toBe(block);
	});

	test("the length rule is unchanged: 1000 characters kept, emoji kept whole when it fits", () => {
		const fits = blockOf(`${"a".repeat(998)}😀 뒤`, "ok");
		expect(fits).toContain(`${"a".repeat(998)}😀`);
		expect(fits).not.toContain("뒤");
		const plain = blockOf("c".repeat(1500), "ok");
		expect(plain).toContain("c".repeat(1000));
		expect(plain).not.toContain("c".repeat(1001));
	});
});

describe("mailbox-handoff", () => {
	const ORIGIN = "discord/dm/200000000000000009";

	let dir: string;
	let sessionsRoot: string;
	let now: number;
	let store: Store;
	let drivers: FakeOmpDriver[];
	let driverOptions: FakeOmpDriverOptions;
	let sessionStore: FakeSessionStore;
	let router: OriginRouter;
	let counter = 0;

	const clock = { now: () => now };

	function makeRouter(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot,
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ ...driverOptions, sessionDir, store: sessionStore });
				drivers.push(driver);
				return driver;
			},
		});
	}

	function msg(text: string, originKey = ORIGIN): InboundRecord {
		const id = `h${++counter}`;
		return { platformMessageId: id, originKey, ownerVerified: true, text, threadRef: `t-${id}` };
	}

	function replyIn(threadRef: string): string {
		return store
			.listDeliveries({})
			.filter((d) => d.threadRef === threadRef)
			.map((d) => d.body)
			.join("\n");
	}

	function promptsOf(driver: FakeOmpDriver | undefined): string[] {
		return (driver?.calls ?? []).filter((c) => c.startsWith("prompt:")).map((c) => c.slice("prompt:".length));
	}

	async function send(text: string, originKey = ORIGIN): Promise<string> {
		const record = msg(text, originKey);
		await router.route(record);
		return replyIn(record.threadRef);
	}

	async function chatTurn(text: string): Promise<void> {
		const record = msg(text);
		await router.route(record);
		const driver = drivers.at(-1);
		if (!driver) throw new Error("no driver started");
		const seen = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			seen.resolve();
		});
		driver.release();
		await seen.promise;
		await router.mailbox(ORIGIN).sweepIdle();
		for (const d of store.listDeliveries({ originKey: ORIGIN })) {
			if (d.state !== "pending") continue;
			store.claimDue();
			store.confirmDelivery(d.deliveryId);
		}
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-handoff-"));
		sessionsRoot = join(dir, "sessions");
		now = 2_000_000;
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		drivers = [];
		driverOptions = {};
		sessionStore = new FakeSessionStore();
		router = makeRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("!handoff command", () => {
		test("parseCommand recognizes !handoff and /handoff-jabbu with optional note", () => {
			expect(parseCommand("!handoff")).toEqual({ kind: "handoff", arg: "" });
			expect(parseCommand("!handoff 다음은 테스트부터")).toEqual({ kind: "handoff", arg: "다음은 테스트부터" });
			expect(parseCommand("/handoff-jabbu")).toEqual({ kind: "handoff", arg: "" });
			expect(parseCommand("/handoff-jabbu 메모")).toEqual({ kind: "handoff", arg: "메모" });
		});

		test("refuses empty conversation without note and keeps epoch unchanged", async () => {
			const reply = await send("!handoff");
			expect(reply).toContain("인계할 이전 대화나 메모가 없습니다");
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);
			expect(drivers.length).toBe(0);
		});

		test("carries prior exchanges and owner note into next epoch once without a model turn", async () => {
			driverOptions = { holdTurns: true, respond: (text) => `답변:${text.slice(-12)}` };
			await chatTurn("첫 번째 작업 정리해줘");
			expect(drivers.length).toBe(1);
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);

			const handoffReply = await send("!handoff 다음 세대에서는 배포 체크부터 시작");
			expect(handoffReply).toContain("세대 1 → 2");
			expect(handoffReply).toContain("이전 대화 1건");
			expect(handoffReply).toContain("인계 메모 포함");
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
			expect(drivers.length).toBe(1);

			await chatTurn("이어서 진행해줘");
			expect(drivers.length).toBe(2);
			const nextPrompts = promptsOf(drivers[1]);
			const firstPrompt = nextPrompts[0] ?? "";
			expect(firstPrompt).toContain(HANDOFF_CONTEXT_HEADER);
			expect(firstPrompt).toContain("오너 인계 메모: 다음 세대에서는 배포 체크부터 시작");
			expect(firstPrompt).toContain("첫 번째 작업 정리해줘");
			expect(firstPrompt).toContain("이어서 진행해줘");
			expect(firstPrompt.length).toBeLessThanOrEqual(ROTATION_BLOCK_MAX_CHARS + 500);

			await chatTurn("두 번째 질문");
			const secondPrompt = promptsOf(drivers[1])[1] ?? "";
			expect(secondPrompt).not.toContain(HANDOFF_CONTEXT_HEADER);
		});

		test("persists pending handoff across daemon restart (new OriginRouter)", async () => {
			driverOptions = { holdTurns: true, respond: () => "ok" };
			const reply = await send("!handoff 재시작 뒤에도 이어받을 메모");
			expect(reply).toContain("세대 1 → 2");
			await router.close();

			router = makeRouter();
			await chatTurn("재시작 후 첫 질문");
			const prompt = promptsOf(drivers.at(-1))[0] ?? "";
			expect(prompt).toContain(HANDOFF_CONTEXT_HEADER);
			expect(prompt).toContain("재시작 뒤에도 이어받을 메모");
		});

		test("!new after !handoff invalidates the pending handoff", async () => {
			driverOptions = { holdTurns: true, respond: () => "ok" };
			await send("!handoff 버려질 메모");
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
			await send("!new");
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(3);

			await chatTurn("완전히 새 질문");
			const prompt = promptsOf(drivers.at(-1))[0] ?? "";
			expect(prompt).not.toContain(HANDOFF_CONTEXT_HEADER);
			expect(prompt).not.toContain("버려질 메모");
		});

		test("refuses !handoff while a turn is running", async () => {
			driverOptions = { holdTurns: true, respond: () => "done" };
			const running = router.route(msg("긴 작업"));
			await Promise.resolve();
			const handoffReply = await send("!handoff 도중에 시도");
			expect(handoffReply).toContain("작업 중에는 쓸 수 없습니다");
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);
			drivers[0]?.release();
			await running;
		});

		test("refuses !handoff on monitor, lane, and task origins", async () => {
			const laneReply = await send("!handoff 메모", "jabbu/work/demo");
			expect(laneReply).toContain("쓸 수 없습니다");
			for (const originKey of ["monitor/m1", "jabbu/work/demo", "jabbu/task/t-1"]) {
				if (originKey !== "jabbu/work/demo") await send("!handoff 메모", originKey);
				expect(store.getOrigin(originKey)?.epoch).toBe(1);
				expect(store.getCursor(`handoff:${originKey}`)).toBeUndefined();
			}
			expect(drivers.length).toBe(0);
		});
	});
});
