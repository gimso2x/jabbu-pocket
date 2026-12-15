// 결정적 회상 랭킹 평가 하네스: 익명 픽스처로 past/fresh 적중률·MRR·부정 차단·자동 후속 감점을 측정한다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildRecallBlock, RECALL_EMPTY, rankRecall } from "../src/core/recall";
import type { RecallCandidate } from "../src/store/db-rows";

export interface RecallEvalCandidate extends RecallCandidate {
	id: string;
}

export type RecallEvalCase =
	| {
			id: string;
			kind: "positive";
			description: string;
			channel: string;
			freshSession: boolean;
			query: string;
			expectedIds: string[];
			expectedTrigger: "past" | "fresh";
			candidates: RecallEvalCandidate[];
	  }
	| {
			id: string;
			kind: "negative";
			description: string;
			channel: string;
			freshSession: boolean;
			query: string;
			expectedOutcome: "empty" | "null";
			candidates: RecallEvalCandidate[];
	  }
	| {
			id: string;
			kind: "demote";
			description: string;
			channel: string;
			freshSession: boolean;
			query: string;
			ordinaryId: string;
			autoFollowUpIds: string[];
			candidates: RecallEvalCandidate[];
	  };

export interface RecallEvalThresholds {
	minRecallAt3: number;
	minMrr: number;
	minNegativePassRate: number;
	minDemotePassRate: number;
}

export const DEFAULT_RECALL_EVAL_THRESHOLDS: RecallEvalThresholds = {
	minRecallAt3: 0.9,
	minMrr: 0.8,
	minNegativePassRate: 1.0,
	minDemotePassRate: 1.0,
};

export interface RecallEvalFailure {
	caseId: string;
	kind: RecallEvalCase["kind"];
	reason: string;
}

export interface RecallEvalReport {
	totalCases: number;
	positiveCount: number;
	hitAt1: number;
	hitAt3: number;
	recallAt1: number;
	recallAt3: number;
	mrr: number;
	negativeCount: number;
	negativePassed: number;
	negativePassRate: number;
	demoteCount: number;
	demotePassed: number;
	demotePassRate: number;
	thresholds: RecallEvalThresholds;
	passed: boolean;
	failures: RecallEvalFailure[];
}

const DEFAULT_FIXTURES_PATH = join(import.meta.dir, "recall-eval-fixtures.json");

/** 익명화된 회상 평가 픽스처 JSON을 읽어 반환한다. */
export function loadRecallEvalCases(fixturesPath = DEFAULT_FIXTURES_PATH): RecallEvalCase[] {
	const raw = JSON.parse(readFileSync(fixturesPath, "utf8")) as unknown;
	if (!Array.isArray(raw)) throw new Error(`회상 평가 픽스처는 배열이어야 합니다: ${fixturesPath}`);
	return raw as RecallEvalCase[];
}

const rate = (passed: number, total: number): number => (total === 0 ? 1 : passed / total);

function evaluatePositiveCase(
	evalCase: Extract<RecallEvalCase, { kind: "positive" }>,
	idByCandidate: ReadonlyMap<RecallCandidate, string>,
	failures: RecallEvalFailure[],
): { hitAt1: number; hitAt3: number; reciprocalRank: number } {
	const result = buildRecallBlock({
		text: evalCase.query,
		candidates: () => evalCase.candidates,
		freshSession: evalCase.freshSession,
		channel: evalCase.channel,
		timezone: "Asia/Seoul",
	});
	const actualIds = result.items.map((item) => idByCandidate.get(item) ?? "unknown");
	if (result.trigger !== evalCase.expectedTrigger) {
		failures.push({
			caseId: evalCase.id,
			kind: "positive",
			reason: `trigger expected=${evalCase.expectedTrigger} actual=${String(result.trigger)}`,
		});
		return { hitAt1: 0, hitAt3: 0, reciprocalRank: 0 };
	}
	const expected = new Set(evalCase.expectedIds);
	const rankIdx = actualIds.findIndex((id) => expected.has(id));
	if (rankIdx < 0) {
		failures.push({
			caseId: evalCase.id,
			kind: "positive",
			reason: `expected any of [${evalCase.expectedIds.join(", ")}] in top-3, got [${actualIds.join(", ")}]`,
		});
		return { hitAt1: 0, hitAt3: 0, reciprocalRank: 0 };
	}
	const rank = rankIdx + 1;
	return { hitAt1: rank === 1 ? 1 : 0, hitAt3: rank <= 3 ? 1 : 0, reciprocalRank: 1 / rank };
}

function evaluateNegativeCase(
	evalCase: Extract<RecallEvalCase, { kind: "negative" }>,
	idByCandidate: ReadonlyMap<RecallCandidate, string>,
	failures: RecallEvalFailure[],
): boolean {
	const result = buildRecallBlock({
		text: evalCase.query,
		candidates: () => evalCase.candidates,
		freshSession: evalCase.freshSession,
		channel: evalCase.channel,
		timezone: "Asia/Seoul",
	});
	const ok =
		evalCase.expectedOutcome === "empty"
			? result.block === RECALL_EMPTY && result.hits === 0 && result.trigger === "past"
			: result.block === null && result.hits === 0 && result.trigger === null;
	if (!ok) {
		const actualIds = result.items.map((item) => idByCandidate.get(item) ?? "unknown");
		failures.push({
			caseId: evalCase.id,
			kind: "negative",
			reason: `expected=${evalCase.expectedOutcome}, got trigger=${String(result.trigger)} hits=${result.hits} items=[${actualIds.join(", ")}]`,
		});
	}
	return ok;
}

function evaluateDemoteCase(
	evalCase: Extract<RecallEvalCase, { kind: "demote" }>,
	idByCandidate: ReadonlyMap<RecallCandidate, string>,
	failures: RecallEvalFailure[],
): boolean {
	const own = evalCase.candidates.filter((c) => c.threadRef.startsWith(`${evalCase.channel}:`));
	const ranked = rankRecall(evalCase.query, own);
	const orderedIds = ranked.map((r) => idByCandidate.get(r.candidate) ?? "unknown");
	const ordinaryIdx = orderedIds.indexOf(evalCase.ordinaryId);
	if (ordinaryIdx < 0 || (ranked[ordinaryIdx]?.score ?? 0) <= 0) {
		failures.push({
			caseId: evalCase.id,
			kind: "demote",
			reason: `ordinary candidate ${evalCase.ordinaryId} did not score positively`,
		});
		return false;
	}
	for (const autoId of evalCase.autoFollowUpIds) {
		const autoIdx = orderedIds.indexOf(autoId);
		if (autoIdx >= 0 && autoIdx < ordinaryIdx) {
			failures.push({
				caseId: evalCase.id,
				kind: "demote",
				reason: `auto follow-up ${autoId} (rank ${autoIdx + 1}) outranked ${evalCase.ordinaryId} (rank ${ordinaryIdx + 1})`,
			});
			return false;
		}
	}
	const blockResult = buildRecallBlock({
		text: evalCase.query,
		candidates: () => evalCase.candidates,
		freshSession: evalCase.freshSession,
		channel: evalCase.channel,
		timezone: "Asia/Seoul",
	});
	const firstId = blockResult.items[0] === undefined ? undefined : idByCandidate.get(blockResult.items[0]);
	if (firstId !== evalCase.ordinaryId) {
		failures.push({
			caseId: evalCase.id,
			kind: "demote",
			reason: `buildRecallBlock top item was ${String(firstId)}, expected ${evalCase.ordinaryId}`,
		});
		return false;
	}
	return true;
}

/** 주어진 평가 케이스 묶음에 대해 결정적 회상 지표를 산출한다(외부 LLM·네트워크 호출 없음). */
export function evaluateRecallCases(
	cases: readonly RecallEvalCase[],
	overrides: Partial<RecallEvalThresholds> = {},
): RecallEvalReport {
	const thresholds: RecallEvalThresholds = { ...DEFAULT_RECALL_EVAL_THRESHOLDS, ...overrides };
	const failures: RecallEvalFailure[] = [];
	let positiveCount = 0;
	let hitAt1 = 0;
	let hitAt3 = 0;
	let mrrSum = 0;
	let negativeCount = 0;
	let negativePassed = 0;
	let demoteCount = 0;
	let demotePassed = 0;

	for (const evalCase of cases) {
		const idByCandidate = new Map<RecallCandidate, string>();
		for (const candidate of evalCase.candidates) idByCandidate.set(candidate, candidate.id);

		switch (evalCase.kind) {
			case "positive": {
				positiveCount += 1;
				const res = evaluatePositiveCase(evalCase, idByCandidate, failures);
				hitAt1 += res.hitAt1;
				hitAt3 += res.hitAt3;
				mrrSum += res.reciprocalRank;
				break;
			}
			case "negative": {
				negativeCount += 1;
				if (evaluateNegativeCase(evalCase, idByCandidate, failures)) negativePassed += 1;
				break;
			}
			case "demote": {
				demoteCount += 1;
				if (evaluateDemoteCase(evalCase, idByCandidate, failures)) demotePassed += 1;
				break;
			}
		}
	}

	const recallAt1 = rate(hitAt1, positiveCount);
	const recallAt3 = rate(hitAt3, positiveCount);
	const mrr = rate(mrrSum, positiveCount);
	const negativePassRate = rate(negativePassed, negativeCount);
	const demotePassRate = rate(demotePassed, demoteCount);
	const passed =
		failures.length === 0 &&
		recallAt3 >= thresholds.minRecallAt3 &&
		mrr >= thresholds.minMrr &&
		negativePassRate >= thresholds.minNegativePassRate &&
		demotePassRate >= thresholds.minDemotePassRate;

	return {
		totalCases: cases.length,
		positiveCount,
		hitAt1,
		hitAt3,
		recallAt1,
		recallAt3,
		mrr,
		negativeCount,
		negativePassed,
		negativePassRate,
		demoteCount,
		demotePassed,
		demotePassRate,
		thresholds,
		passed,
		failures,
	};
}

function numArg(value: string | boolean | undefined, fallback: number): number {
	if (typeof value !== "string") return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) throw new Error(`유효하지 않은 임계치 숫자: ${value}`);
	return parsed;
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			fixtures: { type: "string" },
			json: { type: "boolean", default: false },
			"min-recall3": { type: "string" },
			"min-mrr": { type: "string" },
			"min-neg": { type: "string" },
			"min-demote": { type: "string" },
		},
		strict: true,
	});
	const cases = loadRecallEvalCases(values.fixtures);
	const report = evaluateRecallCases(cases, {
		minRecallAt3: numArg(values["min-recall3"], DEFAULT_RECALL_EVAL_THRESHOLDS.minRecallAt3),
		minMrr: numArg(values["min-mrr"], DEFAULT_RECALL_EVAL_THRESHOLDS.minMrr),
		minNegativePassRate: numArg(values["min-neg"], DEFAULT_RECALL_EVAL_THRESHOLDS.minNegativePassRate),
		minDemotePassRate: numArg(values["min-demote"], DEFAULT_RECALL_EVAL_THRESHOLDS.minDemotePassRate),
	});
	if (values.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
		process.stdout.write(
			`recall-eval ${report.passed ? "PASS" : "FAIL"} (${report.totalCases} cases): ` +
				`R@1=${pct(report.recallAt1)} R@3=${pct(report.recallAt3)} MRR=${report.mrr.toFixed(3)} ` +
				`neg=${report.negativePassed}/${report.negativeCount} demote=${report.demotePassed}/${report.demoteCount}\n`,
		);
		for (const f of report.failures) {
			process.stdout.write(`  - [${f.kind}] ${f.caseId}: ${f.reason}\n`);
		}
	}
	process.exitCode = report.passed ? 0 : 1;
}
