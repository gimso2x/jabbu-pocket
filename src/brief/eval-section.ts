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

/**
 * `<홈>/evals/reports/`의 최신 보고서(파일 이름 사전순 최대)가 `since` 뒤에 끝났으면 시나리오별 항목을 낸다.
 * 디렉터리가 없거나 보고서를 읽을 수 없거나 형식이 다르면 조용히 건너뛴다.
 */
export function readEvalSection(homeDir: string, since: number): BriefItem[] {
	const dir = join(homeDir, "evals", "reports");
	let latest: string | undefined;
	try {
		latest = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort()
			.at(-1);
	} catch {
		return [];
	}
	if (latest === undefined) return [];
	let report: unknown;
	try {
		report = JSON.parse(readFileSync(join(dir, latest), "utf8"));
	} catch {
		return [];
	}
	if (!isRecord(report) || report.version !== 1 || typeof report.finishedAt !== "string") return [];
	const finishedAt = Date.parse(report.finishedAt);
	if (!Number.isFinite(finishedAt) || finishedAt < since || !Array.isArray(report.scenarios)) return [];
	if (!report.scenarios.every(isScenario)) return [];
	return report.scenarios.map((scenario) => ({
		text: `${scenario.id}: ${scenario.ok ? "통과" : "실패"} ${scenario.passed}/${scenario.runs} (통과율 ${pct(scenario.passRate)}, 기준 ${pct(scenario.threshold)})`,
		at: new Date(finishedAt).toISOString(),
		data: { ...scenario },
	}));
}
