// 패턴 래칫: 리뷰 라운드에서 반복 지적된 코드 모양(빈 catch·`as unknown as`·손으로 짠 tmp+rename)이 기준선보다 늘면 실패한다.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 상대경로(posix 구분자) → 규칙 이름 → 건수. */
export type PatternCounts = Record<string, Record<string, number>>;

interface Rule {
	name: string;
	/** 실패 메시지에 붙는 '대신 쓸 것'. */
	instead: string;
	/** 이 규칙을 적용하지 않는 파일. */
	exempt?: readonly string[];
	/** 있으면 이 파일에만 적용한다. */
	only?: readonly string[];
	/** 코드 줄 배열(주석 제외)에서 위반이 시작하는 줄 번호(0부터) 목록. */
	find: (text: string, lines: string[]) => number[];
}

const CATCH_OK = /\/\/\s*catch-ok:\s*\S/;
const EMPTY_CATCH = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
const DOUBLE_CAST = /\bas unknown as\b/g;
/** tmp 계열 이름을 rename하는 호출. `tmp`·`temp`·`stag…`가 첫 인자(템플릿 포함)에 들어 있다. */
const HAND_RENAME = /\brenameSync\(\s*[^,]*(?:tmp|temp|stag)/i;
const WALLCLOCK = /\bDate\.now\(|\bnew Date\(\)/g;
const WALLCLOCK_OK = /\/\/\s*wallclock-ok:\s*\S/;
/** I23: 마감·정지 판정을 단조 시계(`performance.now()`)로 재는 파일. 목록 밖 파일과 감싼 시계(`clock.now()`)는 못 잡는다. */
const MONOTONIC_FILES = [
	"src/core/origin.ts",
	"src/daemon/daemon-sweeps.ts",
	"src/daemon/daemon-pending-sweep.ts",
	"src/ops/gates.ts",
	"src/daemon/ipc-pump.ts",
	"src/daemon/watchdog-worker.ts",
	"src/ops/heartbeat-clock.ts",
	"src/ops/freeze-stamps.ts",
	"src/monitors/scheduler.ts",
] as const;
const isComment = (line: string) => /^\s*(?:\/\/|\*|\/\*)/.test(line);

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length - 1;

function matches(text: string, lines: string[], re: RegExp): number[] {
	return [...text.matchAll(re)].map((m) => lineOf(text, m.index ?? 0)).filter((n) => !isComment(lines[n] ?? ""));
}

export const RULES: readonly Rule[] = [
	{
		name: "empty-catch",
		instead:
			"오류를 처리하거나 기록하세요. 정말 무시해도 되면 같은 줄이나 바로 앞 줄에 `// catch-ok: <이유>` 표지를 붙이세요",
		find: (text, lines) =>
			matches(text, lines, EMPTY_CATCH).filter(
				(n) => !CATCH_OK.test(lines[n] ?? "") && !CATCH_OK.test(lines[n - 1] ?? ""),
			),
	},
	{
		name: "as-unknown-as",
		instead: "타입 가드·zod 검증·좁은 인터페이스로 바꾸세요(이중 단언은 타입 검사를 끕니다)",
		find: (text, lines) => matches(text, lines, DOUBLE_CAST),
	},
	{
		name: "hand-atomic-write",
		instead:
			"`src/atomic-write.ts`의 `writeFileAtomic`을 쓰세요(임시 파일 이름·no-follow·모드·fsync를 한곳에서 맞춥니다). 쓰기가 아니라 두 파일 교체 같은 다른 rename이면 `// atomic-ok: <이유>` 표지를 붙이세요",
		exempt: ["src/atomic-write.ts"],
		find: (text, lines) =>
			matches(text, lines, new RegExp(HAND_RENAME.source, "gi")).filter(
				(n) => !/\/\/\s*atomic-ok:\s*\S/.test(lines[n] ?? "") && !/\/\/\s*atomic-ok:\s*\S/.test(lines[n - 1] ?? ""),
			),
	},
	{
		name: "wallclock-deadline",
		instead:
			"마감·정지 판정은 `performance.now()`(단조 시계)로 재세요. 달력·기록용이면 같은 줄이나 바로 앞 줄에 `// wallclock-ok: <이유>` 표지를 붙이세요",
		only: MONOTONIC_FILES,
		find: (text, lines) =>
			matches(text, lines, WALLCLOCK).filter(
				(n) => !WALLCLOCK_OK.test(lines[n] ?? "") && !WALLCLOCK_OK.test(lines[n - 1] ?? ""),
			),
	},
];

/** `root` 아래 src 트리 `.ts`의 파일별·규칙별 건수(0건은 뺀다). 이 파일은 패턴을 문자열로 담으니 훑지 않는다. */
export function scanPatterns(root: string): PatternCounts {
	const files = [...new Bun.Glob("src/**/*.ts").scanSync(root)]
		.map((f) => f.replaceAll("\\", "/"))
		.filter((f) => f !== "src/dev/check-patterns.ts")
		.sort();
	const out: PatternCounts = {};
	for (const file of files) {
		const text = readFileSync(join(root, file), "utf8");
		const lines = text.split("\n");
		for (const rule of RULES) {
			if (rule.exempt?.includes(file) || (rule.only !== undefined && !rule.only.includes(file))) continue;
			const count = rule.find(text, lines).length;
			if (count === 0) continue;
			out[file] = { ...out[file], [rule.name]: count };
		}
	}
	return out;
}

/** 기준선보다 늘어난 (파일, 규칙)마다 `"<파일>: <규칙> <건수>건 > 기준선 <N>건 — <대신 쓸 것>"` 한 줄. */
export function patternViolations(counts: PatternCounts, baseline: PatternCounts): string[] {
	return Object.keys(counts)
		.sort()
		.flatMap((file) =>
			RULES.flatMap((rule) => {
				const now = counts[file]?.[rule.name] ?? 0;
				const base = baseline[file]?.[rule.name] ?? 0;
				return now > base ? [`${file}: ${rule.name} ${now}건 > 기준선 ${base}건 — ${rule.instead}`] : [];
			}),
		);
}

/** 기준선을 내리기만 한다: 줄어든 건수는 새 값으로, 0이 된 것·지운 파일은 빠지고, 새로 생긴 것은 들어가지 않는다. */
export function lowerPatternBaseline(counts: PatternCounts, baseline: PatternCounts): PatternCounts {
	const next: PatternCounts = {};
	for (const [file, rules] of Object.entries(baseline)) {
		for (const [rule, base] of Object.entries(rules)) {
			const now = Math.min(base, counts[file]?.[rule] ?? 0);
			if (now > 0) next[file] = { ...next[file], [rule]: now };
		}
	}
	return next;
}

const total = (c: PatternCounts) =>
	Object.values(c).reduce((a, r) => a + Object.values(r).reduce((x, y) => x + y, 0), 0);

if (import.meta.main) {
	const repo = join(import.meta.dir, "..", "..");
	const path = join(repo, "src", "dev", "pattern-baseline.json");
	const baseline = JSON.parse(readFileSync(path, "utf8")) as PatternCounts;
	const counts = scanPatterns(repo);
	const lowered = lowerPatternBaseline(counts, baseline);
	const shrank = total(baseline) - total(lowered);
	if (process.argv.includes("--update")) {
		writeFileSync(path, `${JSON.stringify(lowered, null, "\t")}\n`);
		console.log(`[check-patterns] 기준선 하향 ${shrank}건`);
	} else if (shrank > 0)
		console.log(
			`[check-patterns] 줄어든 사례 ${shrank}건 — bun src/dev/check-patterns.ts --update로 기준선을 내리세요`,
		);
	const over = patternViolations(counts, process.argv.includes("--update") ? lowered : baseline);
	for (const line of over) console.error(line);
	if (over.length > 0)
		console.error(
			`[check-patterns] ${over.length}건 초과. 위 안내대로 고치세요(기준선은 src/dev/pattern-baseline.json, 올리지 않습니다).`,
		);
	process.exitCode = over.length > 0 ? 1 : 0;
}
