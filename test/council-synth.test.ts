// 협의 종합 모델 고르기와, 도구 없는 모델의 바이트 상한 안에 모든 참가자의 답·비판이 실리는지.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CouncilConfig } from "../src/config-council";
import { type CouncilCall, type CouncilContext, type CouncilStage, runCouncil } from "../src/dispatch/council";
import { NO_TOOL_PROMPT_MAX_BYTES, shareBudget } from "../src/dispatch/council-budget";
import { runNoToolCall } from "../src/dispatch/council-notool";

const MODELS = ["p/a", "p/b", "p/c"];
const HEAD = "🧑‍⚖️ 협의 결과 · 종합";
const WARNING = "⚠ 입력 상한 때문에 줄여서 넣음";

interface Sent {
	model: string;
	stage: CouncilStage;
	prompt: string;
}

/**
 * Runs a council with a recording model call. A model listed in `noToolModels` goes through `runNoToolCall`, as the
 * daemon sends it, so the recorded prompt is what the model would really receive.
 */
async function council(
	input: {
		config?: Partial<CouncilConfig>;
		question?: string;
		context?: CouncilContext;
		fail?: Record<string, string>;
		output?: (model: string, stage: CouncilStage) => string;
	} = {},
) {
	const config: CouncilConfig = { models: MODELS, ...input.config };
	const sent: Sent[] = [];
	const output = input.output ?? ((model, stage) => `${stage} from ${model}`);
	const call: CouncilCall = async ({ model, stage, task, timeoutMs, context }) => {
		const runOnce = async (prompt: string) => {
			sent.push({ model, stage, prompt });
			const failure = input.fail?.[model];
			return failure === undefined ? { ok: true, output: output(model, stage) } : { ok: false, output: "", failure };
		};
		if (config.noToolModels?.includes(model) !== true) return runOnce(task);
		return runNoToolCall({
			stage,
			task,
			timeoutMs,
			secretsDir: "/nonexistent/secrets",
			...(context === undefined ? {} : { context }),
			runOnce,
		});
	};
	const outcome = await runCouncil({
		config,
		question: input.question ?? "Q?",
		call,
		...(input.context === undefined ? {} : { context: input.context }),
	});
	const promptOf = (stage: CouncilStage, model?: string): string =>
		sent.find((s) => s.stage === stage && (model === undefined || s.model === model))?.prompt ?? "";
	const synthModels = sent.filter((s) => s.stage === "synth").map((s) => s.model);
	return { outcome, sent, promptOf, synthModels, head: outcome.text.split("\n")[0] ?? "" };
}

/** 모델·단계마다 머리 표지가 있는 `chars`자 한국어 글. */
const korean =
	(chars: number) =>
	(model: string, stage: CouncilStage): string =>
		`${stage}-start-${model} ${"가".repeat(chars)}`;

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

describe("synth model choice", () => {
	test("a synthModel that did not answer hands the synthesis to the first survivor and says so", async () => {
		const run = await council({ config: { synthModel: "p/a" }, fail: { "p/a": "429 usage limit" } });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/b"]);
		expect(run.head).toBe(`${HEAD} p/b (p/a가 답하지 못해 바꿈)`);
		expect(run.outcome.report).toContain("종합 p/b (p/a가 답하지 못해 바꿈)");
	});

	test("a failed synthModel whose substitute also failed is named in the changed head line", async () => {
		const run = await council({
			config: { synthModel: "p/a", fallbacks: { "p/a": "p/spare" } },
			fail: { "p/a": "down", "p/spare": "down" },
		});
		expect(run.synthModels).toEqual(["p/b"]);
		expect(run.head).toBe(`${HEAD} p/b (p/a가 답하지 못해 바꿈)`);
	});

	test.each([
		["a synthModel outside the participants", "x/judge"],
		["a synthModel that answered", "p/c"],
	])("%s is used as configured, with no note", async (_name, synthModel) => {
		const run = await council({ config: { synthModel } });
		expect(run.synthModels).toEqual([synthModel]);
		expect(run.head).toBe(`${HEAD} ${synthModel}`);
		expect(run.outcome.report).not.toContain("바꿈");
	});

	const unanswered: Array<[string, Record<string, string>, number]> = [
		["no model", { "p/a": "x", "p/b": "x", "p/c": "x" }, 0],
		["only one model", { "p/a": "x", "p/b": "x" }, 1],
	];
	test.each(unanswered)("when %s answered the council fails without a synthesis", async (_name, fail, count) => {
		const run = await council({ config: { synthModel: "p/a" }, fail });
		expect(run.outcome.ok).toBe(false);
		expect(run.outcome.text).toContain(`답한 모델이 ${count}개뿐`);
		expect(run.synthModels).toEqual([]);
	});
});

describe("prompt byte cap for models without tools", () => {
	test("every answer and critique reaches a capped synthesis and the cut is reported", async () => {
		const run = await council({ config: { noToolModels: ["p/a"] }, output: korean(3_000) });
		const prompt = run.promptOf("synth");
		expect(run.outcome.ok).toBe(true);
		expect(bytes(prompt)).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
		for (const model of MODELS) {
			expect(prompt).toContain(`answer-start-${model}`);
			expect(prompt).toContain(`critique-start-${model}`);
		}
		const warning = `${WARNING} — 종합(p/a): 답 A·B·C, 비판 A·B·C`;
		expect(run.outcome.text.endsWith(`\n\n${warning}`)).toBe(true);
		expect(run.outcome.report).toContain(warning);
	});

	test("a failed capped synthesis still reports the cut", async () => {
		let calls = 0;
		const outcome = await runCouncil({
			config: { models: MODELS, noToolModels: ["x/judge"], synthModel: "x/judge" },
			question: "Q?",
			call: async ({ model, stage }) => {
				calls += 1;
				return stage === "synth"
					? { ok: false, output: "", failure: "boom" }
					: { ok: true, output: korean(3_000)(model, stage) };
			},
		});
		expect(calls).toBe(7);
		expect(outcome.ok).toBe(false);
		expect(outcome.text).toContain(`${WARNING} — 종합(x/judge)`);
	});

	test("when everything fits, the prompt is the one a tool model gets and there is no warning", async () => {
		const capped = await council({ config: { noToolModels: ["p/a"] } });
		const plain = await council();
		expect(capped.promptOf("synth")).toBe(plain.promptOf("synth"));
		expect(capped.promptOf("critique", "p/a")).toBe(plain.promptOf("critique", "p/a"));
		expect(capped.outcome.text).toBe(plain.outcome.text);
		expect(capped.outcome.report).toBe(plain.outcome.report);
	});

	test("a tool model gets long answers whole, without a byte cap", async () => {
		const run = await council({ output: korean(3_000) });
		const prompt = run.promptOf("synth");
		for (const [i, model] of MODELS.entries()) {
			expect(prompt).toContain(`### ${"ABC"[i]}\n${korean(3_000)(model, "answer")}`);
			expect(prompt).toContain(`### ${"ABC"[i]}\n${korean(3_000)(model, "critique")}`);
		}
		expect(run.outcome.text).not.toContain(WARNING);
		expect(run.outcome.report).not.toContain(WARNING);
	});

	test("answers shortened by the per-answer character clip are reported for any model", async () => {
		const run = await council({ config: { critiqueRounds: 0 }, output: korean(7_000) });
		const clipped = korean(7_000)("p/a", "answer").slice(0, 6_000);
		expect(run.promptOf("synth")).toContain(`### A\n${clipped}\n\n### B\n`);
		expect(run.outcome.text).toContain(`${WARNING} — 종합(p/a): 답 A·B·C`);
	});

	test("a capped critic sees every other answer and the warning names it", async () => {
		const run = await council({ config: { noToolModels: ["p/b"] }, output: korean(4_000) });
		const prompt = run.promptOf("critique", "p/b");
		expect(bytes(prompt)).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
		expect(prompt).toContain("### A\nanswer-start-p/a");
		expect(prompt).toContain("### C\nanswer-start-p/c");
		expect(run.outcome.text).toContain(`${WARNING} — 비판(p/b): 답 A·C`);
		expect(run.outcome.text).not.toContain("비판(p/a)");
	});

	const context = (text: string): CouncilContext => ({ lane: "w1", text, files: {}, diffIncluded: false });

	test("lane material is cut before the answers are", async () => {
		const run = await council({
			config: { noToolModels: ["p/a"], critiqueRounds: 0 },
			context: context(`lane-start ${"z".repeat(30_000)}`),
			output: korean(1_000),
		});
		const prompt = run.promptOf("synth");
		expect(bytes(prompt)).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
		for (const model of MODELS) expect(prompt).toContain(korean(1_000)(model, "answer"));
		expect(prompt).toContain("lane-start");
		expect(run.outcome.text).toContain(`${WARNING} — 종합(p/a): 레인 자료`);
	});

	test("lane material is dropped when the answers need the whole cap", async () => {
		const run = await council({
			config: { noToolModels: ["p/a"], critiqueRounds: 0 },
			context: context(`lane-start ${"z".repeat(30_000)}`),
			output: korean(3_000),
		});
		const prompt = run.promptOf("synth");
		expect(bytes(prompt)).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
		expect(prompt).not.toContain("lane-start");
		for (const model of MODELS) expect(prompt).toContain(`answer-start-${model}`);
		expect(run.outcome.text).toContain(`${WARNING} — 종합(p/a): 답 A·B·C, 레인 자료`);
	});

	test("a huge question leaves short answers whole", async () => {
		const run = await council({
			config: { noToolModels: ["p/a"] },
			question: `question-start ${"가".repeat(20_000)}`,
		});
		const prompt = run.promptOf("synth");
		expect(bytes(prompt)).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
		expect(prompt).toContain("question-start");
		for (const model of MODELS) expect(prompt).toContain(`answer from ${model}`);
		expect(run.outcome.text).toContain(`${WARNING} — 종합(p/a): 질문`);
	});

	test.each([0, 1, 2, 3])("a cut inside emoji and Korean text leaves no broken character (shift %d)", async (shift) => {
		const run = await council({
			config: { noToolModels: ["p/a"] },
			output: () => `${"x".repeat(shift)}${"😀가".repeat(2_000)}`,
		});
		const prompt = run.promptOf("synth");
		expect(run.outcome.text).toContain(WARNING);
		expect(prompt.isWellFormed()).toBe(true);
		expect(prompt).not.toContain("\ufffd");
	});
});

describe("shareBudget", () => {
	test.each([
		[[], 100, []],
		[[10, 20, 30], 100, [10, 20, 30]],
		[[10, 500, 900], 110, [10, 50, 50]],
		[[900, 10, 500], 110, [50, 10, 50]],
		[[40, 500, 30, 500], 170, [40, 50, 30, 50]],
		[[100, 100, 100], 10, [3, 3, 3]],
		[[5, 5], 0, [0, 0]],
		[[5, 5], -3, [0, 0]],
	])("%j within %d -> %j", (sizes, total, expected) => {
		const shares = shareBudget(sizes, total);
		expect(shares).toEqual(expected);
		expect(shares.reduce((sum, share) => sum + share, 0)).toBeLessThanOrEqual(Math.max(0, total));
	});
});

describe("chunked no-tool answer", () => {
	test("every chunk review reaches the final synthesis and the output says they were shortened", async () => {
		const dir = mkdtempSync(join(tmpdir(), "council-join-"));
		try {
			const diff = join(dir, "big.diff");
			const file = (name: string) => `diff --git a/${name} b/${name}\n@@ -1 +1 @@\n+${name.repeat(700)}\n`;
			writeFileSync(diff, ["a", "b", "c"].map(file).join(""));
			const prompts: string[] = [];
			const result = await runNoToolCall({
				stage: "answer",
				task: `${diff}를 검토해`,
				timeoutMs: 30_000,
				secretsDir: join(dir, "secrets"),
				chunkBytes: 850,
				runOnce: async (prompt) => {
					prompts.push(prompt);
					return { ok: true, output: `review-start-${prompts.length} ${"가".repeat(8_000)}` };
				},
			});
			expect(prompts).toHaveLength(4);
			const synth = prompts[3] ?? "";
			expect(bytes(synth)).toBeLessThanOrEqual(NO_TOOL_PROMPT_MAX_BYTES);
			for (const i of [1, 2, 3]) expect(synth).toContain(`### 조각 ${i}/3\nreview-start-${i}`);
			expect(result.output.startsWith("review-start-4")).toBe(true);
			expect(result.output.endsWith("(입력 상한 때문에 조각 검토 결과를 줄여서 종합함)")).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
