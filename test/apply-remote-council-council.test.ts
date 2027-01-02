import { describe, expect, test } from "bun:test";
import type { CouncilConfig } from "../src/config";
import { type CouncilStage, runCouncil } from "../src/dispatch/council";

const MODELS = ["p/a", "p/b", "p/c"];
const HEAD = "🧑‍⚖️ 협의 결과 · 종합";

/** `fail` lists `model stage` calls that fail. */
async function council(input: { config?: Partial<CouncilConfig>; fail?: string[] }) {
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

	test("the wanted model did not answer: its stand-in is not one that failed its critique", async () => {
		const run = await council({ fail: ["p/a answer", "p/b critique"] });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/c"]);
		expect(run.head).toBe(`${HEAD} p/c (p/a가 답하지 못해 바꿈)`);
	});
});

describe("what stays as it was", () => {
	test("every critique failed: the wanted model still synthesizes, with no note", async () => {
		const run = await council({ config: { synthModel: "p/b" }, fail: MODELS.map((m) => `${m} critique`) });
		expect(run.outcome.ok).toBe(true);
		expect(run.synthModels).toEqual(["p/b"]);
		expect(run.head).toBe(`${HEAD} p/b`);
	});

	test.each(["p/c", "x/judge"])("%s, with nothing failed, is used as configured with no note", async (synthModel) => {
		const run = await council({ config: { synthModel }, fail: ["p/b critique"] });
		expect(run.synthModels).toEqual([synthModel]);
		expect(run.head).toBe(`${HEAD} ${synthModel}`);
	});
});
