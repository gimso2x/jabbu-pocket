import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigError, type CouncilConfig, council } from "../src/config";
import { parseCommand } from "../src/core/types";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { COUNCIL_CONTEXT_FILE, COUNCIL_CONTEXT_INLINE_MAX, createCouncilService } from "../src/daemon/daemon-council";
import { DaemonQuotaGate } from "../src/daemon/daemon-quota";
import { LIVE_FIELDS } from "../src/daemon/reload";
import {
	answerPrompt,
	type CouncilCall,
	type CouncilCallInput,
	type CouncilCallResult,
	type CouncilContext,
	type CouncilStage,
	oneLine,
	runCouncil,
} from "../src/dispatch/council";
import { clipUtf8, NO_TOOL_PROMPT_MAX_BYTES } from "../src/dispatch/council-budget";
import {
	extractReferencedPaths,
	NO_TOOL_SYSTEM_PROMPT,
	readReferencedFiles,
	runNoToolCall,
	splitMaterialChunks,
} from "../src/dispatch/council-notool";
import { COUNCIL_UNCONFIGURED_TEXT, CouncilService, type CouncilServiceDeps } from "../src/dispatch/council-run";
import { ompPrintArgs } from "../src/dispatch/omp";
import { runOmpPrintJson } from "../src/dispatch/omp-json";
import type { GitRunner } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { asFilePrompt } from "../src/omp/system-prompt-file";
import { PROMPT_LANGUAGES } from "../src/prompt-language";
import { redact } from "../src/redact";
import { headlessFloorsPrompt } from "../src/safety/prompt";
import type { LaneRow } from "../src/store/lane-rows";
import { inlinePromptFile } from "./helpers/prompt-file";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";

/** One config block judged by its declared rule, as `loadConfig` does. */
const councilOf = (path: string, value: unknown): CouncilConfig | undefined =>
	value === undefined ? undefined : council(value, "council", { path, home: "/", boot: false, warnings: [] });

const MODELS = ["a/one", "b/two", "c/three"];

/** Fake runner: records every call; the answer of a model is `answer from <model>` unless `fail` names it. */
function fakeCall(fail: Record<string, string> = {}) {
	const calls: CouncilCallInput[] = [];
	const call: CouncilCall = async (input) => {
		calls.push(input);
		const failure = fail[`${input.model}:${input.stage}`] ?? fail[input.model];
		if (failure === "timeout") return { ok: false, output: "", timedOut: true };
		if (failure !== undefined) return { ok: false, output: "", failure };
		return { ok: true, output: `${input.stage} from ${input.model.replace("/", "-")}` };
	};
	return { call, calls };
}

/** Fake runner that flips the hold on once every call of `stage` has returned: a quota hold recorded mid-council by a concurrent live turn. */
function stagedHold(stage: CouncilStage) {
	const { call, calls } = fakeCall();
	let held = false;
	const staged: CouncilCall = async (input) => {
		const result = await call(input);
		if (input.stage === stage && calls.filter((c) => c.stage === stage).length === MODELS.length) held = true;
		return result;
	};
	return { call: staged, calls, isHeld: () => held };
}

describe("runCouncil", () => {
	test("runs answer, critique, synth in order and synthModel defaults to models[0]", async () => {
		const { call, calls } = fakeCall();
		const outcome = await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		expect(outcome.ok).toBe(true);
		expect(calls.map((c) => c.stage)).toEqual([
			"answer",
			"answer",
			"answer",
			"critique",
			"critique",
			"critique",
			"synth",
		]);
		expect(calls.at(-1)?.model).toBe("a/one");
		expect(outcome.text).toContain("synth from a-one");
		expect(outcome.text).toContain("• b/two(B): answer from b-two");
	});

	test("independent answers get only the question, not another model's answer", async () => {
		const { call, calls } = fakeCall();
		await runCouncil({ config: { models: MODELS }, question: "Q-UNIQUE?", call });
		for (const c of calls.filter((x) => x.stage === "answer")) {
			expect(c.task).toContain("Q-UNIQUE?");
			expect(c.task).not.toContain("answer from");
		}
	});

	test("critique prompts show other answers anonymously and omit the model's own", async () => {
		const { call, calls } = fakeCall();
		await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		const critiqueB = calls.find((c) => c.stage === "critique" && c.model === "b/two");
		expect(critiqueB?.task).toContain("### A");
		expect(critiqueB?.task).toContain("### C");
		expect(critiqueB?.task).not.toContain("### B");
		expect(critiqueB?.task).not.toContain("answer from b-two");
		for (const c of calls.filter((x) => x.stage !== "answer")) {
			for (const model of MODELS) expect(c.task).not.toContain(model);
		}
	});

	test("critiqueRounds 0 skips the critique stage", async () => {
		const { call, calls } = fakeCall();
		await runCouncil({ config: { models: MODELS, critiqueRounds: 0, synthModel: "c/three" }, question: "Q?", call });
		expect(calls.map((c) => c.stage)).toEqual(["answer", "answer", "answer", "synth"]);
		expect(calls.at(-1)?.model).toBe("c/three");
	});

	test("a failing or timed-out model is dropped and marked, the rest continue", async () => {
		const { call, calls } = fakeCall({ "b/two": "timeout" });
		const outcome = await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		expect(outcome.ok).toBe(true);
		expect(outcome.text).toContain("• b/two: ⚠ 실패(시간 초과) — 제외");
		expect(calls.filter((c) => c.stage === "critique").map((c) => c.model)).toEqual(["a/one", "c/three"]);
		const synth = calls.at(-1)?.task ?? "";
		expect(synth).toContain("### A");
		expect(synth).toContain("### B");
		expect(synth).not.toContain("### C");
	});

	test("each progress line names the models that failed that stage, and only those", async () => {
		const linesOf = async (fail: Record<string, string>) => {
			const lines: string[] = [];
			await runCouncil({
				config: { models: MODELS },
				question: "Q?",
				call: fakeCall(fail).call,
				progress: (line) => void lines.push(line),
			});
			return lines.map((line) => MODELS.filter((model) => line.includes(model)));
		};
		expect(await linesOf({})).toEqual([[], []]);
		expect(await linesOf({ "b/two": "timeout" })).toEqual([["b/two"], []]);
		expect(await linesOf({ "c/three:critique": "종료 코드 1" })).toEqual([[], ["c/three"]]);
	});

	test("a failed answer retries once on its fallback model, which then takes the model's place", async () => {
		const { call, calls } = fakeCall({ "b/two": "429 usage limit" });
		const outcome = await runCouncil({
			config: { models: MODELS, fallbacks: { "b/two": "z/spare" } },
			question: "Q?",
			call,
		});
		expect(outcome.ok).toBe(true);
		expect(calls.filter((c) => c.stage === "answer").map((c) => c.model)).toEqual([...MODELS, "z/spare"]);
		expect(calls.filter((c) => c.stage === "critique").map((c) => c.model)).toEqual(["a/one", "z/spare", "c/three"]);
		expect(outcome.text).toContain("• z/spare(B) [b/two 실패(429 usage limit)로 대체]: answer from z-spare");
		expect(outcome.report).toContain("## z/spare (B) — b/two 실패(429 usage limit)로 대체");
	});

	test("a fallback model under a quota hold is never called and the participant stays failed", async () => {
		const { call, calls } = fakeCall({ "b/two": "429 usage limit" });
		const outcome = await runCouncil({
			config: { models: MODELS, fallbacks: { "b/two": "z/spare" } },
			question: "Q?",
			call,
			quotaRefusal: (m) => (m === "z/spare" ? "쿼터 보류" : undefined),
		});
		expect(outcome.ok).toBe(true);
		expect(calls.some((c) => c.model === "z/spare")).toBe(false);
		expect(calls.filter((c) => c.stage === "critique").map((c) => c.model)).toEqual(["a/one", "c/three"]);
		expect(outcome.text).toContain("• b/two: ⚠ 실패(429 usage limit) — 제외");
		expect(outcome.text).not.toContain("z/spare");
	});

	test("a timed-out model retries on its fallback; one without a fallback is not retried; a failed fallback is marked", async () => {
		const timed = fakeCall({ "b/two": "timeout", "a/one": "429" });
		const retried = await runCouncil({
			config: { models: MODELS, fallbacks: { "b/two": "z/spare" } },
			question: "Q?",
			call: timed.call,
		});
		expect(timed.calls.filter((c) => c.stage === "answer").map((c) => c.model)).toEqual([...MODELS, "z/spare"]);
		expect(retried.text).toContain("• z/spare(A) [b/two 실패(시간 초과)로 대체]: answer from z-spare");
		expect(retried.text).toContain("• a/one: ⚠ 실패(429) — 제외");
		const both = fakeCall({ "b/two": "429", "z/spare": "down" });
		const outcome = await runCouncil({
			config: { models: MODELS, fallbacks: { "b/two": "z/spare" } },
			question: "Q?",
			call: both.call,
		});
		expect(both.calls.filter((c) => c.model === "z/spare").map((c) => c.stage)).toEqual(["answer"]);
		expect(outcome.text).toContain("• z/spare [b/two 실패(429)로 대체]: ⚠ 실패(down) — 제외");
	});

	test("a failed critique is marked but does not stop the synthesis", async () => {
		const { call } = fakeCall({ "c/three:critique": "boom" });
		const outcome = await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		expect(outcome.ok).toBe(true);
		expect(outcome.text).toContain("(비판 실패: boom)");
	});

	test("fails when fewer than two models answered and never reaches synthesis", async () => {
		const { call, calls } = fakeCall({ "b/two": "x", "c/three": "y" });
		const outcome = await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		expect(outcome.ok).toBe(false);
		expect(outcome.text).toContain("답한 모델이 1개뿐");
		expect(calls.every((c) => c.stage === "answer")).toBe(true);
	});

	test("a throwing runner counts as that model's failure", async () => {
		const call: CouncilCall = async (input) => {
			if (input.model === "a/one" && input.stage === "answer") throw new Error("spawn failed");
			return { ok: true, output: "fine" };
		};
		const outcome = await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		expect(outcome.ok).toBe(true);
		expect(outcome.text).toContain("a/one: ⚠ 실패(spawn failed)");
	});

	test("passes timeoutSec (default 600) as milliseconds", async () => {
		const first = fakeCall();
		await runCouncil({ config: { models: MODELS }, question: "Q?", call: first.call });
		expect(first.calls[0]?.timeoutMs).toBe(600_000);
		const second = fakeCall();
		await runCouncil({ config: { models: MODELS, timeoutSec: 30 }, question: "Q?", call: second.call });
		expect(second.calls[0]?.timeoutMs).toBe(30_000);
	});

	test("a quota hold recorded after the answers skips the critique and synthesis calls", async () => {
		const staged = stagedHold("answer");
		const outcome = await runCouncil({
			config: { models: MODELS },
			question: "Q?",
			call: staged.call,
			quotaRefusal: (m) => (staged.isHeld() ? `쿼터 보류(${m})` : undefined),
		});
		expect(outcome.ok).toBe(false);
		expect(staged.calls.filter((c) => c.stage === "critique")).toEqual([]);
		expect(staged.calls.filter((c) => c.stage === "synth")).toEqual([]);
		expect(outcome.text).toContain("종합(a/one)이 쿼터 보류(a/one)");
	});

	test("a quota hold recorded after the critique skips only the synthesis", async () => {
		const staged = stagedHold("critique");
		const outcome = await runCouncil({
			config: { models: MODELS },
			question: "Q?",
			call: staged.call,
			quotaRefusal: (m) => (staged.isHeld() ? `쿼터 보류(${m})` : undefined),
		});
		expect(outcome.ok).toBe(false);
		expect(staged.calls.filter((c) => c.stage === "critique")).toHaveLength(MODELS.length);
		expect(staged.calls.filter((c) => c.stage === "synth")).toEqual([]);
		expect(outcome.text).toContain("종합(a/one)이 쿼터 보류(a/one)");
	});

	test("a quota hold on one model skips only its critique and the synthesis still runs", async () => {
		const staged = stagedHold("answer");
		const outcome = await runCouncil({
			config: { models: MODELS },
			question: "Q?",
			call: staged.call,
			quotaRefusal: (m) => (staged.isHeld() && m === "b/two" ? "쿼터 보류" : undefined),
		});
		expect(outcome.ok).toBe(true);
		expect(staged.calls.filter((c) => c.stage === "critique").map((c) => c.model)).toEqual(["a/one", "c/three"]);
		expect(staged.calls.filter((c) => c.stage === "synth")).toHaveLength(1);
		expect(outcome.text).toContain("(비판 실패: 쿼터 보류)");
	});
});

function harness(overrides: Partial<CouncilServiceDeps> = {}) {
	const posts: Array<{ originKey: string; threadRef: string; opRef: string; text: string }> = [];
	const saved: string[] = [];
	const charges: Array<{ originKey: string; costUsd: number; calls: number }> = [];
	const { call, calls } = fakeCall();
	const service = new CouncilService({
		config: () => ({ models: MODELS }),
		call,
		post: (input) => void posts.push(input),
		charge: (originKey, costUsd, calls) => void charges.push({ originKey, costUsd, calls }),
		frozenReason: () => undefined,
		quotaRefusal: () => undefined,
		costRefusal: () => undefined,
		saveReport: (stamp, report) => {
			saved.push(report);
			return `council/${stamp}.md`;
		},
		now: () => 1_000,
		log: { info: () => {}, warn: () => {} },
		...overrides,
	});
	return { service, posts, saved, calls, charges };
}

describe("CouncilService", () => {
	test("unconfigured answers with the setup example and runs nothing", async () => {
		const { service, calls } = harness({ config: () => undefined });
		const reply = await service.request("o", "t", "Q?");
		expect(reply).toBe(COUNCIL_UNCONFIGURED_TEXT);
		expect(reply).toContain('"models"');
		expect(calls).toEqual([]);
	});

	test("posts progress and the final result in the asking thread, with the report path", async () => {
		const { service, posts, saved } = harness();
		const reply = await service.request("origin-1", "thread-1", "Q?");
		expect(reply).toContain("협의를 시작했습니다");
		await service.idle();
		expect(posts.every((p) => p.originKey === "origin-1" && p.threadRef === "thread-1")).toBe(true);
		expect(posts.map((p) => p.opRef.split(":").at(-1))).toEqual(["step1", "step2", "done"]);
		expect(new Set(posts.map((p) => p.opRef)).size).toBe(posts.length);
		expect(posts.at(-1)?.text).toContain("원문: `council/");
		expect(saved).toHaveLength(1);
	});

	test("onRunning reports start before the reply and end after the result is posted", async () => {
		const events: string[] = [];
		const { service } = harness({
			post: (input) => void events.push(`post:${input.opRef.split(":").at(-1)}`),
			onRunning: (input, running) => void events.push(`${running ? "start" : "end"}:${input.threadRef}`),
		});
		await service.request("origin-1", "thread-1", "Q?");
		expect(events[0]).toBe("start:thread-1");
		await service.idle();
		expect(events.at(-2)).toBe("post:done");
		expect(events.at(-1)).toBe("end:thread-1");
	});

	test("one council per origin at a time; another origin may run", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { service, calls } = harness({
			call: async (input) => {
				await gate;
				return { ok: true, output: input.stage };
			},
		});
		expect(service.running).toBe(0);
		await service.request("o1", "t", "Q?");
		expect(await service.request("o1", "t", "again")).toContain("이미");
		expect(await service.request("o2", "t", "Q?")).toContain("협의를 시작했습니다");
		expect(service.running).toBe(2);
		expect(calls).toEqual([]);
		release();
		await service.idle();
		expect(service.running).toBe(0);
		expect(await service.request("o1", "t", "after")).toContain("협의를 시작했습니다");
		release();
		await service.idle();
	});

	test.each([
		["frozen", { frozenReason: () => "동결 중입니다" }, "동결 중입니다"],
		["quota", { quotaRefusal: (m: string) => (m === "b/two" ? "쿼터 보류" : undefined) }, "b/two: 쿼터 보류"],
		["cost", { costRefusal: () => "오늘 비용이 하루 상한에 닿았습니다" }, "하루 상한"],
	] as const)("%s refusal starts nothing", async (_name, override, text) => {
		const { service, calls, posts } = harness(override);
		const reply = await service.request("o", "t", "Q?");
		expect(reply).toContain("시작하지 않았습니다");
		expect(reply).toContain(text);
		await service.idle();
		expect(calls).toEqual([]);
		expect(posts).toEqual([]);
	});

	test("a held fallback is never called through the service; the participant stays failed", async () => {
		const seen: CouncilCallInput[] = [];
		const { service, posts } = harness({
			config: () => ({ models: MODELS, fallbacks: { "b/two": "z/spare" } }),
			call: async (input) => {
				seen.push(input);
				if (input.model === "b/two" && input.stage === "answer")
					return { ok: false, output: "", failure: "429 usage limit" };
				return { ok: true, output: `${input.stage} from ${input.model.replace("/", "-")}` };
			},
			quotaRefusal: (m: string) => (m === "z/spare" ? "쿼터 보류" : undefined),
		});
		expect(await service.request("o", "t", "Q?")).toContain("협의를 시작했습니다");
		await service.idle();
		expect(seen.some((c) => c.model === "z/spare")).toBe(false);
		expect(posts.at(-1)?.text).toContain("• b/two: ⚠ 실패(429 usage limit) — 제외");
		expect(posts.at(-1)?.text).not.toContain("z/spare");
	});

	test("a wildcard (*) hold for this origin refuses council from that origin only", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-star-hold-"));
		try {
			const now = Date.parse("2026-11-26T06:00:00Z");
			const logs: string[] = [];
			const config = {
				homeDir: home,
				timezone: "Asia/Seoul",
				model: "plainmodel", // no "/" → the failing turn's provider is unknown
				quotaGate: { holdPct: 95, pollMinutes: 5 },
			};
			const ctx = {
				get options() {
					return { config };
				},
				clock: { now: () => now },
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
			} as unknown as DaemonContext;
			const gate = new DaemonQuotaGate(ctx);
			gate.noteQuotaError({
				originKey: "origin-star",
				threadRef: "t",
				reason: "[1310][Weekly/Monthly Limit Exhausted]",
			});
			// Control: the same hold blocks a regular turn for this origin, and no other origin.
			expect(gate.holdReasonForOrigin("origin-star")).toBeDefined();
			expect(gate.holdReasonForOrigin("origin-other")).toBeUndefined();
			// Without the origin the wildcard hold is invisible to a model-only refusal check.
			expect(gate.refusalFor("a/one")).toBeUndefined();
			expect(gate.refusalFor("a/one", "origin-star")).toBeDefined();

			const { service, calls, posts } = harness({
				config: () => ({ models: MODELS }),
				quotaRefusal: (model, originKey) => gate.refusalFor(model, originKey),
			});
			const reply = await service.request("origin-star", "t", "Q?");
			expect(reply).toContain("시작하지 않았습니다");
			await service.idle();
			expect(calls).toEqual([]);
			expect(posts).toEqual([]);
			// Another origin is not held: its council starts.
			expect(await service.request("origin-other", "t", "Q?")).toContain("협의를 시작했습니다");
			await service.idle();
			expect(calls.length).toBeGreaterThan(0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a council call's own quota failure is recorded as a hold, so the next council is refused at the start gate", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-quota-hold-"));
		try {
			const now = Date.parse("2026-11-26T06:00:00Z");
			const logs: string[] = [];
			const config = {
				homeDir: home,
				timezone: "Asia/Seoul",
				model: "plainmodel",
				quotaGate: { holdPct: 95, pollMinutes: 5 },
			};
			const ctx = {
				get options() {
					return { config };
				},
				clock: { now: () => now },
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
			} as unknown as DaemonContext;
			const gate = new DaemonQuotaGate(ctx);
			const noted: Array<{ originKey: string; threadRef: string; model?: string; reason: string }> = [];
			const LIMIT = "[1310][Weekly/Monthly Limit Exhausted]";
			const { service, posts } = harness({
				config: () => ({ models: MODELS }),
				call: async (input) => {
					if (input.model === "a/one" && input.stage === "critique") return { ok: false, output: "", failure: LIMIT };
					return { ok: true, output: `${input.stage} from ${input.model.replace("/", "-")}` };
				},
				quotaRefusal: (model) => gate.refusalFor(model),
				noteQuotaError: (info) => {
					noted.push(info);
					gate.noteQuotaError(info);
				},
			});
			expect(await service.request("origin-f4", "t", "Q?")).toContain("협의를 시작했습니다");
			await service.idle();
			// The critique's quota failure is recorded once, with the failing model and reason.
			expect(noted).toEqual([{ originKey: "origin-f4", threadRef: "t", model: "a/one", reason: LIMIT }]);
			// The hold recorded on the critique's refusal takes the synthesis from a/one; another model that answered does it.
			expect(posts.at(-1)?.text).toContain("협의 결과 · 종합 b/two (a/one가 쿼터 보류 중이라 바꿈)");
			expect(posts.at(-1)?.text).toContain("(비판 실패: [1310][Weekly/Monthly Limit Exhausted])");
			// The next council for the same origin is refused at the start gate.
			expect(gate.refusalFor("a/one")).toBeDefined();
			expect(await service.request("origin-f4", "t", "Q again?")).toContain("시작하지 않았습니다");
			await service.idle();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a non-limit council failure records no hold; a rate-limited one is passed through but opens no hold", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-quota-hold-neg-"));
		try {
			const now = Date.parse("2026-11-26T06:00:00Z");
			const logs: string[] = [];
			const config = {
				homeDir: home,
				timezone: "Asia/Seoul",
				model: "plainmodel",
				quotaGate: { holdPct: 95, pollMinutes: 5 },
			};
			const ctx = {
				get options() {
					return { config };
				},
				clock: { now: () => now },
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
			} as unknown as DaemonContext;
			const gate = new DaemonQuotaGate(ctx);
			const noted: Array<{ originKey: string; threadRef: string; model?: string; reason: string }> = [];
			const failCritique =
				(failure: string): CouncilServiceDeps["call"] =>
				async (input) => {
					if (input.model === "a/one" && input.stage === "critique") return { ok: false, output: "", failure };
					return { ok: true, output: `${input.stage} from ${input.model.replace("/", "-")}` };
				};
			const deps = (failure: string): Partial<CouncilServiceDeps> => ({
				config: () => ({ models: MODELS }),
				call: failCritique(failure),
				quotaRefusal: (model) => gate.refusalFor(model),
				noteQuotaError: (info) => {
					noted.push(info);
					gate.noteQuotaError(info);
				},
			});
			// A plain failure records nothing and the synth still runs.
			const plain = harness(deps("종료 코드 1"));
			await plain.service.request("origin-f4-neg", "t", "Q?");
			await plain.service.idle();
			expect(noted).toEqual([]);
			expect(gate.refusalFor("a/one")).toBeUndefined();
			expect(plain.posts.at(-1)?.text).toContain("협의 결과");
			// A rate-limited failure reaches the hook (the skip policy lives in the gate, like live turns),
			// but opens no hold.
			const limited = harness(deps("429 rate limit, retry after 60 seconds"));
			await limited.service.request("origin-f4-neg", "t", "Q?");
			await limited.service.idle();
			expect(noted).toHaveLength(1);
			expect(noted[0]?.reason).toBe("429 rate limit, retry after 60 seconds");
			expect(gate.refusalFor("a/one")).toBeUndefined();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("a failed council is reported as a failure result", async () => {
		const { service, posts } = harness({ call: async () => ({ ok: false, output: "", failure: "종료 코드 1" }) });
		await service.request("o", "t", "Q?");
		await service.idle();
		expect(posts.at(-1)?.text).toContain("협의가 끝나지 못했습니다");
	});
});

describe("council cost accounting", () => {
	test("every call's cost, failed ones included, is charged to the asking origin and shown in the result", async () => {
		const { service, posts, charges } = harness({
			call: async (input) =>
				input.model === "b/two" && input.stage === "answer"
					? { ok: false, output: "", failure: "x", costUsd: 0.25, calls: 1 }
					: { ok: true, output: input.stage, costUsd: 0.5, calls: 2 },
		});
		await service.request("origin-9", "t", "Q?");
		await service.idle();
		// a, c answer + a, c critique + synth at 0.5 each, plus b's failed answer at 0.25
		expect(charges.every((c) => c.originKey === "origin-9")).toBe(true);
		expect(charges.reduce((sum, c) => sum + c.costUsd, 0)).toBeCloseTo(2.75);
		expect(charges.reduce((sum, c) => sum + c.calls, 0)).toBe(11);
		expect(posts.at(-1)?.text).toContain("비용 약 $2.75");
	});

	test("a call without usage charges nothing", async () => {
		const { service, charges } = harness();
		await service.request("o", "t", "Q?");
		await service.idle();
		expect(charges).toEqual([]);
	});

	test("a daily cap hit mid-run stops further calls and reports the answers so far", async () => {
		const { call, calls } = fakeCall();
		const charges: Array<{ originKey: string; costUsd: number; calls: number }> = [];
		const { service, posts } = harness({
			call: async (input) => {
				const result = await call(input);
				return { ...result, costUsd: 0.5, calls: 1 };
			},
			charge: (originKey, costUsd, n) => void charges.push({ originKey, costUsd, calls: n }),
			costRefusal: () => (charges.length === 0 ? undefined : "오늘 비용이 하루 상한에 닿았습니다"),
		});
		await service.request("o", "t", "Q?");
		await service.idle();
		// The three answers run; the cap flips after the first charge, so no critique or synth call follows.
		expect(calls.map((c) => c.stage)).toEqual(["answer", "answer", "answer"]);
		expect(charges).toHaveLength(3);
		expect(posts.at(-1)?.text).toContain("answer from a-one");
		expect(posts.at(-1)?.text).toContain("오늘 비용이 하루 상한에 닿았습니다");
		expect(posts.at(-1)?.text).toContain("비용 약 $1.50");
	});

	test("omp json mode: runOmpPrintJson reads the final answer and summed cost", async () => {
		const event = (role: string, text: string, total?: number) =>
			JSON.stringify({
				type: "message_end",
				message: {
					role,
					content: [{ type: "text", text }],
					...(total === undefined ? {} : { usage: { cost: { total } } }),
				},
			});
		const stdout = [
			'{"type":"agent_start"}',
			event("user", "hi"),
			event("assistant", "thinking", 0.1),
			event("assistant", "final answer", 0.2),
			'{"type":"message_end","message":{"role":"assis',
		].join("\n");
		let argv: string[] = [];
		const result = await runOmpPrintJson({
			task: "T",
			cwd: "/tmp",
			systemPromptAppendix: "",
			ompBin: "omp",
			model: "a/one",
			run: async (cmd) => {
				argv = cmd;
				return { code: 0, stdout, timedOut: false };
			},
		});
		expect(argv.slice(-4)).toEqual(["--mode", "json", "--", "T"]);
		expect(result).toMatchObject({ ok: true, output: "final answer", calls: 2 });
		expect(result.costUsd).toBeCloseTo(0.3);
	});

	test("omp json mode: the appendix reaches omp as an owner-only file path, not argv text, gone after the run", async () => {
		const appendix = `FLOORS\n${"회의".repeat(50_000)}`;
		let raw: string[] = [];
		let during: { text: string; mode: number } | undefined;
		await runOmpPrintJson({
			task: "T",
			cwd: "/tmp",
			systemPromptAppendix: appendix,
			ompBin: "omp",
			run: async (cmd) => {
				raw = cmd;
				const path = cmd[cmd.indexOf("--append-system-prompt") + 1] as string;
				during = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 };
				return { code: 0, stdout: "", timedOut: false };
			},
		});
		const path = raw[raw.indexOf("--append-system-prompt") + 1] as string;
		expect(raw.some((word) => word.includes("FLOORS"))).toBe(false);
		expect(during).toEqual({ text: appendix, mode: 0o600 });
		expect(existsSync(path)).toBe(false);
		expect(raw.slice(-4)).toEqual(["--mode", "json", "--", "T"]);
	});
});

describe("createCouncilService", () => {
	test("a logger the daemon sets after creating the service is the one a request uses", async () => {
		let log: { info: (event: string) => void; warn: (event: string) => void } | undefined;
		const events: string[] = [];
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-svc-"));
		const ctx = {
			options: { config: { homeDir: home, timezone: "UTC", council: { models: ["a/one", "b/two"] } } },
			clock: { now: () => 0 },
			frozen: () => undefined,
			get log() {
				return log;
			},
		} as unknown as DaemonContext;
		const service = createCouncilService(ctx, async () => ({ code: 1, stdout: "", stderr: "x" }) as never);
		log = { info: (event) => events.push(event), warn: (event) => events.push(event) };
		try {
			expect(await service.request("o", "t", "Q?")).toContain("협의를 시작했습니다");
			expect(events).toContain("council_started");
			await service.idle();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	// r69 F3: the ledger only holds settled turns, so a council request must also see the running turns'
	// live spend, or it starts after the day's cap was already effectively reached.
	test("a live turn's spend counts toward the daily cap: booked $8 + live $5 refuses at a $10 cap", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-live-"));
		const ctx = {
			options: {
				config: {
					homeDir: home,
					timezone: "UTC",
					council: { models: ["a/one", "b/two"] },
					costCap: { dailyUsd: 10 },
				},
			},
			clock: { now: () => 0 },
			frozen: () => undefined,
			store: { dailyCost: () => 8 },
			router: {
				busyOrigins: () => ["o1"],
				mailbox: () => ({ state: { liveCostUsd: 5 } }),
			},
			log: { info: () => {}, warn: () => {} },
		} as unknown as DaemonContext;
		const service = createCouncilService(ctx, async () => ({ code: 1, stdout: "", stderr: "x" }) as never);
		try {
			const reply = await service.request("o", "t", "Q?");
			expect(reply).toContain("시작하지 않았습니다");
			expect(reply).toContain("하루 상한");
			expect(reply).toContain("$13.00");
			expect(reply).toContain("진행 중인 턴 $5.00 포함");
			await service.idle();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("live spend under the cap still starts the council", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-live-"));
		const ctx = {
			options: {
				config: {
					homeDir: home,
					timezone: "UTC",
					council: { models: ["a/one", "b/two"] },
					costCap: { dailyUsd: 10 },
				},
			},
			clock: { now: () => 0 },
			frozen: () => undefined,
			store: { dailyCost: () => 8 },
			router: {
				busyOrigins: () => ["o1"],
				mailbox: () => ({ state: { liveCostUsd: 1 } }),
			},
			log: { info: () => {}, warn: () => {} },
		} as unknown as DaemonContext;
		const service = createCouncilService(ctx, async () => ({ code: 1, stdout: "", stderr: "x" }) as never);
		try {
			expect(await service.request("o", "t", "Q?")).toContain("협의를 시작했습니다");
			await service.idle();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("createCouncilService failed-charge retry (r71 F6)", () => {
	/** A store whose `addDailyUsage` throws for the first `failures` writes, then lands them. */
	function chargeHarness(failures: number, dailyUsd?: number) {
		const recorded: Array<{ day: string; originKey: string; cost: number; calls: number }> = [];
		const warns: string[] = [];
		let remaining = failures;
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-charge-"));
		const log = {
			info: () => {},
			warn: (event: string) => void warns.push(event),
		};
		const stdout = JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				usage: { cost: { total: 0.5 } },
			},
		});
		const ctx = {
			options: {
				config: {
					homeDir: home,
					timezone: "UTC",
					council: { models: ["a/one", "b/two"] },
					...(dailyUsd === undefined ? {} : { costCap: { dailyUsd } }),
				},
			},
			clock: { now: () => 1_000 },
			frozen: () => undefined,
			store: {
				addDailyUsage(input: { day: string; originKey: string; cost: number; calls: number }) {
					if (remaining > 0) {
						remaining -= 1;
						throw new Error("db locked");
					}
					recorded.push(input);
				},
				dailyCost: (day: string, originKey?: string) =>
					recorded
						.filter((r) => r.day === day && (originKey === undefined || r.originKey === originKey))
						.reduce((sum, r) => sum + r.cost, 0),
				recordAnswer: () => {},
			},
			get log() {
				return log;
			},
		} as unknown as DaemonContext;
		const service = createCouncilService(ctx, async () => ({ code: 0, stdout, timedOut: false }) as never);
		return {
			service,
			recorded,
			warns,
			cleanup: () => rmSync(home, { recursive: true, force: true }),
		};
	}

	test("a failed charge is retried on the next call and eventually lands", async () => {
		const { service, recorded, warns, cleanup } = chargeHarness(1);
		try {
			expect(await service.request("o", "t", "Q?")).toContain("협의를 시작했습니다");
			await service.idle();
			// 2 answers + 2 critiques + synth, 0.5 each; the first write failed and was retried.
			expect(recorded).toHaveLength(5);
			expect(recorded.reduce((sum, r) => sum + r.cost, 0)).toBeCloseTo(2.5);
			expect(recorded.reduce((sum, r) => sum + r.calls, 0)).toBe(5);
			expect(recorded.every((r) => r.originKey === "o")).toBe(true);
			expect(warns.filter((event) => event === "usage_daily_failed")).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	test("charges still pending when the store keeps failing count toward the next costRefusal", async () => {
		const { service, recorded, warns, cleanup } = chargeHarness(Number.POSITIVE_INFINITY, 2);
		try {
			expect(await service.request("o", "t", "Q?")).toContain("협의를 시작했습니다");
			await service.idle();
			expect(recorded).toEqual([]);
			// Per-call costRefusal (#1660) stops call 5 once 4 pending charges ($2.00) hit the $2 cap: 1+2+3+4 = 10 attempts.
			expect(warns.filter((event) => event === "usage_daily_failed")).toHaveLength(10);
			// The store reads $0, but the 4 × $0.50 pending charges are $2.00 — at the $2 cap.
			const reply = await service.request("o", "t", "Q again?");
			expect(reply).toContain("시작하지 않았습니다");
			expect(reply).toContain("하루 상한");
		} finally {
			cleanup();
		}
	});
});

describe("council config and command", () => {
	const path = "/home/config.json";
	const reason = (value: unknown): string | undefined => {
		try {
			councilOf(path, value);
			return undefined;
		} catch (error) {
			return error instanceof ConfigError ? error.message : String(error);
		}
	};

	test("accepts 2 to 4 models with optional keys", () => {
		expect(councilOf(path, undefined)).toBeUndefined();
		expect(councilOf(path, { models: ["a/x", "b/y"] })).toEqual({ models: ["a/x", "b/y"] });
		expect(
			councilOf(path, { models: ["a/x", "b/y", "c/z", "d/w"], synthModel: "c/z", critiqueRounds: 0, timeoutSec: 120 }),
		).toEqual({ models: ["a/x", "b/y", "c/z", "d/w"], synthModel: "c/z", critiqueRounds: 0, timeoutSec: 120 });
		expect(councilOf(path, { models: ["a/x", "b/y"], fallbacks: { "b/y": "c/z" } })).toEqual({
			models: ["a/x", "b/y"],
			fallbacks: { "b/y": "c/z" },
		});
	});

	test.each([
		["council.models", { models: ["a/x"] }],
		["council.models", { models: ["a/x", "b/y", "c/z", "d/w", "e/v"] }],
		["council.models", { models: ["a/x", "a/x"] }],
		["council.models", { models: ["a/x", 3] }],
		["council.models", { models: ["a/x", "--evil"] }],
		["council.synthModel", { models: ["a/x", "b/y"], synthModel: "bad model" }],
		["council.critiqueRounds", { models: ["a/x", "b/y"], critiqueRounds: 2 }],
		["council.timeoutSec", { models: ["a/x", "b/y"], timeoutSec: 0 }],
		["council.fallbacks", { models: ["a/x", "b/y"], fallbacks: { "c/z": "d/w" } }],
		["council.fallbacks", { models: ["a/x", "b/y"], fallbacks: { "b/y": "a/x" } }],
		["council.fallbacks", { models: ["a/x", "b/y"], fallbacks: { "b/y": "bad model" } }],
		["council.fallbacks", { models: ["a/x", "b/y", "c/z"], fallbacks: { "a/x": "d/w", "b/y": "d/w" } }],
		["council.fallbacks", { models: ["a/x", "b/y"], fallbacks: ["c/z"] }],
		["council.extra", { models: ["a/x", "b/y"], extra: 1 }],
		["council", "a/x"],
	])("rejects %s", (field, value) => {
		expect(reason(value)).toContain(`field=${field}`);
	});

	test("is reloadable and parsed as a command taking an argument", () => {
		expect(LIVE_FIELDS).toContain("council");
		expect(parseCommand("!council 왜 하늘은 파랗지?")).toEqual({ kind: "council", arg: "왜 하늘은 파랗지?" });
		expect(parseCommand("!council")).toEqual({ kind: "council", arg: "" });
	});
});

describe("oneLine", () => {
	test("제목·굵은 글씨 머리말은 건너뛰고 첫 본문 줄을 고른다", () => {
		expect(oneLine("## 작은 팀 백엔드 선택 권고:**\n\n**SQLite로 시작**하고 필요할 때 옮기세요.")).toBe(
			"SQLite로 시작하고 필요할 때 옮기세요.",
		);
		expect(oneLine("**결론:**\n- Postgres를 고르세요")).toBe("Postgres를 고르세요");
	});
	test("본문 줄이 없으면 첫 줄, 빈 답이면 표지", () => {
		expect(oneLine("# 제목만")).toBe("제목만");
		expect(oneLine("\n  \n")).toBe("(빈 답)");
		expect(oneLine("가".repeat(120))).toHaveLength(100);
	});
});

describe("oneLine surrogate safety", () => {
	test("a cut that lands inside an emoji does not leave a lone surrogate", () => {
		const out = oneLine(`${"a".repeat(98)}😀 뒤`);
		expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out)).toBe(false);
		expect(out.endsWith("…")).toBe(true);
	});
});

describe("default synth model after a fallback", () => {
	test("a replaced models[0] is not asked to synthesize", async () => {
		const stages: string[] = [];
		const call: CouncilCall = async (input) => {
			stages.push(`${input.stage}:${input.model}`);
			if (input.model === "a/x") return { ok: false, output: "", failure: "down" };
			return { ok: true, output: `ans ${input.model}` };
		};
		const out = await runCouncil({
			config: { models: ["a/x", "b/y"], fallbacks: { "a/x": "z/w" } },
			question: "Q?",
			call,
		});
		expect(out.ok).toBe(true);
		expect(stages.filter((s) => s.startsWith("synth:"))).toEqual(["synth:z/w"]);
	});

	test("an explicitly configured synthModel that was replaced synthesizes on its substitute", async () => {
		const stages: string[] = [];
		const call: CouncilCall = async (input) => {
			stages.push(`${input.stage}:${input.model}`);
			if (input.model === "a/x") return { ok: false, output: "", failure: "down" };
			return { ok: true, output: `ans ${input.model}` };
		};
		const out = await runCouncil({
			config: { models: ["a/x", "b/y", "c/z"], fallbacks: { "a/x": "d/w" }, synthModel: "a/x", critiqueRounds: 0 },
			question: "Q?",
			call,
		});
		expect(out.ok).toBe(true);
		expect(stages).toEqual(["answer:a/x", "answer:b/y", "answer:c/z", "answer:d/w", "synth:d/w"]);
		expect(out.text).toContain("종합 d/w");
	});

	test("when the substitute of the configured synthModel also failed, synthesis falls back to the first survivor", async () => {
		const stages: string[] = [];
		const call: CouncilCall = async (input) => {
			stages.push(`${input.stage}:${input.model}`);
			if (input.model === "a/x" || input.model === "d/w") return { ok: false, output: "", failure: "down" };
			return { ok: true, output: `ans ${input.model}` };
		};
		const out = await runCouncil({
			config: { models: ["a/x", "b/y", "c/z"], fallbacks: { "a/x": "d/w" }, synthModel: "a/x", critiqueRounds: 0 },
			question: "Q?",
			call,
		});
		expect(out.ok).toBe(true);
		expect(stages.filter((s) => s.startsWith("synth:"))).toEqual(["synth:b/y"]);
	});
});

const LANE_SHA = "0123456789abcdef0123456789abcdef01234567";
const BASE_SHA = "fedcba9876543210fedcba9876543210fedcba98";

/** A worktree lane row as the store returns it; `meta` overrides drop a field (a remote or cleaned lane). */
function laneRow(meta: Partial<LaneRow["meta"]> = {}): LaneRow {
	return {
		name: "L-1",
		title: "레인 하나",
		threadRef: "thread-1",
		originKey: "lane:origin",
		cwd: "/wt",
		sessionDir: "/sessions",
		status: "working",
		history: [],
		meta: {
			startedAt: 0,
			lastProgressAt: 0,
			steerSeq: 0,
			laneId: "L-1",
			repo: "/repo",
			worktree: "/wt",
			branch: "lane/L-1",
			baseBranch: "main",
			...meta,
		},
		createdAt: 0,
		updatedAt: 0,
	};
}

/** Fake git for a lane snapshot: HEAD, merge-base, and a stat/diff pair for `merge-base..HEAD`; worktree parts are empty. */
function laneGit(input: { diff?: string; stat?: string; fail?: string } = {}): { git: GitRunner; calls: string[][] } {
	const calls: string[][] = [];
	const diff = input.diff ?? "diff --git a/src/x.ts b/src/x.ts\n+const x = 1;\n";
	const stat = input.stat ?? " src/x.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n";
	const git: GitRunner = async (args) => {
		calls.push(args);
		const joined = args.join(" ");
		if (input.fail !== undefined && joined.includes(input.fail)) return { code: 1, stdout: "", stderr: "fatal: boom" };
		if (joined.includes("rev-parse HEAD")) return { code: 0, stdout: `${LANE_SHA}\n`, stderr: "" };
		if (joined.includes("merge-base")) return { code: 0, stdout: `${BASE_SHA}\n`, stderr: "" };
		if (joined.includes("status --porcelain")) return { code: 0, stdout: "", stderr: "" };
		if (args.includes(`${BASE_SHA}..${LANE_SHA}`))
			return { code: 0, stdout: args.includes("--stat") ? stat : diff, stderr: "" };
		return { code: 0, stdout: "", stderr: "" }; // 작업트리 diff(HEAD 대비): 변경 없음
	};
	return { git, calls };
}

/** `createCouncilService` over a fake store/git; the runner records every prompt and the `lane.diff` its cwd held. */
function laneHarness(input: {
	lane: LaneRow | undefined;
	git: GitRunner;
	threadLane?: LaneRow;
	noToolModels?: string[];
}) {
	const home = mkdtempSync(join(tmpdir(), "jabbu-council-lane-"));
	const prompts: string[] = [];
	const cmds: string[][] = [];
	const files: Array<string | undefined> = [];
	const warns: Array<{ event: string; reason?: unknown }> = [];
	const stdout = JSON.stringify({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
	});
	const ctx = {
		options: {
			config: {
				homeDir: home,
				timezone: "UTC",
				council: {
					models: ["a/one", "b/two"],
					...(input.noToolModels ? { noToolModels: input.noToolModels } : {}),
				},
			},
		},
		clock: { now: () => 1_000 },
		frozen: () => undefined,
		store: {
			getLaneByOrigin: () => input.lane,
			getLaneByThread: () => input.threadLane,
			addDailyUsage: () => {},
			dailyCost: () => 0,
			recordAnswer: () => {},
		},
		log: {
			info: () => {},
			warn: (event: string, fields?: { reason?: unknown }) => void warns.push({ event, reason: fields?.reason }),
		},
	} as unknown as DaemonContext;
	const service = createCouncilService(
		ctx,
		async (cmd, opts) => {
			cmds.push(inlinePromptFile(cmd)); // the appendix file is gone once the run settles
			prompts.push(cmd.at(-1) ?? "");
			let content: string | undefined;
			try {
				content = readFileSync(join(opts.cwd ?? "", COUNCIL_CONTEXT_FILE), "utf8");
			} catch {
				content = undefined;
			}
			files.push(content);
			return { code: 0, stdout, timedOut: false } as never;
		},
		input.git,
	);
	return { service, home, prompts, cmds, files, warns, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

describe("council lane context", () => {
	const CONTEXT: CouncilContext = {
		text: "DIFF-BODY",
		files: { [COUNCIL_CONTEXT_FILE]: "diff --git a/x b/x" },
		lane: "L-1",
		branch: "lane/L-1",
		sha: LANE_SHA,
		diffIncluded: true,
	};

	test("no context: every answer prompt is exactly the old one and calls carry no context", async () => {
		const { call, calls } = fakeCall();
		await runCouncil({ config: { models: MODELS }, question: "Q?", call });
		expect(calls[0]?.task).toBe(answerPrompt("Q?"));
		expect(calls.every((c) => c.context === undefined)).toBe(true);
	});

	test("the lane snapshot reaches every prompt and call, and the report names lane, branch and commit", async () => {
		const { call, calls } = fakeCall();
		const outcome = await runCouncil({ config: { models: MODELS }, question: "Q?", call, context: CONTEXT });
		expect(calls).toHaveLength(7); // 3 answers + 3 critiques + synth
		expect(calls.every((c) => c.context === CONTEXT)).toBe(true);
		expect(calls.every((c) => c.task.includes("DIFF-BODY") && c.task.includes("lane.diff"))).toBe(true);
		expect(outcome.report).toContain("## 레인 컨텍스트");
		expect(outcome.report).toContain("- 레인: L-1");
		expect(outcome.report).toContain("- 브랜치: lane/L-1");
		expect(outcome.report).toContain(`- 커밋: ${LANE_SHA}`);
		expect(outcome.report).toContain("- diff: 포함 (lane.diff)");
	});

	test("the start notice names the lane, branch, commit and diff inclusion", async () => {
		const { service, calls, saved } = harness({ context: async () => CONTEXT });
		const reply = await service.request("lane:origin", "thread-1", "Q?");
		expect(reply).toContain("레인 `L-1`");
		expect(reply).toContain("브랜치 `lane/L-1`");
		expect(reply).toContain(`커밋 \`${LANE_SHA.slice(0, 12)}\``);
		expect(reply).toContain("diff 포함");
		await service.idle();
		expect(calls.every((c) => c.context === CONTEXT)).toBe(true);
		expect(saved[0]).toContain("## 레인 컨텍스트");
	});

	test("a collector that throws only warns and runs a plain council", async () => {
		const warns: string[] = [];
		const { service, posts, saved } = harness({
			context: async () => {
				throw new Error("git down");
			},
			log: { info: () => {}, warn: (event) => void warns.push(event) },
		});
		const reply = await service.request("o", "t", "Q?");
		expect(reply).toContain("협의를 시작했습니다");
		expect(reply).not.toContain("레인 `");
		await service.idle();
		expect(warns).toContain("council_context_failed");
		expect(saved[0]).not.toContain("## 레인 컨텍스트");
		expect(posts.at(-1)?.text).toContain("협의 결과");
	});
});

describe("createCouncilService lane snapshot", () => {
	test("redacts the lane diff for both the prompt and lane.diff in the isolated cwd", async () => {
		// 가짜 토큰(`xoxb-TEST-0`): redact()가 xox[a-z]- 모양을 지우는지 보는 값이다. 리터럴로 두면 누출 검사
		// (gitleaks generic-api-key)가 토큰 모양으로 잡으므로 조각으로 만든다(AGENTS.md 「비밀값」).
		const token = ["xoxb", "TEST", "0"].join("-");
		const { git } = laneGit({ diff: `diff --git a/.env b/.env\n+SLACK=${token}\n` });
		const h = laneHarness({ lane: laneRow(), git });
		try {
			const reply = await h.service.request("lane:origin", "thread-1", "Q?");
			expect(reply).toContain("레인 `L-1`");
			expect(reply).toContain(`커밋 \`${LANE_SHA.slice(0, 12)}\``);
			expect(reply).toContain("diff 포함");
			await h.service.idle();
			expect(h.prompts).toHaveLength(5); // 2 answers + 2 critiques + synth
			expect(h.prompts.every((task) => task.includes("레인 변경 스냅샷"))).toBe(true);
			expect(h.prompts.join("\n")).not.toContain(token);
			expect(h.files).toHaveLength(5);
			expect(h.files[0]).toContain("[REDACTED]");
			expect(h.files[0]).not.toContain(token);
			expect(h.files[0]).toContain(`merge-base refs/heads/main ${LANE_SHA.slice(0, 12)}`);
		} finally {
			h.cleanup();
		}
	});

	test("a large diff is cut in the prompt and kept whole in lane.diff", async () => {
		const big = `diff --git a/big b/big\n+${"x".repeat(COUNCIL_CONTEXT_INLINE_MAX * 2)}\n`;
		const { git } = laneGit({ diff: big });
		const h = laneHarness({ lane: laneRow(), git });
		try {
			await h.service.request("lane:origin", "thread-1", "Q?");
			await h.service.idle();
			const task = h.prompts[0] ?? "";
			expect(task).toContain("diff가 길어 여기서 잘랐다");
			expect(task.length).toBeLessThan(COUNCIL_CONTEXT_INLINE_MAX + 3_000);
			expect(h.files[0]?.length ?? 0).toBeGreaterThan(COUNCIL_CONTEXT_INLINE_MAX * 2);
		} finally {
			h.cleanup();
		}
	});

	test("the thread's lane is used when the origin has none", async () => {
		const { git } = laneGit();
		const h = laneHarness({ lane: undefined, threadLane: laneRow(), git });
		try {
			const reply = await h.service.request("o", "thread-1", "Q?");
			expect(reply).toContain("레인 `L-1`");
			await h.service.idle();
			expect(h.prompts[0]).toContain("레인 변경 스냅샷");
		} finally {
			h.cleanup();
		}
	});

	test("a thread without a lane runs the plain council and writes no file", async () => {
		const { git, calls } = laneGit();
		const h = laneHarness({ lane: undefined, git });
		try {
			const reply = await h.service.request("o", "t", "Q?");
			expect(reply).not.toContain("레인 `");
			await h.service.idle();
			expect(calls).toEqual([]);
			expect(h.files).toEqual([undefined, undefined, undefined, undefined, undefined]);
			expect(h.prompts[0]).not.toContain("레인 변경 스냅샷");
			expect(h.warns).toEqual([]);
		} finally {
			h.cleanup();
		}
	});

	test("a lane without a local worktree (remote or cleaned) warns and forges on", async () => {
		const { git } = laneGit();
		const h = laneHarness({ lane: laneRow({ worktree: undefined, repo: undefined }), git });
		try {
			const reply = await h.service.request("lane:origin", "thread-1", "Q?");
			expect(reply).toContain("협의를 시작했습니다");
			expect(reply).not.toContain("레인 `");
			await h.service.idle();
			expect(h.warns.map((w) => w.event)).toContain("council_lane_context_skipped");
			expect(h.prompts[0]).not.toContain("레인 변경 스냅샷");
		} finally {
			h.cleanup();
		}
	});

	test("a failing git call warns and the council runs without the snapshot", async () => {
		const { git } = laneGit({ fail: "rev-parse" }); // 작업트리 HEAD도, 브랜치 ref도 못 읽음
		const h = laneHarness({ lane: laneRow(), git });
		try {
			const reply = await h.service.request("lane:origin", "thread-1", "Q?");
			expect(reply).toContain("협의를 시작했습니다");
			expect(reply).not.toContain("레인 `");
			await h.service.idle();
			const warn = h.warns.find((w) => w.event === "council_lane_context_skipped");
			expect(String(warn?.reason)).toContain("rev-parse 실패");
			expect(h.files).toEqual([undefined, undefined, undefined, undefined, undefined]);
		} finally {
			h.cleanup();
		}
	});
});

describe("council noToolModels", () => {
	test("councilOf accepts models listed in council and rejects unknown or duplicate entries", () => {
		const ok = councilOf("c.json", {
			models: ["a/one", "b/two"],
			fallbacks: { "b/two": "c/three" },
			noToolModels: ["a/one", "c/three"],
		});
		expect(ok?.noToolModels).toEqual(["a/one", "c/three"]);
		expect(() => councilOf("c.json", { models: ["a/one", "b/two"], noToolModels: ["x/missing"] })).toThrow(ConfigError);
		expect(() => councilOf("c.json", { models: ["a/one", "b/two"], noToolModels: ["a/one", "a/one"] })).toThrow(
			ConfigError,
		);
	});

	test("ompPrintArgs emits --no-tools when tools is empty and --tools otherwise", () => {
		const baseArgs = { ompBin: "omp", systemPromptAppendix: "S", model: "m/1" };
		const noTools = ompPrintArgs({ ...baseArgs, tools: "" });
		expect(noTools).toContain("--no-tools");
		expect(noTools).not.toContain("--tools");
		const withTools = ompPrintArgs({ ...baseArgs, tools: "read,grep,glob" });
		expect(withTools).toContain("--tools");
		expect(withTools).not.toContain("--no-tools");
	});

	test("createCouncilService passes --no-tools only for models in noToolModels", async () => {
		const { git } = laneGit();
		const h = laneHarness({ lane: undefined, git, noToolModels: ["b/two"] });
		try {
			await h.service.request("o", "t", "Q?");
			await h.service.idle();
			const forA = h.cmds.filter((c) => c[c.indexOf("--model") + 1] === "a/one");
			const forB = h.cmds.filter((c) => c[c.indexOf("--model") + 1] === "b/two");
			expect(forA.length).toBeGreaterThan(0);
			expect(forB.length).toBeGreaterThan(0);
			for (const c of forA) {
				expect(c).toContain("--tools");
				expect(c).not.toContain("--no-tools");
			}
			for (const c of forB) {
				expect(c).toContain("--no-tools");
				expect(c).not.toContain("--tools");
			}
		} finally {
			h.cleanup();
		}
	});

	test("only no-tool models get --system-prompt, and every model keeps the safety floors appendix", async () => {
		const { git } = laneGit();
		const h = laneHarness({ lane: undefined, git, noToolModels: ["b/two"] });
		try {
			await h.service.request("o", "t", "Q?");
			await h.service.idle();
			const floors = asFilePrompt(headlessFloorsPrompt(join(h.home, "secrets")));
			const flag = (c: string[], name: string) => (c.includes(name) ? c[c.indexOf(name) + 1] : undefined);
			const forA = h.cmds.filter((c) => flag(c, "--model") === "a/one");
			const forB = h.cmds.filter((c) => flag(c, "--model") === "b/two");
			expect(forA.length).toBeGreaterThan(0);
			expect(forB.length).toBeGreaterThan(0);
			for (const c of forA) expect(c).not.toContain("--system-prompt");
			for (const c of forB) expect(flag(c, "--system-prompt")).toBeTruthy();
			for (const c of h.cmds) expect(flag(c, "--append-system-prompt")).toBe(floors);
		} finally {
			h.cleanup();
		}
	});

	test("a no-tool request (reviewer prompt, safety floors, user text cap) stays within a 32,768-byte model input", () => {
		const secretsDir = `/${"d".repeat(255)}/secrets`; // the floors name it: a long bot home is the worst case
		for (const language of PROMPT_LANGUAGES) {
			const fixed = NO_TOOL_SYSTEM_PROMPT + headlessFloorsPrompt(secretsDir, undefined, language);
			// 1,000 bytes spare for the framing omp adds around the two system prompt texts (about 1KB on omp 19.8.11).
			expect(Buffer.byteLength(fixed, "utf8") + NO_TOOL_PROMPT_MAX_BYTES + 1_000).toBeLessThanOrEqual(32_768);
		}
	});

	test("extractReferencedPaths strips Korean particles and ignores URLs", () => {
		const paths = extractReferencedPaths(
			"/tmp/pr-1879.diff를 읽고 https://github.com/a/b/pull/1 과 /tmp/spec.md의 쟁점을 봐",
		);
		expect(paths).toEqual(["/tmp/pr-1879.diff", "/tmp/spec.md"]);
	});

	test("readReferencedFiles blocks secrets dir and sensitive filenames while redacting tokens", () => {
		const dir = mkdtempSync(join(tmpdir(), "council-nt-"));
		try {
			const secrets = join(dir, "secrets");
			mkdirSync(secrets, { recursive: true });
			const okFile = join(dir, "review.diff");
			const secretFile = join(secrets, "api.txt");
			const envFile = join(dir, ".env.local");
			const keyFile = join(dir, "priv.key");
			writeFileSync(okFile, ["diff --git a/x b/x", "+const k = 'sk-1234567890abcdef1234567890abcdef';", ""].join("\n"));
			writeFileSync(secretFile, "TOP_SECRET_VALUE");
			writeFileSync(envFile, "ENV_SECRET=1");
			writeFileSync(keyFile, "PRIVATE_KEY");
			const files = readReferencedFiles(`${okFile} ${secretFile} ${envFile} ${keyFile}`, secrets);
			expect(files.map((f) => f.label)).toEqual([okFile]);
			expect(files[0]?.content).not.toContain("sk-1234567890abcdef1234567890abcdef");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("splitMaterialChunks splits multi-file git diff under byte cap and clips utf-8 safely", () => {
		const f1 = `diff --git a/a.ts b/a.ts
@@ -1,2 +1,2 @@
+${"가".repeat(250)}
`;
		const f2 = `diff --git a/b.ts b/b.ts
@@ -1,2 +1,2 @@
+${"나".repeat(250)}
`;
		const { chunks, truncated } = splitMaterialChunks(f1 + f2, 900, 4);
		expect(truncated).toBe(false);
		expect(chunks.length).toBe(2);
		for (const c of chunks) expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(900);
		expect(clipUtf8("가나다라", 7)).toBe("가나");
	});

	test("splitMaterialChunks splits diff and hunk headers only at LF boundaries", () => {
		const fakeDiffLine = `+100%\rdiff --git a/x b/x\n+a\u2028diff --git a/y b/y\n+${"b".repeat(200)}\n`;
		const f1 =
			`diff --git a/log.txt b/log.txt\n@@ -1 +1 @@\n+${"a".repeat(250)}\n` +
			fakeDiffLine +
			`+z\u2029@@ fake\n+${"c".repeat(150)}\n`;
		const f2 = "diff --git a/real.txt b/real.txt\r\n@@ -1 +1 @@\r\n+ok\r\n";
		const { chunks, truncated } = splitMaterialChunks(f1 + f2, 600, 4);
		expect(truncated).toBe(false);
		expect(chunks).toHaveLength(2);
		expect(chunks[0]).toContain("100%\rdiff --git a/x b/x");
		expect(chunks[0]).toContain("a\u2028diff --git a/y b/y");
		expect(chunks[0]).toContain("z\u2029@@ fake");
		expect(chunks[1]?.endsWith(f2)).toBe(true);
		expect(chunks[1]).not.toContain("@@ fake");
		for (const c of chunks) expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(600);
	});

	test("splitMaterialChunks stops cleanly at maxChunks and matches an uncapped prefix", () => {
		const multiDiff = Array.from(
			{ length: 100 },
			(_, i) => `diff --git a/f${i}.ts b/f${i}.ts\n@@ -1 +1 @@\n+${"x".repeat(450)}\n`,
		).join("");
		const uncapped = splitMaterialChunks(multiDiff, 600, Number.POSITIVE_INFINITY);
		expect(uncapped.truncated).toBe(false);
		expect(uncapped.chunks.length).toBeGreaterThan(10);

		const exact = splitMaterialChunks(multiDiff, 600, uncapped.chunks.length);
		expect(exact.truncated).toBe(false);
		expect(exact.chunks).toEqual(uncapped.chunks);

		const capped = splitMaterialChunks(multiDiff, 600, 4);
		expect(capped.truncated).toBe(true);
		expect(capped.chunks).toEqual(uncapped.chunks.slice(0, 4));
		for (const c of capped.chunks) expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(600);

		const zero = splitMaterialChunks(multiDiff, 600, 0);
		expect(zero).toEqual({ chunks: [], truncated: true });

		const plainBig = Array.from({ length: 200 }, (_, i) => `line-${i} ${"가".repeat(40)}\n`).join("");
		const plainCapped = splitMaterialChunks(plainBig, 600, 3);
		const plainUncapped = splitMaterialChunks(plainBig, 600, Number.POSITIVE_INFINITY);
		expect(plainCapped.truncated).toBe(true);
		expect(plainCapped.chunks).toEqual(plainUncapped.chunks.slice(0, 3));
		for (const c of plainCapped.chunks) expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(600);
	});

	test("runNoToolCall chunks large files and synthesizes a combined answer", async () => {
		const dir = mkdtempSync(join(tmpdir(), "council-chunk-"));
		try {
			const diffPath = join(dir, "big.diff");
			writeFileSync(
				diffPath,
				`diff --git a/one.ts b/one.ts
@@ -1 +1 @@
+${"a".repeat(700)}
diff --git a/two.ts b/two.ts
@@ -1 +1 @@
+${"b".repeat(700)}
`,
			);
			const seen: string[] = [];
			const res = await runNoToolCall({
				stage: "answer",
				task: `${diffPath}를 검토해`,
				timeoutMs: 30_000,
				secretsDir: join(dir, "secrets"),
				chunkBytes: 850,
				runOnce: async (prompt) => {
					seen.push(prompt);
					return { ok: true, output: `답-${seen.length}`, costUsd: 0.01, calls: 1 };
				},
			});
			expect(res.ok).toBe(true);
			expect(seen.length).toBe(3); // 2 chunks + 1 synthesis
			expect(seen[0]).toContain("[분할 검토 1/2]");
			expect(seen[1]).toContain("[분할 검토 2/2]");
			expect(seen[2]).toContain("2개 조각으로 나눠 검토한 결과");
			expect(res.output).toBe("답-3");
			expect(res.calls).toBe(3);
			expect(res.costUsd).toBeCloseTo(0.03, 5);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runNoToolCall clips oversized critique prompt under byte cap", async () => {
		let sent = "";
		const res = await runNoToolCall({
			stage: "critique",
			task: "x".repeat(NO_TOOL_PROMPT_MAX_BYTES + 5_000),
			timeoutMs: 10_000,
			secretsDir: "/nonexistent/secrets",
			runOnce: async (prompt) => {
				sent = prompt;
				return { ok: true, output: "ok" };
			},
		});
		expect(res.ok).toBe(true);
		expect(sent).toContain("입력 크기 상한으로 뒤쪽 생략");
		expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
	});

	test("readReferencedFiles blocks .git/config, .npmrc, .netrc, id_rsa and enforces file/byte caps", () => {
		const dir = mkdtempSync(join(tmpdir(), "council-nt-cap-"));
		try {
			mkdirSync(join(dir, ".git"), { recursive: true });
			const gitCfg = join(dir, ".git", "config");
			const npmrc = join(dir, ".npmrc");
			const netrc = join(dir, ".netrc");
			const idRsa = join(dir, "id_rsa");
			const a = join(dir, "a.txt");
			const b = join(dir, "b.txt");
			const c = join(dir, "c.txt");
			writeFileSync(gitCfg, "[remote]");
			writeFileSync(npmrc, "//reg:_authToken=abc");
			writeFileSync(netrc, "machine x password y");
			writeFileSync(idRsa, "PRIVATE");
			writeFileSync(a, "a".repeat(400));
			writeFileSync(b, "b".repeat(400));
			writeFileSync(c, "c".repeat(400));
			const blocked = readReferencedFiles(`${gitCfg} ${npmrc} ${netrc} ${idRsa} ${a}`, join(dir, "secrets"));
			expect(blocked.map((f) => f.label)).toEqual([a]);
			const cappedByCount = readReferencedFiles(`${a} ${b} ${c}`, join(dir, "secrets"), { maxFiles: 2 });
			expect(cappedByCount.map((f) => f.label)).toEqual([a, b]);
			const cappedByBytes = readReferencedFiles(`${a} ${b} ${c}`, join(dir, "secrets"), { maxTotalBytes: 600 });
			expect(cappedByBytes.map((f) => f.label)).toEqual([a]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runNoToolCall enforces 20KB prompt cap, redacts context files, notes partial chunk failure, and shares timeout", async () => {
		const seen: Array<{ prompt: string; ms: number }> = [];
		const res = await runNoToolCall({
			stage: "answer",
			task: `${"Q ".repeat(2_000)}\n\n## 참고 자료 (레인 변경 스냅샷, 읽기 전용)\nsummary`,
			timeoutMs: 30_000,
			secretsDir: "/nonexistent/secrets",
			context: {
				lane: "test-lane",
				diffIncluded: true,
				text: "summary",
				files: {
					"lane.diff": `diff --git a/a.ts b/a.ts
@@ -1 +1 @@
+const k = 'sk-1234567890abcdef1234567890abcdef';
+${"a".repeat(17_000)}
diff --git a/b.ts b/b.ts
@@ -1 +1 @@
+${"b".repeat(17_000)}
`,
				},
			},
			runOnce: async (prompt, ms) => {
				seen.push({ prompt, ms });
				if (seen.length === 2) return { ok: false, output: "", failure: "chunk-2-fail" };
				return { ok: true, output: `ok-${seen.length}` };
			},
		});
		expect(res.ok).toBe(true);
		expect(seen.length).toBeGreaterThanOrEqual(3);
		for (const call of seen) {
			expect(Buffer.byteLength(call.prompt, "utf8")).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
			expect(call.prompt).not.toContain("sk-1234567890abcdef1234567890abcdef");
		}
		expect(seen[0]?.prompt).toContain("입력 크기 상한으로 뒤쪽 생략");
		expect(seen[0]?.ms).toBeLessThan(30_000);
		expect(seen.at(-1)?.prompt).toContain("일부 조각 실패·누락");
	});

	test("createCouncilService inlines referenced diff only for noToolModels", async () => {
		const dir = mkdtempSync(join(tmpdir(), "council-inline-"));
		const { git } = laneGit();
		const h = laneHarness({ lane: undefined, git, noToolModels: ["b/two"] });
		try {
			const diffPath = join(dir, "sample.diff");
			writeFileSync(diffPath, ["diff --git a/foo.ts b/foo.ts", "+const UNIQUE_MARKER_123 = true;", ""].join("\n"));
			await h.service.request("o", "t", `${diffPath}를 읽고 검토해`);
			await h.service.idle();
			const promptForA = h.cmds.find((c) => c[c.indexOf("--model") + 1] === "a/one")?.at(-1) ?? "";
			const promptForB = h.cmds.find((c) => c[c.indexOf("--model") + 1] === "b/two")?.at(-1) ?? "";
			expect(promptForA).not.toContain("UNIQUE_MARKER_123");
			expect(promptForB).toContain("UNIQUE_MARKER_123");
			expect(promptForB).toContain("첨부 자료(도구 없는 모델용 인라인)");
		} finally {
			h.cleanup();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("council no-tool material reads: protected home dirs", () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const d of dirs) rmSync(d, { recursive: true, force: true });
	});

	function layout() {
		const root = trackedRealTempDir(dirs, "council-nt-aj-");
		const secretsDir = join(root, "bot", "secrets");
		const homeDir = join(root, "home");
		const kube = join(homeDir, ".kube", "config");
		const omp = join(homeDir, ".omp", "agent", "auth.json");
		const files: [string, string][] = [
			[kube, "KUBE-SECRET"],
			[omp, "OMP-AUTH"],
			[join(root, "safe.md"), "SAFE-CONTENT"],
			[join(root, "diff-leak.md"), "DIFF-PATH-CONTENT"],
		];
		mkdirSync(secretsDir, { recursive: true });
		for (const [path, content] of files) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content);
		}
		return { secretsDir, homeDir, kube, omp, safe: files[2]?.[0] as string, diffFile: files[3]?.[0] as string };
	}

	test("readReferencedFiles skips protected home dirs of the given homeDir", () => {
		const l = layout();
		const out = readReferencedFiles(`질문 ${l.safe} ${l.kube} ${l.omp}`, l.secretsDir, {}, l.homeDir);
		const joined = out.map((m) => m.content).join("\n");
		expect(joined).toContain("SAFE-CONTENT");
		expect(joined).not.toContain("KUBE-SECRET");
		expect(joined).not.toContain("OMP-AUTH");
		expect(out.map((m) => m.label)).not.toContain(l.kube);
		expect(out.map((m) => m.label)).not.toContain(l.omp);
	});

	test("readReferencedFiles expands ~/ paths against homeDir and still blocks protected dirs", () => {
		const l = layout();
		const spec = join(l.homeDir, "work", "spec.md");
		mkdirSync(dirname(spec), { recursive: true });
		writeFileSync(spec, "TILDE-SPEC");
		expect(extractReferencedPaths("~/work/spec.md를 읽고 ~/.kube/config 도")).toEqual([
			"~/work/spec.md",
			"~/.kube/config",
		]);
		const out = readReferencedFiles("~/work/spec.md를 읽고 ~/.kube/config 도", l.secretsDir, {}, l.homeDir);
		expect(out).toEqual([{ label: "~/work/spec.md", content: "TILDE-SPEC" }]);
	});

	test.each([true, false])(
		"runNoToolCall strips the lane snapshot section before reading files (context %p)",
		async (withContext) => {
			const l = layout();
			const task = `질문 ${l.safe} 를 봐\n\n## 참고 자료 (레인 변경 스냅샷, 읽기 전용)\n${l.diffFile} 내용`;
			const prompts: string[] = [];
			const result = await runNoToolCall({
				stage: "answer",
				task,
				timeoutMs: 5000,
				secretsDir: l.secretsDir,
				homeDir: l.homeDir,
				...(withContext ? { context: { text: l.diffFile, files: {}, lane: "L-1", diffIncluded: true } } : {}),
				runOnce: async (prompt): Promise<CouncilCallResult> => {
					prompts.push(prompt);
					return { ok: true, output: "ok" };
				},
			});
			expect(result.ok).toBe(true);
			const all = prompts.join("\n");
			expect(all).toContain("SAFE-CONTENT");
			expect(all).not.toContain("DIFF-PATH-CONTENT");
			expect(all).not.toContain(`### 파일: ${l.diffFile}`);
		},
	);
});
