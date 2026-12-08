import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../omp/type-guards";
import type { BriefItem } from "./types";

/** 평가 보고서 한 시나리오(Contract 형식). */
interface Scenario {
	id: string;
	runs: number;
	passed: number;
	passRate: number;
	threshold: number;
	ok: boolean;
}

const isScenario = (value: unknown): value is Scenario =>
	isRecord(value) &&
	typeof value.id === "string" &&
	typeof value.runs === "number" &&
	typeof value.passed === "number" &&
	typeof value.passRate === "number" &&
	typeof value.threshold === "number" &&
	typeof value.ok === "boolean";

const pct = (rate: number): string => `${Math.round(rate * 100)}%`;

/** `<home>/evals/reports/`의 파일 이름 형식 (`writeEvalReport`가 쓰는 UTC 스탬프). */
const REPORT_NAME = /^\d{8}T\d{6}Z\.json$/;

/**
 * `<홈>/evals/reports/`의 최신 보고서(스탬프 이름 사전순 최대)가 `[since, until]` 안에 끝났으면 시나리오별 항목을 낸다.
 * 스탬프 형식이 아닌 파일은 건너뛰고, 최신 보고서가 읽히지 않거나 형식이 다르면 그 앞의 보고서를
 * 차례로 시도한다. 디렉터리가 없거나 쓸 만한 보고서가 없으면 조용히 건너뛴다.
 */
export function readEvalSection(homeDir: string, since: number, until: number): BriefItem[] {
	const dir = join(homeDir, "evals", "reports");
	let names: string[];
	try {
		names = readdirSync(dir)
			.filter((name) => REPORT_NAME.test(name))
			.sort();
	} catch {
		return [];
	}
	for (const name of names.toReversed()) {
		let report: unknown;
		try {
			report = JSON.parse(readFileSync(join(dir, name), "utf8"));
		} catch {
			continue;
		}
		if (!isRecord(report) || report.version !== 1 || typeof report.finishedAt !== "string") continue;
		const finishedAt = Date.parse(report.finishedAt);
		if (!Number.isFinite(finishedAt) || finishedAt < since || finishedAt > until || !Array.isArray(report.scenarios))
			continue;
		if (!report.scenarios.every(isScenario)) continue;
		return report.scenarios.map((scenario) => ({
			text: `${scenario.id}: ${scenario.ok ? "통과" : "실패"} ${scenario.passed}/${scenario.runs} (통과율 ${pct(scenario.passRate)}, 기준 ${pct(scenario.threshold)})`,
			at: new Date(finishedAt).toISOString(),
			data: { ...scenario },
		}));
	}
	return [];
}
