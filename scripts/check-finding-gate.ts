// 리뷰 지적 PR 게이트: 제목에 `(rNN Fk)`·`(rNN <word> Fk)`가 있는 PR은 같은 지적이 다시 나오지 않게 막는 게이트(test·property·lint·tla)를 본문에 선언하고,
// 선언한 게이트에 해당하는 변경이 있어야 한다. 같은 종류(`Class:`)가 이미 2회 기록돼 있으면 3회째부터는 test만으로 통과하지 못한다.
// 사용: `bun scripts/check-finding-gate.ts --event "$GITHUB_EVENT_PATH"` (또는 PR_TITLE·PR_BODY·BASE_SHA·HEAD_SHA 환경변수). 종료 코드 0 통과, 1 실패.
import { existsSync, readFileSync } from "node:fs";

export type Gate = "test" | "property" | "lint" | "tla";

const GATES: readonly Gate[] = ["test", "property", "lint", "tla"];

/** 같은 종류가 이 횟수 이상 기록돼 있으면 이번 PR은 test만으로 통과하지 못한다. */
export const REPEAT_LIMIT = 2;

const FINDING_TITLE = /\(r\d+(?:\s+[a-z][\w-]*)?\s+F\d+\)/i;
const CLASSES_FILE = "src/dev/finding-classes.json";

export interface FindingClass {
	title: string;
	count: number;
	examples: number[];
}

export interface FindingGateInput {
	title: string;
	body: string;
	changedFiles: readonly string[];
	classes: Readonly<Record<string, FindingClass>>;
	/** 변경된 파일 내용에 fast-check import가 있는지. */
	importsFastCheck: (file: string) => boolean;
}

/** 제목이 리뷰 지적 PR 패턴인지. */
export function isFindingPr(title: string): boolean {
	return FINDING_TITLE.test(title);
}

function isTestFile(file: string): boolean {
	return /^test\/.+\.test\.ts$/.test(file);
}

const GATE_CHECKS: Record<Gate, { want: string; has: (files: readonly string[], fc: (file: string) => boolean) => boolean }> = {
	test: { want: "`test/**/*.test.ts` 시험", has: (files) => files.some(isTestFile) },
	property: {
		want: "`test/**/*.prop.test.ts` 또는 fast-check를 import하는 시험 파일",
		has: (files, fc) => files.some((f) => isTestFile(f) && (f.endsWith(".prop.test.ts") || fc(f))),
	},
	lint: {
		want: "`src/dev/**`(검사 스크립트) 또는 `biome.json` 규칙",
		has: (files) => files.some((f) => (f.startsWith("src/dev/") && f !== CLASSES_FILE) || f === "biome.json"),
	},
	tla: { want: "`spec/tla/**` 모델", has: (files) => files.some((f) => f.startsWith("spec/tla/")) },
};

/** 본문의 `Gate:` 줄에서 선언한 게이트를 읽는다. 알 수 없는 이름은 `unknown`에 모은다. */
function parseGates(body: string): { gates: Gate[]; unknown: string[]; declared: boolean } {
	const line = /^[ \t]*Gate:[ \t]*(.*)$/im.exec(body);
	if (line === null) return { gates: [], unknown: [], declared: false };
	const names = (line[1] ?? "")
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name !== "");
	const gates = names.filter((name): name is Gate => (GATES as readonly string[]).includes(name));
	return { gates, unknown: names.filter((name) => !(GATES as readonly string[]).includes(name)), declared: true };
}

/** 위반 메시지 목록. 비어 있으면 통과. */
export function checkFindingGate(input: FindingGateInput): string[] {
	if (!isFindingPr(input.title)) return [];
	const usage = "PR 본문에 `Gate: test|property|lint|tla`(쉼표로 여러 개)를 적는다.";
	const { gates, unknown, declared } = parseGates(input.body);
	if (!declared) return [`리뷰 지적 PR인데 본문에 Gate: 줄이 없습니다. ${usage}`];
	if (unknown.length > 0) return [`알 수 없는 Gate 값: ${unknown.join(", ")}. ${usage}`];
	if (gates.length === 0) return [`Gate: 줄이 비어 있습니다. ${usage}`];

	const failures: string[] = [];
	for (const gate of gates) {
		const check = GATE_CHECKS[gate];
		if (!check.has(input.changedFiles, input.importsFastCheck))
			failures.push(`Gate: ${gate}를 선언했지만 변경 파일에 ${check.want}이(가) 없습니다. 추가하거나 Gate 선언을 고치세요.`);
	}

	const classId = /^[ \t]*Class:[ \t]*(\S+)/im.exec(input.body)?.[1];
	const recorded = classId === undefined ? 0 : (input.classes[classId]?.count ?? 0);
	if (classId !== undefined && recorded >= REPEAT_LIMIT && !gates.includes("property") && !gates.includes("lint"))
		failures.push(
			`Class: ${classId}는 이미 ${recorded}회 기록돼 이번이 ${recorded + 1}회째입니다. test만으로는 부족합니다. ` +
				"Gate에 property(속성 시험)나 lint(src/dev 검사)를 추가하고 해당 변경을 넣으세요.",
		);
	return failures;
}

interface PrEvent {
	pull_request?: { title?: string; body?: string | null; base?: { sha?: string }; head?: { sha?: string } };
}

function git(args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} 실패(rc=${proc.exitCode}): ${proc.stderr.toString().trim()}`);
	return proc.stdout.toString();
}

function readInputs(argv: readonly string[], env: Record<string, string | undefined>) {
	const at = argv.indexOf("--event");
	if (at >= 0) {
		const path = argv[at + 1];
		if (path === undefined) throw new Error("--event 뒤에 이벤트 JSON 경로가 필요합니다");
		const pr = (JSON.parse(readFileSync(path, "utf8")) as PrEvent).pull_request;
		if (pr === undefined) return undefined;
		return { title: pr.title ?? "", body: pr.body ?? "", base: pr.base?.sha, head: pr.head?.sha };
	}
	return { title: env.PR_TITLE ?? "", body: env.PR_BODY ?? "", base: env.BASE_SHA, head: env.HEAD_SHA };
}

if (import.meta.main) {
	const inputs = readInputs(process.argv.slice(2), process.env);
	if (inputs === undefined || !isFindingPr(inputs.title)) {
		console.log("[finding-gate] 리뷰 지적 PR이 아니므로 통과합니다");
		process.exit(0);
	}
	if (inputs.base === undefined || inputs.head === undefined) throw new Error("base·head sha가 필요합니다 (이벤트 JSON 또는 BASE_SHA·HEAD_SHA)");
	const changedFiles = git(["diff", "--name-only", "--diff-filter=ACMR", inputs.base, inputs.head]).split("\n").filter((f) => f !== "");
	const classes = existsSync(CLASSES_FILE) ? (JSON.parse(readFileSync(CLASSES_FILE, "utf8")) as Record<string, FindingClass>) : {};
	const failures = checkFindingGate({
		...inputs,
		changedFiles,
		classes,
		importsFastCheck: (file) => /from\s+["']fast-check["']/.test(git(["show", `${inputs.head}:${file}`])),
	});
	for (const failure of failures) console.error(`[finding-gate] ${failure}`);
	process.exit(failures.length === 0 ? 0 : 1);
}
