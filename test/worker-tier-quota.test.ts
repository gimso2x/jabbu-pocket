import { describe, expect, test } from "bun:test";
import type { LaneModelTiers } from "../src/model-tiers";
import type { NewTaskSpec } from "../src/tasks/docs";
import { resolveWorkerTier } from "../src/tasks/worker-tier";
import { skipExhaustedSpecTier, skipExhaustedWorkerTier } from "../src/tasks/worker-tier-quota";

/** 모든 티어가 설정된 기본값. */
const MODELS: LaneModelTiers = { high: "p-high/h1", middle: "p-mid/m1", low: "p-low/l1" };

/** 주어진 모델들의 프로바이더가 보류 중이라는 `quotaRefusal`(모델 없음 = omp 기본 모델). */
function heldModels(...models: (string | undefined)[]): (model: string | undefined) => string | undefined {
	return (model) => (models.includes(model) ? `프로바이더 쿼터 보류(${model ?? "omp 기본"})` : undefined);
}

function specOf(overrides: Partial<NewTaskSpec> = {}): NewTaskSpec {
	return {
		title: "티어 우회",
		risk: "L2",
		goal: "기본 티어 공급자가 소진되면 대체 티어로 시작한다",
		scope: ["src/tasks/worker-tier-quota.ts"],
		exclusions: [],
		acceptance: ["단위 테스트 통과"],
		repo: "/tmp/repo",
		...overrides,
	};
}

describe("skipExhaustedWorkerTier", () => {
	test("기본 low 모델이 보류면 middle로 올려 시작하고 근거를 남긴다", () => {
		const worker = resolveWorkerTier("L1", {}, MODELS);
		expect(worker.tier).toBe("low");

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-low/l1"),
		});

		expect(skipped.tier).toBe("middle");
		expect(skipped.model).toBe("p-mid/m1");
		expect(skipped.tierReason).toContain("(low → middle, 공급자 소진 우회)");
		expect(skipped.note).toContain("middle 티어로 시작합니다");
		expect(skipped.note).toContain("프로바이더 쿼터 보류(p-low/l1)");
	});

	test("middle·high도 보류면 마지막 low로 내려가고, low까지 보류면 원래 티어를 그대로 둔다", () => {
		const worker = resolveWorkerTier("L2", {}, MODELS);
		expect(worker.tier).toBe("middle");

		const toLow = skipExhaustedWorkerTier(worker, {
			risk: "L2",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-mid/m1", "p-high/h1"),
		});
		expect(toLow.tier).toBe("low");
		expect(toLow.model).toBe("p-low/l1");

		const allHeld = skipExhaustedWorkerTier(worker, {
			risk: "L2",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-mid/m1", "p-high/h1", "p-low/l1"),
		});
		expect(allHeld).toBe(worker);
	});

	test("기본 모델(설정 티어 없음)이 보류면 설정된 대체 티어로 옮긴다", () => {
		const worker = resolveWorkerTier("L1", {}, undefined);
		expect(worker.model).toBeNull();

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: heldModels(undefined),
		});

		expect(skipped.tier).toBe("middle");
		expect(skipped.model).toBe("p-mid/m1");
	});

	test("L3 이상은 high 고정이라 low·middle로 내리지 않는다", () => {
		const worker = resolveWorkerTier("L3", {}, MODELS);
		expect(worker.tier).toBe("high");

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L3",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-high/h1"),
		});

		expect(skipped).toBe(worker);
	});

	test("호출자가 명시한 티어는 보류 중이어도 그대로 둔다", () => {
		const worker = resolveWorkerTier("L1", { tier: "middle", tierReason: "요청" }, MODELS);

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: true,
			models: MODELS,
			refusal: heldModels("p-mid/m1"),
		});

		expect(skipped).toBe(worker);
		expect(skipped.tier).toBe("middle");
	});

	test("보류된 모델이 없거나 대체 티어가 설정돼 있지 않으면 그대로 둔다", () => {
		const worker = resolveWorkerTier("L1", {}, MODELS);
		const free = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-high/h1"),
		});
		expect(free).toBe(worker);

		const onlyLow = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: { low: "p-low/l1" },
			refusal: heldModels("p-low/l1"),
		});
		expect(onlyLow).toBe(worker);

		const noCheck = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: undefined,
		});
		expect(noCheck).toBe(worker);
	});
});

describe("skipExhaustedSpecTier", () => {
	test("[TASK] 기본 middle 모델이 보류면 spec 티어를 high로 바꾸고 이유를 남긴다", () => {
		const spec = skipExhaustedSpecTier(specOf(), MODELS, heldModels("p-mid/m1"));

		expect(spec.tier).toBe("high");
		expect(spec.tierReason).toContain("(middle → high, 공급자 소진 우회)");
		expect(spec.risk).toBe("L2");
	});

	test("[TASK] 명시 티어·L3 이상·전체 소진이면 spec을 바꾸지 않는다", () => {
		const pinned = specOf({ tier: "middle" });
		expect(skipExhaustedSpecTier(pinned, MODELS, heldModels("p-mid/m1"))).toBe(pinned);

		const highRisk = specOf({ risk: "L3" });
		expect(skipExhaustedSpecTier(highRisk, MODELS, heldModels("p-high/h1"))).toBe(highRisk);

		const exhausted = specOf();
		expect(skipExhaustedSpecTier(exhausted, MODELS, heldModels("p-mid/m1", "p-high/h1", "p-low/l1"))).toBe(exhausted);
	});

	test("[TASK] 위험 바닥이 L3로 올리는 주제 키워드는 우회하지 않는다", () => {
		const migration = specOf({ risk: "L1", goal: "결제 스키마 변경 마이그레이션" });

		expect(skipExhaustedSpecTier(migration, MODELS, heldModels("p-low/l1"))).toBe(migration);
	});
});
