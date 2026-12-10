// 소진 공급자 티어 우회: 시작하려는 티어 모델의 프로바이더가 쿼터 보류 중이면 다른 티어의 여유 모델로 그 티어를 옮긴다.
// L3 이상은 high 고정이고 호출자가 고른 티어는 기본값이 아니므로 옮기지 않는다 — 그때는 시작이 예전처럼 거부된다.
import { TASK_RISKS, type TaskRisk } from "../lane-meta-deps";
import type { LaneModelTier, LaneModelTiers } from "../model-tiers";
import type { QuotaRefusalCheck } from "../ops/quota-gate";
import type { NewTaskSpec } from "./docs";
import { applyRiskFloor } from "./risk-floor";
import { resolveWorkerTier, type WorkerTier } from "./worker-tier";

/**
 * The tiers a held tier moves to, in order: up first (the work keeps its margin), then the other side. `high` has no
 * entry — it is reached only as the caller's choice or the L3+ pin, and neither moves.
 */
const FALLBACK_TIERS: Partial<Record<LaneModelTier, readonly LaneModelTier[]>> = {
	low: ["middle", "high"],
	middle: ["high", "low"],
};

/** What the start path knows about the tier it is about to run on. */
export interface QuotaSkipAsk {
	/** The risk the start resolved (risk floor applied): L3 and above keep `high`. */
	risk: TaskRisk;
	/** The caller named the tier (`requestedTier`, `taskSpec.tier`): an explicit choice stays as it is. */
	explicit: boolean;
	/** The live `lanes.models`: the fallback tiers' models. */
	models: LaneModelTiers | undefined;
	refusal: QuotaRefusalCheck | undefined;
}

/**
 * `worker` on the first fallback tier whose configured model is not held, with the switch in `tierReason` and `note`.
 * It comes back as it is when the tier was the caller's own choice, the risk is L3+, the model is not held, or no
 * fallback tier is free — the start then refuses exactly as before.
 */
export function skipExhaustedWorkerTier(worker: WorkerTier, ask: QuotaSkipAsk): WorkerTier {
	if (ask.explicit || ask.refusal === undefined) return worker;
	if (TASK_RISKS.indexOf(ask.risk) >= TASK_RISKS.indexOf("L3")) return worker;
	const hold = ask.refusal(worker.model ?? undefined);
	if (hold === undefined) return worker;
	for (const tier of FALLBACK_TIERS[worker.tier] ?? []) {
		const model = ask.models?.[tier];
		if (model === undefined || model === worker.model || ask.refusal(model) !== undefined) continue;
		return {
			tier,
			model,
			tierReason: `${worker.tierReason} (${worker.tier} → ${tier}, 공급자 소진 우회)`,
			note: `${worker.tier} 티어 모델의 공급자가 소진되어 ${tier} 티어로 시작합니다 — ${hold}`,
		};
	}
	return worker;
}

/** The risk the [TASK] start resolves from `spec`: the same `applyRiskFloor` the start applies to its topics. */
function startRisk(spec: NewTaskSpec): TaskRisk {
	const topics = [spec.title, spec.goal, ...spec.scope, spec.background, spec.assumptions].filter(
		(topic): topic is string => topic !== undefined,
	);
	return applyRiskFloor(spec.risk, topics).risk;
}

/**
 * A new [TASK] spec whose tier moved off an exhausted provider: the start resolves its worker from the spec, so the
 * fallback tier goes in as the spec's own tier with the switch in `tierReason` (`startNote` of the start reply).
 * The spec comes back as it is when nothing moved.
 */
export function skipExhaustedSpecTier(
	spec: NewTaskSpec,
	models: LaneModelTiers | undefined,
	refusal: QuotaRefusalCheck | undefined,
): NewTaskSpec {
	const risk = startRisk(spec);
	const before = resolveWorkerTier(risk, spec, models);
	const moved = skipExhaustedWorkerTier(before, { risk, explicit: spec.tier !== undefined, models, refusal });
	if (moved.tier === before.tier) return spec;
	return { ...spec, tier: moved.tier, tierReason: moved.tierReason };
}
