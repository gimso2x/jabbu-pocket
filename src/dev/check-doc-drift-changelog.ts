// 변경 기록 조각: PR은 `CHANGELOG.md`를 고치지 않고 `changelog.d/<주제>.md`를 하나 더하고, 릴리스가 그 줄들을 버전 제목
// 아래로 옮긴다. 여기의 읽기는 게이트(`check-doc-drift.ts`)와 릴리스 명령(`scripts/changelog.ts`)이 같이 쓴다.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Finding = { kind: string; doc: string; token: string; why: string };
/** `line`이 없으면 파일 전체의 문제다. */
type Invalid = { file: string; line?: number; why: string };
type Fragment = { file: string; lines: string[] };

const HEADING = "## Unreleased";
const DIR = "changelog.d";
/** 스킴 없는 링크. 조각과 CHANGELOG.md는 디렉터리가 달라 옮긴 뒤 같은 곳을 가리킬 수 없다. */
const RELATIVE_LINK = /\]\((?!<?[a-z][a-z0-9+.-]*:)/i;

/**
 * `## Unreleased` 절: 제목의 개수, 첫 제목과 다음 `## ` 제목(없으면 끝)의 줄 인덱스, 그 사이 본문.
 * 본문은 앞뒤 빈 줄만 뗀 원문이고 `first`는 본문 첫 줄의 줄 번호다.
 */
export function unreleasedSection(text: string) {
	const lines = text.split("\n");
	const headings = lines.flatMap((l, i) => (l.trimEnd() === HEADING ? [i] : []));
	const start = headings[0] ?? -1;
	const next = lines.findIndex((l, i) => i > start && l.startsWith("## "));
	const end = next < 0 ? lines.length : next;
	const section = start < 0 ? [] : lines.slice(start + 1, end);
	const from = section.findIndex((l) => l.trim() !== "");
	const body = from < 0 ? [] : section.slice(from, section.findLastIndex((l) => l.trim() !== "") + 1);
	return { count: headings.length, start, end, body, first: start + from + 2 };
}

/** `changelog.d/`의 조각을 파일 이름순(코드 단위)으로 읽는다. 디렉터리가 없으면 조각도 없다. */
export function readFragments(root: string): { fragments: Fragment[]; invalid: Invalid[] } {
	const fragments: Fragment[] = [];
	const invalid: Invalid[] = [];
	const dir = join(root, DIR);
	const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
	for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
		const file = `${DIR}/${entry.name}`;
		if (!entry.isFile() || !entry.name.endsWith(".md")) {
			invalid.push({ file, why: "*.md 일반 파일이 아님(릴리스 때 빠짐)" });
			continue;
		}
		const all = readFileSync(join(root, file), "utf8").split("\n");
		const lines = all.filter((l) => l.trim() !== "");
		if (lines.length === 0) invalid.push({ file, why: "빈 조각" });
		for (const [i, l] of all.entries()) {
			if (l.trim() !== "" && !l.startsWith("- ")) invalid.push({ file, line: i + 1, why: "`- `로 시작하지 않는 줄" });
			if (RELATIVE_LINK.test(l.replace(/`[^`]*`/g, "")))
				invalid.push({ file, line: i + 1, why: "상대 링크(릴리스가 옮기면 깨짐): 백틱 경로나 전체 주소로 적는다" });
		}
		fragments.push({ file, lines });
	}
	return { fragments, invalid };
}

export function checkChangelog(root: string): Finding[] {
	const out: Finding[] = [];
	const changelog = join(root, "CHANGELOG.md");
	if (existsSync(changelog)) {
		const { body, first } = unreleasedSection(readFileSync(changelog, "utf8"));
		if (body.length > 0)
			out.push({
				kind: "changelog",
				doc: `CHANGELOG.md:${first}`,
				token: HEADING,
				why: `Unreleased에 줄이 있음: 그 줄들을 그대로 ${DIR}/<주제>.md에 옮기고 Unreleased를 비운다`,
			});
	}
	for (const { file, line, why } of readFragments(root).invalid)
		out.push({ kind: "changelog", doc: line === undefined ? file : `${file}:${line}`, token: file, why });
	return out;
}
