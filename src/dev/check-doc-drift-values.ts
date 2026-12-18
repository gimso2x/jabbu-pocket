// 문서↔코드 정합성 게이트의 값 검사: 설정 하위 키가 문서에 있는지, `JABBU_*` 환경변수가 문서와 코드에서 서로 맞는지,
// `src/` 바로 아래 디렉터리가 모듈 지도에 있는지, 게이트 개수 숫자가 `GATE_NAMES`와 같은지. `check-doc-drift.ts`가 부른다.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Finding = { kind: string; doc: string; token: string; why: string };
type DocLine = { n: number; text: string; fence?: string | null };
/** `check-doc-drift.ts`의 `Doc` 가운데 이 검사가 읽는 부분. `pathsOnly`는 CHANGELOG(경로만 검사하는 이력 문서). */
export type ValueDoc = { rel: string; lines: DocLine[]; pathsOnly: boolean };
export interface ValueFacts {
	root: string;
	/** 루트 설정 키 → 그 아래 타입에 나온 모든 속성 이름(`*`는 임의 키). */
	keyNames: Map<string, Set<string>>;
	gates: string[];
}

/**
 * 코드가 `JABBU_*`를 읽거나 만들지만 운영자가 설정하는 값이 아니라서 문서에 두지 않는 이름과 그 이유.
 * 이름이 `src`에서 사라지면 이 목록의 줄도 지워야 한다.
 */
export const INTERNAL_ENV: Record<string, string> = {
	JABBU_BUN: "환경변수가 아니라 `safety/prompt.ts`의 상수(실행 중인 bun 경로)",
	JABBU_MAIN: "환경변수가 아니라 `safety/prompt.ts`의 상수(`main.ts` 경로)",
	JABBU_NO_ENV_FILE: "환경변수가 아니라 `safety/prompt.ts`의 상수(`--no-env-file` 인자)",
	JABBU_QA_ARCH: "원격 QA 준비 스크립트가 stdout에 쓰는 표지(`lanes/qa-remote.ts`)",
	JABBU_QA_COPY: "원격 QA 준비 스크립트가 stdout에 쓰는 표지(`lanes/qa-remote.ts`)",
	JABBU_QA_HEAD: "원격 QA 준비 스크립트가 stdout에 쓰는 표지(`lanes/qa-remote.ts`)",
	JABBU_QA_OMP: "원격 QA 준비 스크립트가 stdout에 쓰는 표지(`lanes/qa-remote.ts`)",
	JABBU_QA_OS: "원격 QA 준비 스크립트가 stdout에 쓰는 표지(`lanes/qa-remote.ts`)",
	JABBU_RUNNER__: "ssh-omp 원격 러너를 올리는 heredoc 구분자(`dispatch/ssh-omp-runtime.ts`)",
	JABBU_HEAVY_RUN_DIR: "시험 전용: heavy-run 잠금 디렉터리를 옮김(`heavy-run.ts`)",
	JABBU_SWEEP_MS: "`JABBU_TEST_HOOKS=1`일 때만 읽는 시험 훅(`daemon/run.ts`)",
	JABBU_WATCHDOG_STALL_MS: "`JABBU_TEST_HOOKS=1`일 때만 읽는 시험 훅(`daemon/watchdog.ts`)",
	JABBU_SKILLS_DIR: "`JABBU_TEST_HOOKS=1`일 때만 읽는 시험 훅(`cli/skills.ts`)",
};

/** 하위 키가 한 행·한 절에 모여 설명되는 설정 루트: 이 아래 속성 이름은 전부 문서에 있어야 한다. */
export const SUBKEY_ROOTS = ["dispatchHosts", "dispatchPool", "council", "morningBrief", "agyAccounts"];

/** README의 `N개 건강 게이트`는 `check-doc-drift.ts`의 게이트 검사가 이미 본다. */
const HEALTH_GATES = /(\d+)개 건강 게이트/;

const SELF = "src/dev/check-doc-drift-values.ts";
const ENV_NAME = /JABBU_[A-Z0-9_]+/g;
const CORPUS_DIRS = ["src", "scripts", "test", ".github", "packaging", "examples"];
const TEXT_FILE = /\.(?:ts|js|py|sh|yml|yaml|json|md|service|timer|txt)$/;

const finding = (kind: string, rel: string, n: number, token: string, why: string): Finding => ({
	kind,
	doc: `${rel}:${n}`,
	token,
	why,
});

/** 줄에서 코드로 읽을 조각: 펜스 안은 줄 전체(`text` 펜스 제외), 펜스 밖은 인라인 백틱 안쪽. */
function spans(line: DocLine): string[] {
	const fence = line.fence ?? null;
	if (fence === "text") return [];
	if (fence !== null) return [line.text];
	return [...line.text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
}

/** 하위 키 이름(`weight` 같은 마지막 조각)마다 코드 조각 어딘가에 낱말로 한 번은 나와야 한다. 루트 키 자체는 표 행 검사가 본다. */
export function checkSubKeys(keyNames: Map<string, Set<string>>, docs: ValueDoc[]): Finding[] {
	const words = new Set<string>();
	for (const doc of docs)
		if (!doc.pathsOnly)
			for (const line of doc.lines) for (const s of spans(line)) for (const w of s.match(/\w+/g) ?? []) words.add(w);
	const out: Finding[] = [];
	for (const root of SUBKEY_ROOTS)
		for (const name of keyNames.get(root) ?? [])
			if (name !== "*" && !words.has(name))
				out.push({
					kind: "config-subkey",
					doc: "docs",
					token: `${root}.…${name}`,
					why: "문서의 코드 조각에 없는 설정 하위 키",
				});
	return out;
}

function corpusText(root: string): string {
	const parts: string[] = [];
	for (const dir of CORPUS_DIRS) {
		if (!existsSync(join(root, dir))) continue;
		for (const rel of readdirSync(join(root, dir), { recursive: true }) as string[])
			if (TEXT_FILE.test(rel) && !rel.includes("node_modules")) parts.push(readFileSync(join(root, dir, rel), "utf8"));
	}
	return parts.join("\n");
}

/** `JABBU_TEST_*`는 시험 훅이라 양쪽 모두 보지 않는다. */
const operatorEnv = (text: string): Set<string> =>
	new Set((text.match(ENV_NAME) ?? []).filter((n) => !n.startsWith("JABBU_TEST_")));

/** 코드가 쓰는 `JABBU_*`는 문서에 있거나 `INTERNAL_ENV`에 이유가 있어야 하고, 문서가 말하는 `JABBU_*`는 저장소 어딘가에 있어야 한다. */
export function checkEnvNames(srcText: string, corpus: string, docs: ValueDoc[]): Finding[] {
	const used = operatorEnv(srcText);
	const out: Finding[] = [];
	const documented = new Set<string>();
	for (const doc of docs) {
		if (doc.pathsOnly) continue;
		for (const line of doc.lines)
			for (const name of operatorEnv(line.text)) {
				documented.add(name);
				if (!corpus.includes(name)) out.push(finding("env", doc.rel, line.n, name, "저장소 어디에도 없는 환경변수"));
			}
	}
	for (const name of [...used].sort())
		if (!documented.has(name) && !(name in INTERNAL_ENV))
			out.push({ kind: "env", doc: "docs", token: name, why: "src가 쓰는데 문서에 없고 INTERNAL_ENV에도 없음" });
	for (const name of used.size === 0 ? [] : Object.keys(INTERNAL_ENV))
		if (!used.has(name))
			out.push({ kind: "env", doc: SELF, token: name, why: "INTERNAL_ENV에 있는데 src에 없음(목록에서 지운다)" });
	return out;
}

/** `src/` 바로 아래 디렉터리는 모듈 지도 문서에 `src/<이름>/`으로 한 번은 나와야 한다. */
export function checkModuleMap(srcDirs: string[], architecture: ValueDoc): Finding[] {
	const text = architecture.lines.map((l) => l.text).join("\n");
	return srcDirs
		.filter((dir) => !text.includes(`src/${dir}/`))
		.map((dir) => ({
			kind: "module-map",
			doc: architecture.rel,
			token: `src/${dir}/`,
			why: "모듈 지도에 없는 디렉터리",
		}));
}

/** 게이트 개수를 말하는 숫자(README 밖의 `N개 건강 게이트`, `게이트 A/N개 열림`, `게이트 N개 모두 정상`, `gates_done … total=N`)는 `GATE_NAMES` 개수와 같아야 한다. */
export function checkGateCounts(total: number, docs: ValueDoc[]): Finding[] {
	const out: Finding[] = [];
	const patterns = [/게이트 (?:\d+\/)?(\d+)개 (?:열림|모두 정상)/, /gates_done open=\d+ unknown=\d+ total=(\d+)/];
	for (const doc of docs)
		if (!doc.pathsOnly)
			for (const line of doc.lines)
				for (const re of doc.rel === "README.md" ? patterns : [HEALTH_GATES, ...patterns]) {
					const m = re.exec(line.text);
					if (m !== null && Number(m[1]) !== total)
						out.push(finding("gate", doc.rel, line.n, m[0], `GATE_NAMES는 ${total}개`));
				}
	return out;
}

export function checkValueDrift(docs: ValueDoc[], facts: ValueFacts): Finding[] {
	const srcDir = join(facts.root, "src");
	const srcEntries = existsSync(srcDir) ? readdirSync(srcDir, { withFileTypes: true }) : [];
	const srcText = existsSync(srcDir)
		? (readdirSync(srcDir, { recursive: true }) as string[])
				.filter((rel) => rel.endsWith(".ts") && `src/${rel}` !== SELF)
				.map((rel) => readFileSync(join(srcDir, rel), "utf8"))
				.join("\n")
		: "";
	const architecture = docs.find((d) => d.rel === "docs/architecture.md");
	return [
		...checkSubKeys(facts.keyNames, docs),
		...checkEnvNames(srcText, corpusText(facts.root), docs),
		...(architecture === undefined
			? []
			: checkModuleMap(
					srcEntries
						.filter((e) => e.isDirectory())
						.map((e) => e.name)
						.sort(),
					architecture,
				)),
		...(facts.gates.length === 0 ? [] : checkGateCounts(facts.gates.length, docs)),
	];
}
