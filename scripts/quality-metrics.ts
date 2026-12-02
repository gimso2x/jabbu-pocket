// 품질 지표(P0, 이슈 #989 보류 항목): git 이력에서 수정 커밋의 범위 분포, 테스트 동반율, 줄 나이 보정 재수정률,
// finding-classes 재발을 센다. 보고만 하고 실패시키지 않는다(추세를 보는 값이다). 네트워크·모델 호출은 없다.
//
//   bun scripts/quality-metrics.ts [--commits N] [--young-days D] [--json]
//
// 재수정률 = 수정(fix) 커밋이 이전에 누군가 만진 파일을 다시 만진 비율. 줄 나이 보정값은 그 이전 손길이
// `--young-days`(기본 14일) 안쪽인 경우만 센다: 최근에 바꾼 줄을 또 고치는 것이 실제로 비싼 재작업이다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { FindingClass } from "./check-finding-gate";

/** `git log` 항목 하나: 커밋과 그 커밋이 바꾼 파일. */
export interface CommitEntry {
	sha: string;
	/** author date (ISO 8601). */
	date: string;
	subject: string;
	files: readonly string[];
}

export interface ScopeCount {
	scope: string;
	count: number;
}

export interface ClassMetric {
	id: string;
	title: string;
	count: number;
	examples: number;
	/** `scripts/check-finding-gate.ts`가 test만으로 통과시키지 않는 반복 상한(3회)에 닿았는지. */
	repeated: boolean;
}

export interface QualityMetrics {
	commits: number;
	srcCommits: number;
	testCompanions: number;
	/** 테스트를 같이 바꾼 src 커밋의 비율(0~1). */
	testRate: number;
	reverts: number;
	fixes: number;
	fixScopes: ScopeCount[];
	/** 이전 손길이 있는 (수정 커밋, 파일) 쌍의 수. */
	fixTouches: number;
	refixTouches: number;
	/** 이전 손길이 수정 커밋이었던 비율(0~1). */
	refixRate: number;
	youngFixTouches: number;
	youngRefixTouches: number;
	/** 이전 손길이 `youngDays` 안쪽인 쌍만 센 재수정률(0~1). */
	youngRefixRate: number;
	classes: ClassMetric[];
}

/** `REPEAT_LIMIT`(check-finding-gate)와 같은 값: 같은 종류가 이 횟수 이상이면 test만으로 통과하지 못한다. */
export const REPEATED_AT = 3;

const RECORD = "\u001e";
const FIELD = "\u001f";
const DAY_MS = 86_400_000;

/** `--format=%x1e%H%x1f%aI%x1f%s --name-only` 출력을 커밋 목록으로 읽는다. */
export function parseLog(text: string): CommitEntry[] {
	const out: CommitEntry[] = [];
	for (const chunk of text.split(RECORD)) {
		const body = chunk.replace(/^\n+/, "");
		if (body === "") continue;
		const [head = "", ...rest] = body.split("\n");
		const [sha = "", date = "", subject = ""] = head.split(FIELD);
		if (sha === "" || date === "") continue;
		out.push({ sha, date, subject, files: rest.map((line) => line.trim()).filter((line) => line !== "") });
	}
	return out;
}

/** `dir`의 최근 `limit`개(병합 제외) 커밋. */
export function readLog(dir: string, limit: number): CommitEntry[] {
	const format = `--format=${RECORD}%H${FIELD}%aI${FIELD}%s`;
	const proc = Bun.spawnSync(["git", "-C", dir, "log", "--no-merges", `-n${limit}`, "--name-only", format], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) throw new Error(`git log 실패(rc=${proc.exitCode}): ${proc.stderr.toString().trim()}`);
	return parseLog(proc.stdout.toString());
}

const isFix = (subject: string): boolean => /^fix(?:\(|!?:|\s)/i.test(subject);
const isRevert = (subject: string): boolean => /^revert\b/i.test(subject);

/** 수정 커밋의 범위: `fix(discord,daemon): …`는 첫 이름, 범위가 없으면 `root`. */
export function fixScopeOf(subject: string): string {
	const scoped = /^fix\(([^)]*)\)/i.exec(subject);
	if (scoped === null) return "root";
	const first = (scoped[1] ?? "").split(",")[0]?.trim() ?? "";
	return first === "" ? "root" : first;
}

const rate = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 1000);

/** 커밋 목록과 finding-classes를 지표로 접는다. `youngDays`: 줄 나이 보정값의 상한(일). */
export function summarize(
	entries: readonly CommitEntry[],
	classes: Readonly<Record<string, FindingClass>>,
	youngDays = 14,
): QualityMetrics {
	const chrono = [...entries].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
	const lastTouch = new Map<string, { at: number; fix: boolean }>();
	const scopes = new Map<string, number>();
	let srcCommits = 0;
	let testCompanions = 0;
	let reverts = 0;
	let fixes = 0;
	let fixTouches = 0;
	let refixTouches = 0;
	let youngFixTouches = 0;
	let youngRefixTouches = 0;
	for (const entry of chrono) {
		const at = Date.parse(entry.date);
		const fix = isFix(entry.subject);
		if (isRevert(entry.subject)) reverts++;
		if (fix) {
			fixes++;
			const scope = fixScopeOf(entry.subject);
			scopes.set(scope, (scopes.get(scope) ?? 0) + 1);
		}
		if (entry.files.some((file) => file.startsWith("src/"))) {
			srcCommits++;
			if (entry.files.some((file) => file.startsWith("test/"))) testCompanions++;
		}
		for (const file of entry.files) {
			const prev = lastTouch.get(file);
			if (prev !== undefined && fix) {
				fixTouches++;
				const young = at - prev.at <= youngDays * DAY_MS;
				if (young) youngFixTouches++;
				if (prev.fix) {
					refixTouches++;
					if (young) youngRefixTouches++;
				}
			}
			lastTouch.set(file, { at, fix });
		}
	}
	return {
		commits: chrono.length,
		srcCommits,
		testCompanions,
		testRate: rate(testCompanions, srcCommits),
		reverts,
		fixes,
		fixScopes: [...scopes.entries()]
			.map(([scope, count]) => ({ scope, count }))
			.sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope)),
		fixTouches,
		refixTouches,
		refixRate: rate(refixTouches, fixTouches),
		youngFixTouches,
		youngRefixTouches,
		youngRefixRate: rate(youngRefixTouches, youngFixTouches),
		classes: Object.entries(classes)
			.map(([id, entry]) => ({
				id,
				title: entry.title,
				count: entry.count,
				examples: entry.examples.length,
				repeated: entry.count >= REPEATED_AT,
			}))
			.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
	};
}

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

/** PR 본문·job summary에 붙일 Markdown. */
export function renderMetrics(metrics: QualityMetrics, youngDays = 14): string {
	const lines = [
		`## 품질 지표 (커밋 ${metrics.commits}건, 줄 나이 상한 ${youngDays}일)`,
		"",
		"| 지표 | 값 |",
		"| --- | ---: |",
		`| src 변경 커밋 | ${metrics.srcCommits} |`,
		`| 테스트 동반 | ${metrics.testCompanions} (${pct(metrics.testRate)}) |`,
		`| revert | ${metrics.reverts} |`,
		`| 수정(fix) 커밋 | ${metrics.fixes} |`,
		`| 재수정률 | ${pct(metrics.refixRate)} (${metrics.refixTouches}/${metrics.fixTouches}) |`,
		`| 최근 ${youngDays}일 손길의 재수정률 | ${pct(metrics.youngRefixRate)} (${metrics.youngRefixTouches}/${metrics.youngFixTouches}) |`,
	];
	if (metrics.fixScopes.length > 0) {
		lines.push("", "### 수정 커밋 범위", "", "| 범위 | 건수 |", "| --- | ---: |");
		for (const { scope, count } of metrics.fixScopes.slice(0, 10)) lines.push(`| \`${scope}\` | ${count} |`);
	}
	if (metrics.classes.length > 0) {
		lines.push("", "### 반복 결함 종류", "", "| id | 건수 | 예시 | 반복 상한 도달 |", "| --- | ---: | ---: | --- |");
		for (const entry of metrics.classes)
			lines.push(`| \`${entry.id}\` | ${entry.count} | ${entry.examples} | ${entry.repeated ? "예" : "아니오"} |`);
	}
	return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			commits: { type: "string" },
			youngDays: { type: "string" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help === true) {
		process.stdout.write("usage: bun scripts/quality-metrics.ts [--commits N] [--young-days D] [--json]\n");
		process.exit(0);
	}
	const limit = values.commits === undefined ? 500 : Number(values.commits);
	const youngDays = values.youngDays === undefined ? 14 : Number(values.youngDays);
	if (!Number.isInteger(limit) || limit < 1)
		throw new Error(`--commits는 1 이상의 정수여야 합니다: ${values.commits}`);
	if (!Number.isInteger(youngDays) || youngDays < 1)
		throw new Error(`--young-days는 1 이상의 정수여야 합니다: ${values.youngDays}`);
	const root = join(import.meta.dir, "..");
	const classes = JSON.parse(readFileSync(join(root, "src", "dev", "finding-classes.json"), "utf8")) as Record<
		string,
		FindingClass
	>;
	const metrics = summarize(readLog(root, limit), classes, youngDays);
	process.stdout.write(values.json === true ? `${JSON.stringify(metrics, null, 2)}\n` : renderMetrics(metrics, youngDays));
}
