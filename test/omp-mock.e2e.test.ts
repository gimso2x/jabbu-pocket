import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { classifyFailure } from "../src/core/failure-kind";
import { sessionToResume } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { laneOriginKey } from "../src/core/origin-prefixes";
import { isUserInput } from "../src/core/turn-entry";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { finalAnswerParts } from "../src/omp/agy-last-answer";
import type { OmpEvent, OmpFinal } from "../src/omp/driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { MOCK_DONE_PREFIX, MOCK_PLAIN_REPLY, type MockLlm, startMockLlm, textOf } from "./helpers/mock-llm";
import { createOmpMockEnv, MOCK_MODEL, type OmpMockEnv } from "./helpers/omp-mock-env";
import { within } from "./helpers/within";

/**
 * Real `omp --mode rpc` behind the real mailbox, answered by the scripted mock model (test/helpers/mock-llm.ts): zero
 * tokens, deterministic, so an omp upgrade that changes event shapes, steer or abort fails here. Runs only with
 * JABBU_E2E_OMP_MOCK=1 (`bun run test:omp-mock`); pick the binary with JABBU_OMP_EXECUTABLE. A missing omp skips;
 * an omp that rejects the mock provider config fails (that is the regression signal).
 */
const enabled = process.env.JABBU_E2E_OMP_MOCK === "1";
const OMP_EXECUTABLE = process.env.JABBU_OMP_EXECUTABLE ?? Bun.which("omp") ?? undefined;
if (!enabled)
	console.log("[skip] omp-mock.e2e.test.ts: set JABBU_E2E_OMP_MOCK=1 to run against a real omp (no tokens)");
else if (OMP_EXECUTABLE === undefined) console.log("[skip] omp-mock.e2e.test.ts: omp executable not found");
const runnable = enabled && OMP_EXECUTABLE !== undefined;
const OMP_VERSION = runnable
	? new TextDecoder().decode(Bun.spawnSync([OMP_EXECUTABLE ?? "omp", "--version"]).stdout).trim()
	: "";
if (runnable) console.log(`[omp-mock] ${OMP_EXECUTABLE} --version: ${OMP_VERSION}`);

const ORIGIN = "discord/dm/200000000000000011";
/** Failure deadline on an awaited signal, never a wait for time to pass. */
const DEADLINE_MS = 60_000;
/** Mock model latency for the interrupt scenarios; the steer/abort is sent while this request is held open. */
const SLEEP_MS = 5_000;

let llm: MockLlm;
let env: OmpMockEnv;
let store: Store;
let router: OriginRouter;
const now = 1_000_000;
const drivers: RpcOmpDriver[] = [];
const finals: OmpFinal[] = [];
const events: OmpEvent[] = [];
const logs: string[] = [];
const finalWaiters = new Set<() => void>();

/** `text` without the "\n\n[took <duration>]" footer omp appends to the result of a tool call that ran over a second. */
const withoutTook = (text: string): string => text.replace(/\s*\[took [^\]]+\]\s*$/, "").trim();

/** Resolves with final #`seen`+1 once the mailbox settled it (armed before the triggering message). */
function nextFinal(seen: number): Promise<OmpFinal> {
	const { promise, resolve, reject } = Promise.withResolvers<OmpFinal>();
	const timer = setTimeout(() => {
		finalWaiters.delete(check);
		reject(new Error(`timeout waiting for final #${seen + 1} (${OMP_VERSION})`));
	}, DEADLINE_MS);
	const check = () => {
		const final = finals[seen];
		if (final === undefined) return;
		clearTimeout(timer);
		finalWaiters.delete(check);
		resolve(final);
	};
	finalWaiters.add(check);
	check();
	// The mailbox settles the final (delivery, turn reset) on its serial queue after this listener ran; an idle sweep
	// (a no-op: the fake clock never advances) queues behind it, so resolving after it means the turn is settled.
	return promise.then(async (final) => {
		await router.mailbox(ORIGIN).sweepIdle();
		return final;
	});
}

let counter = 0;
function msg(text: string): InboundRecord {
	const id = `m${++counter}`;
	return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
}

function replyIn(threadRef: string): string {
	return store
		.listDeliveries({ originKey: ORIGIN })
		.filter((d) => d.threadRef === threadRef)
		.map((d) => d.body)
		.join("\n");
}

function userTexts(index: number): string[] {
	return (llm.requests[index]?.messages ?? []).filter((m) => m.role === "user").map((m) => textOf(m.content));
}

function hasKickoffUserEntry(filePath: string, needle: string): boolean {
	try {
		return readFileSync(filePath, "utf8")
			.split("\n")
			.filter((line) => line.trim() !== "")
			.some((line) => {
				try {
					const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
					return (
						entry.type === "message" && entry.message?.role === "user" && textOf(entry.message.content).includes(needle)
					);
				} catch {
					return false;
				}
			});
	} catch {
		return false;
	}
}

async function waitForKickoffUserEntry(filePath: string, needle: string, timeoutMs: number): Promise<void> {
	if (hasKickoffUserEntry(filePath, needle)) return;
	const { promise, resolve } = Promise.withResolvers<void>();
	const watcher = watch(dirname(filePath), () => {
		if (hasKickoffUserEntry(filePath, needle)) resolve();
	});
	try {
		if (hasKickoffUserEntry(filePath, needle)) return;
		await within(promise, timeoutMs, `kickoff user entry in ${filePath}`);
	} finally {
		watcher.close();
	}
}

beforeAll(() => {
	if (!runnable) return;
	llm = startMockLlm();
	env = createOmpMockEnv(llm.baseUrl);
	store = openBotStore(join(env.root, "jabbu.db"), { now: () => now });
	const slash = MOCK_MODEL.indexOf("/");
	router = new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock: { now: () => now },
		sessionsRoot: env.sessionsRoot,
		idleStopMs: 60_000,
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
		statusProvider: () => "status",
		driverFactory: (_origin, sessionDir) => {
			const driver = new RpcOmpDriver({
				ompExecutable: OMP_EXECUTABLE ?? "omp",
				cwd: env.workspace,
				sessionDir,
				provider: MOCK_MODEL.slice(0, slash),
				model: MOCK_MODEL.slice(slash + 1),
				env: env.env,
			});
			driver.onEvent((event) => events.push(event));
			driver.onFinal((final) => {
				finals.push(final);
				for (const check of finalWaiters) check();
			});
			drivers.push(driver);
			return driver;
		},
	});
});

afterAll(async () => {
	if (!runnable) return;
	await router.close();
	store.close();
	await llm.close();
	env.close();
});

describe.skipIf(!runnable)(`omp + scripted mock model (${OMP_VERSION})`, () => {
	test(
		"1: a text-only reply comes back as the turn's final and the delivered answer",
		async () => {
			const before = llm.requests.length;
			const record = msg("hello mock");
			const final = nextFinal(finals.length);
			await router.route(record);
			expect(await final).toMatchObject({ status: "completed", text: MOCK_PLAIN_REPLY });
			expect(llm.requests.length - before).toBe(1);
			expect((await drivers.at(-1)?.state())?.model).toBe(MOCK_MODEL);
			expect(replyIn(record.threadRef)).toContain(MOCK_PLAIN_REPLY);
		},
		DEADLINE_MS * 2,
	);

	test(
		"2: a scripted bash call emits tool_execution_start then _end with the real result",
		async () => {
			const before = llm.requests.length;
			const firstEvent = events.length;
			const record = msg('[[tool:bash {"command":"echo hi"}]]');
			const final = nextFinal(finals.length);
			await router.route(record);
			const settled = await final;
			expect(settled).toMatchObject({ status: "completed" });
			expect(withoutTook(settled.text)).toBe(`${MOCK_DONE_PREFIX}hi`);
			expect(llm.requests.length - before).toBe(2);

			const tools = events
				.slice(firstEvent)
				.filter((e) => e.type === "tool_execution_start" || e.type === "tool_execution_end");
			expect(tools.map((e) => [e.type, e.toolName])).toEqual([
				["tool_execution_start", "bash"],
				["tool_execution_end", "bash"],
			]);
			expect(tools[0]?.args).toEqual({ command: "echo hi" });
			expect(tools[1]).toMatchObject({ isError: false, result: { content: [{ type: "text" }] } });
			const { content } = (tools[1]?.result ?? {}) as { content?: unknown };
			expect(withoutTook(textOf(content))).toBe("hi");
			// The tool result reached the model on the follow-up request.
			const toolMessages = llm.requests[before + 1]?.messages.filter((m) => m.role === "tool") ?? [];
			expect(toolMessages.map((m) => withoutTook(textOf(m.content))).at(-1)).toBe("hi");
			expect(replyIn(record.threadRef)).toContain(`${MOCK_DONE_PREFIX}hi`);
		},
		DEADLINE_MS * 2,
	);

	test(
		"3: a message routed while the model is sleeping is steered into the next request of the same turn",
		async () => {
			const before = llm.requests.length;
			const steerText = "STEER-MARK-e2e please also mention this";
			const record = msg(`[[sleep:${SLEEP_MS}]] long answer`);
			const final = nextFinal(finals.length);
			const finalsBefore = finals.length;
			await router.route(record);
			await llm.untilRequests(before + 1, DEADLINE_MS);
			expect(llm.requests[before]?.plan.sleepMs).toBe(SLEEP_MS);
			expect(userTexts(before).some((t) => t.includes(steerText))).toBe(false);

			await router.route(msg(steerText)); // the turn is running: the mailbox steers instead of starting a turn
			expect(await final).toMatchObject({ status: "completed", text: MOCK_PLAIN_REPLY });
			expect(llm.requests.length - before).toBe(2);
			expect(userTexts(before + 1).some((t) => t.includes(steerText))).toBe(true);
			expect(llm.requests[before + 1]?.plan.sleepMs).toBe(0);
			expect(finals.length - finalsBefore).toBe(1);
		},
		DEADLINE_MS * 2,
	);

	test(
		"4: abort while the model is sleeping settles the turn as aborted and the child keeps serving",
		async () => {
			const before = llm.requests.length;
			const record = msg(`[[sleep:${SLEEP_MS}]] abort me`);
			const aborted = nextFinal(finals.length);
			await router.route(record);
			await llm.untilRequests(before + 1, DEADLINE_MS);
			const driver = drivers.at(-1);
			const pid = driver?.pid;
			await driver?.abort();
			expect(await aborted).toMatchObject({ status: "aborted" });
			expect(llm.requests.length - before).toBe(1);
			expect(llm.requests[before]?.aborted).toBe(true);

			expect(pid).toBeDefined();
			expect(driver?.pid).toBe(pid);
			expect(() => process.kill(pid ?? 0, 0)).not.toThrow();
			const after = msg("still there?");
			const final = nextFinal(finals.length);
			await router.route(after);
			expect(await final).toMatchObject({ status: "completed", text: MOCK_PLAIN_REPLY });
			expect(llm.requests.length - before).toBe(2);
			expect(drivers.at(-1)).toBe(driver);
		},
		DEADLINE_MS * 2,
	);

	test(
		"5: a mid-turn compaction reaches the mailbox and explains the next call's cache miss",
		async () => {
			const firstEvent = events.length;
			const firstLog = logs.length;
			const record = msg('[[usage:120000:119000]] [[tool:bash {"command":"echo one"}]]');
			const final = nextFinal(finals.length);
			await router.route(record);
			expect(await final).toMatchObject({ status: "completed" });

			const compaction = events.slice(firstEvent).filter((e) => e.type.startsWith("auto_compaction_"));
			expect(compaction[0]?.type).toBe("auto_compaction_start");
			// omp also ends attempts it vetoed, skipped or failed (no `result`); one end carries the compaction itself.
			expect(
				compaction.some((e) => e.type === "auto_compaction_end" && e.result !== undefined && e.aborted !== true),
			).toBe(true);
			const misses = logs.slice(firstLog).filter((line) => line.includes("event=cache_miss"));
			expect(misses).toHaveLength(1);
			expect(misses[0]).toContain("reason=compaction");
		},
		DEADLINE_MS * 2,
	);

	test(
		"6: a fresh headless lane persists its session file and kickoff user entry before the first model reply while keeping model and thinking",
		async () => {
			const laneEnv = createOmpMockEnv(llm.baseUrl);
			appendFileSync(
				join(laneEnv.agentDir, "models.yml"),
				[
					"      - id: scripted-reason",
					"        name: Scripted Reason",
					"        reasoning: true",
					"        thinking:",
					"          mode: effort",
					"          efforts: [minimal, low, medium, high]",
					"        compat:",
					"          thinkingFormat: openai",
					"        input: [text]",
					"        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
					"        contextWindow: 128000",
					"        maxTokens: 4096",
					"",
				].join("\n"),
			);
			const laneStore = openBotStore(join(laneEnv.root, "jabbu.db"), { now: () => now });
			const laneOrigin = laneOriginKey("first-reply-e2e");
			laneStore.ensureOrigin(laneOrigin, sessionDirFor(laneEnv.sessionsRoot, laneOrigin, 1));
			laneStore.setOriginSettings(laneOrigin, { model: "mock/scripted-reason", thinking: "high" });
			const laneDrivers: RpcOmpDriver[] = [];
			const laneFinals: OmpFinal[] = [];
			const laneFinalWaiters = new Set<() => void>();
			const userEnded = Promise.withResolvers<void>();
			const laneRouter = new OriginRouter({
				timezone: "Asia/Seoul",
				store: laneStore,
				clock: { now: () => now },
				sessionsRoot: laneEnv.sessionsRoot,
				idleStopMs: 60_000,
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
				statusProvider: () => "status",
				driverFactory: (_origin, sessionDir) => {
					const driver = new RpcOmpDriver({
						ompExecutable: OMP_EXECUTABLE ?? "omp",
						cwd: laneEnv.workspace,
						sessionDir,
						provider: "mock",
						model: "scripted",
						env: laneEnv.env,
					});
					driver.onEvent((event) => {
						const message = event.message as { role?: string } | undefined;
						if (event.type === "message_end" && message?.role === "user") userEnded.resolve();
					});
					driver.onFinal((final) => {
						laneFinals.push(final);
						for (const check of laneFinalWaiters) check();
					});
					laneDrivers.push(driver);
					return driver;
				},
			});
			try {
				const before = llm.requests.length;
				const settled = Promise.withResolvers<OmpFinal>();
				const checkSettled = () => {
					const f = laneFinals[0];
					if (f !== undefined) {
						laneFinalWaiters.delete(checkSettled);
						settled.resolve(f);
					}
				};
				laneFinalWaiters.add(checkSettled);
				await laneRouter.route({
					platformMessageId: "lane-first-1",
					originKey: laneOrigin,
					ownerVerified: true,
					text: `[[sleep:${SLEEP_MS}]] Record the first request.`,
					threadRef: "lane-t-1",
				});
				await llm.untilRequests(before + 1, DEADLINE_MS);
				expect(llm.requests[before]?.plan.sleepMs).toBe(SLEEP_MS);

				const origin = laneStore.getOrigin(laneOrigin);
				const file = origin === undefined ? undefined : sessionToResume(origin);
				expect(file).toBeString();
				expect(existsSync(file ?? "")).toBe(true);
				await within(userEnded.promise, DEADLINE_MS, `kickoff user message_end (${OMP_VERSION})`);
				await waitForKickoffUserEntry(file ?? "", "Record the first request.", DEADLINE_MS);
				expect(laneFinals).toHaveLength(0);
				expect(llm.requests[before]?.aborted).toBe(false);

				const laneDriver = laneDrivers[0];
				expect(laneDriver).toBeDefined();
				const state = await laneDriver?.state();
				expect(state?.sessionFile).toBe(file);
				expect(state?.model).toBe("mock/scripted-reason");
				expect(state?.configuredThinking ?? state?.thinking).toBe("high");

				await laneDriver?.abort();
				expect(await settled.promise).toMatchObject({ status: "aborted" });
				await laneRouter.mailbox(laneOrigin).sweepIdle();
			} finally {
				await laneRouter.close();
				laneStore.close();
				laneEnv.close();
			}
		},
		DEADLINE_MS * 2,
	);

	test(
		"8: a /skill: prompt is recorded so that recovery recognizes it as the row's own turn",
		async () => {
			const skillEnv = createOmpMockEnv(llm.baseUrl);
			mkdirSync(join(skillEnv.agentDir, "skills", "probe"), { recursive: true });
			writeFileSync(
				join(skillEnv.agentDir, "skills", "probe", "SKILL.md"),
				"---\nname: probe\ndescription: probe skill\n---\n\nReply with one line.\n",
			);
			writeFileSync(join(skillEnv.agentDir, "config.yml"), "skills:\n  enabled: true\nretry:\n  enabled: false\n");
			const driver = new RpcOmpDriver({
				ompExecutable: OMP_EXECUTABLE ?? "omp",
				cwd: skillEnv.workspace,
				sessionDir: join(skillEnv.sessionsRoot, "skill"),
				provider: "mock",
				model: "scripted",
				env: skillEnv.env,
			});
			try {
				const settled = Promise.withResolvers<OmpFinal>();
				driver.onFinal((final) => settled.resolve(final));
				await driver.start();
				await driver.openSession();
				await driver.ensureSessionOnDisk();
				const cursor = await driver.leafId();
				const text = "/skill:probe  운영 배포 ";
				await driver.prompt(text);
				const final = await within(settled.promise, DEADLINE_MS, `skill turn final (${OMP_VERSION})`);
				expect(final).toMatchObject({ status: "completed", text: MOCK_PLAIN_REPLY });
				const { entries } = await driver.entriesSince(cursor ?? undefined);
				expect(entries.filter(isUserInput)).toHaveLength(1);
				expect(finalAnswerParts(entries, text, false)).toEqual([MOCK_PLAIN_REPLY]);
				expect(finalAnswerParts(entries, "/skill:probe 개발 배포", false)).toBeUndefined();
			} finally {
				await driver.stop();
				skillEnv.close();
			}
		},
		DEADLINE_MS * 2,
	);

	// The mailbox classifies failed turns from omp's error text with regexes (src/core/failure-patterns.ts): a provider
	// limit picks the quota notice and fallback, an overflow the compaction path. These pin that the text this omp
	// version reports for a real provider error still lands on the right kind.
	for (const [status, message, kind] of [
		[429, "Rate limit reached for requests", "provider_limit"],
		[400, "This model's maximum context length is 128000 tokens", "context_overflow"],
	] as const) {
		test(
			`7: a provider ${status} ends the turn with an error the mailbox classifies as ${kind}`,
			async () => {
				const record = msg(`[[error:${status} ${message}]] fail please`);
				const final = nextFinal(finals.length);
				await router.route(record);
				const settled = await final;
				expect(settled.status).toBe("error");
				expect(classifyFailure(settled.error ?? "")).toMatchObject({ kind });
			},
			DEADLINE_MS * 2,
		);
	}
});
