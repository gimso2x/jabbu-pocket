// PR 위험 점수 로컬 분류기: jha0313/skills_repo(MIT) pr-review-lite 점수 모델을
// jabbu-pocket 보호 구역(src/tasks/protected-paths.ts)과 결합해 0~100 점수와 🟢/🟠/🔴 등급을 낸다.
//
//   bun scripts/pr-risk-score.ts [--base <ref>] [--head <ref>] [--json]
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { TaskRisk } from "../src/store/lane-meta-deps";
import { pathRiskFloor, shownHits } from "../src/tasks/protected-paths";

export interface DiffStat {
	path: string;
	additions: number;
	deletions: number;
	binary?: boolean;
}

export type RiskGrade = "low" | "medium" | "high";

export interface RiskScore {
	score: number;
	grade: RiskGrade;
	signal: string;
	route: string;
	pathFloor: TaskRisk;
	protectedHits: string[];
	reasons: { points: number; label: string }[];
}

const SIGNALS: Record<RiskGrade, string> = { low: "🟢 LOW", medium: "🟠 MEDIUM", high: "🔴 HIGH" };
const ROUTES: Record<RiskGrade, string> = { low: "일반 리뷰", medium: "변경 담당자 확인", high: "사람 리뷰 우선" };
const SENSITIVE = /(?:^|[/._-])(?:auth|permissions?|migrations?|deploy|secrets?|workflows?)(?:$|[/._-])/i;
const DOC_PARTS: Record<string, true> = { docs: true, test: true, tests: true, snapshots: true, locales: true, i18n: true };

export function scorePrRisk(files: readonly DiffStat[]): RiskScore {
	const paths = files.map((f) => f.path);
	const { floor: pathFloor, hits: protectedHits } = pathRiskFloor(paths);
	const behavior = paths.filter(
		(p) => !p.toLowerCase().split(/[/._-]+/).some((part) => DOC_PARTS[part] === true) && !/\.(?:md|css|scss|svg)$/i.test(p),
	);
	const reasons: { points: number; label: string }[] = [];
	if (pathFloor !== "L0") reasons.push({ points: 72, label: `보호 구역 변경 (${pathFloor}: ${shownHits(protectedHits)})` });
	else if (behavior.some((p) => p.startsWith(".github/workflows/") || p === "install.sh" || p.startsWith("packaging/") || SENSITIVE.test(p)))
		reasons.push({ points: 72, label: "민감 경로 변경 (워크플로·인증·배포·비밀)" });
	else if (behavior.length > 0) reasons.push({ points: 32, label: "동작 코드 또는 설정 변경" });
	else if (files.length > 0) reasons.push({ points: 8, label: "문서·테스트·표시 범위" });
	const churn = files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
	if (churn > 200) reasons.push({ points: 12, label: `변경 ${churn}줄 (200줄 초과)` });
	if (files.length > 10) reasons.push({ points: 10, label: `파일 ${files.length}개 (10개 초과)` });
	if (files.some((f) => f.binary === true)) reasons.push({ points: 24, label: "바이너리 또는 미확인 diff 포함" });
	const score = Math.min(
		100,
		reasons.reduce((sum, r) => sum + r.points, 0),
	);
	const grade: RiskGrade = score >= 70 ? "high" : score >= 25 ? "medium" : "low";
	return { score, grade, signal: SIGNALS[grade], route: ROUTES[grade], pathFloor, protectedHits, reasons };
}

export function parseNumstat(raw: string): DiffStat[] {
	const out: DiffStat[] = [];
	for (const rec of raw.split("\0")) {
		if (rec === "") continue;
		const [plus, minus, path] = rec.split("\t", 3);
		if (plus === undefined || minus === undefined || path === undefined) continue;
		const binary = plus === "-" || minus === "-";
		out.push({ path, additions: binary ? 0 : Number(plus), deletions: binary ? 0 : Number(minus), binary });
	}
	return out;
}

export function renderRiskMarkdown(res: RiskScore, base: string, head: string): string {
	const detail = res.reasons.map((r) => `${r.label} +${r.points}`).join(" · ") || "변경 없음";
	return [
		`## PR 위험 점수 (${base}...${head})`,
		"",
		"| 신호 | 점수 | 경로 하한 | 권장 경로 | 근거 |",
		"| --- | ---: | --- | --- | --- |",
		`| ${res.signal} | ${res.score}/100 | ${res.pathFloor} | ${res.route} | ${detail} |`,
		"",
	].join("\n");
}

function git(root: string, args: string[]): string {
	const r = spawnSync("git", ["--no-pager", "-C", root, ...args], { encoding: "utf8" });
	if (r.status !== 0) throw new Error((r.stderr || r.stdout || "git failed").trim());
	return r.stdout;
}

if (import.meta.main) {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: { base: { type: "string" }, head: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
	});
	if (values.help === true) {
		process.stdout.write("usage: bun scripts/pr-risk-score.ts [--base <ref>] [--head <ref>] [--json]\n");
		process.exit(0);
	}
	const root = join(import.meta.dir, "..");
	const base = values.base ?? "main";
	const head = values.head ?? "HEAD";
	const mergeBase = git(root, ["merge-base", base, head]).trim();
	const numstat = git(root, ["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", mergeBase, head]);
	const result = scorePrRisk(parseNumstat(numstat));
	process.stdout.write(values.json === true ? `${JSON.stringify(result, null, 2)}\n` : renderRiskMarkdown(result, base, head));
}
