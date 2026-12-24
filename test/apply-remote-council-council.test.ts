import { describe, expect, test } from "bun:test";
import type { CouncilConfig } from "../src/config-council";
import { type CouncilStage, runCouncil } from "../src/dispatch/council";

const MODELS = ["p/a", "p/b", "p/c"];
const HEAD = "🧑‍⚖️ 협의 결과 · 종합";

/** `held` models are under a quota hold once the answers are in; `fail` lists `model stage` calls that fail. */
async function council(input: { config?: Partial<CouncilConfig>; held?: string[]; fail?: string[] }) {
	const calls: Array<{ model: string; stage: CouncilStage }> = [];
	const outcome = await runCouncil({
		config: { models: MODELS, ...input.config },
		question: "Q?",
		call: async ({ model, stage }) => {
			calls.push({ model, stage });
			return input.fail?.includes(`${model} ${stage}`)
				? { ok: false, output: "", failure: "429 usage limit" }
				: { ok: true, output: `${stage} from ${model}` };
		},
		quotaRefusal: (model) => (input.held?.includes(model) ? `${model} 쿼터 보류` : undefined),
	});
	const synthModels = calls.filter((c) => c.stage === "synth").map((c) => c.model);
	return { outcome, synthModels, head: outcome.text.split("\n")[0] ?? "" };
}

describe("the synthesis goes to a model that can still be called", () => {
	test("the wanted model answered but failed its critique: the next one that did both, with the reason", async () => {
		const run = await council({ fail: ["p/a critique"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/b"]);
		expect(run.head).toBe(`${HEAD} p/b (p/a가 비판에 실패해 바꿈)`);
		expect(run.outcome.report).toContain("종합 p/b (p/a가 비판에 실패해 바꿈)");
	});

	test("the wanted model is under a quota hold: skipped, with the reason", async () => {
		const run = await council({ config: { synthModel: "p/b" }, held: ["p/b"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/a"]);
		expect(run.head).toBe(`${HEAD} p/a (p/b가 쿼터 보류 중이라 바꿈)`);
	});

	test("the wanted model did not answer: its stand-in is not one that failed its critique", async () => {
		const run = await council({ fail: ["p/a answer", "p/b critique"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/c"]);
		expect(run.head).toBe(`${HEAD} p/c (p/a가 답하지 못해 바꿈)`);
	});

	test("nobody both critiqued and is free: an answered model without a hold", async () => {
		const run = await council({ held: ["p/a", "p/b"], fail: ["p/c critique"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/c"]);
		expect(run.head).toBe(`${HEAD} p/c (p/a가 쿼터 보류 중이라 바꿈)`);
	});

	test("without critiques a hold alone decides", async () => {
		const run = await council({ config: { critiqueRounds: 0 }, held: ["p/a"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/b"]);
	});

	test("a separate synthModel under a hold is replaced by an answered model", async () => {
		const run = await council({ config: { synthModel: "x/judge" }, held: ["x/judge"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/a"]);
		expect(run.head).toBe(`${HEAD} p/a (x/judge가 쿼터 보류 중이라 바꿈)`);
	});
});

describe("what stays as it was", () => {
	test("every answered model under a hold: the council fails with that reason and calls nobody", async () => {
		const run = await council({ held: MODELS });
		expect(run.outcome.ok).toBe(false);
		expect(run.outcome.text).toContain("협의 실패: 종합(p/a)이 p/a 쿼터 보류");
		expect(run.synthModels).toEqual([]);
	});

	test("every critique failed, no hold: the wanted model still synthesizes, with no note", async () => {
		const run = await council({ config: { synthModel: "p/b" }, fail: MODELS.map((m) => `${m} critique`) });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/b"]);
		expect(run.head).toBe(`${HEAD} p/b`);
	});

	test.each(["p/c", "x/judge"])(
		"%s, free and with nothing failed, is used as configured with no note",
		async (synthModel) => {
			const run = await council({ config: { synthModel }, held: ["p/a"], fail: ["p/b critique"] });
			expect(run.synthModels).toEqual([synthModel]);
			expect(run.head).toBe(`${HEAD} ${synthModel}`);
		},
	);
});
