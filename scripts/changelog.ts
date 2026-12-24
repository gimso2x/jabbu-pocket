// 릴리스 때 변경 기록을 모은다: `Unreleased`의 줄과 `changelog.d/` 조각을 새 버전 제목 아래로 옮기고 조각을 지운다.
// `bun scripts/changelog.ts release <x.y.z> <YYYY-MM-DD> [--root <dir>]`. 검사를 모두 통과하기 전에는 아무것도 쓰지 않는다.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readFragments, unreleasedSection } from "../src/dev/check-doc-drift-changelog";

const USAGE = "usage: bun scripts/changelog.ts release <x.y.z> <YYYY-MM-DD> [--root <dir>]";

/** 옮긴 줄 수와 지운 조각 수를 돌려준다. */
function release(root: string, version: string, date: string): { moved: number; removed: number } {
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`버전은 x.y.z 숫자여야 합니다: ${version}`);
	const day = new Date(`${date}T00:00:00Z`);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(day.getTime()) || !day.toISOString().startsWith(date))
		throw new Error(`날짜는 실제 있는 YYYY-MM-DD여야 합니다: ${date}`);
	const file = join(root, "CHANGELOG.md");
	const text = readFileSync(file, "utf8");
	const lines = text.split("\n");
	const { count, start, end, body } = unreleasedSection(text);
	if (count !== 1) throw new Error(`CHANGELOG.md의 \`## Unreleased\`는 정확히 하나여야 합니다(지금 ${count}개)`);
	if (lines.some((l) => l.trimEnd().split(" ", 2).join(" ") === `## ${version}`))
		throw new Error(`CHANGELOG.md에 ${version} 절이 이미 있습니다`);
	const { fragments, invalid } = readFragments(root);
	if (invalid.length > 0)
		throw new Error(
			invalid.map((f) => `${f.file}${f.line === undefined ? "" : `:${f.line}`}: ${f.why}`).join("\n"),
		);
	const moved = [...body, ...fragments.flatMap((f) => f.lines)];
	if (moved.length === 0) throw new Error("옮길 줄이 없습니다");
	const head = lines.slice(0, start + 1);
	const next = [...head, "", `## ${version} — ${date}`, "", ...moved, "", ...lines.slice(end)];
	// CHANGELOG를 먼저 쓴다: 중간에 끊겨도 줄이 사라지지 않는다.
	writeFileSync(file, next.join("\n"));
	for (const fragment of fragments) rmSync(join(root, fragment.file));
	return { moved: moved.filter((l) => l.trim() !== "").length, removed: fragments.length };
}

function main(args: string[]): number {
	const at = args.indexOf("--root");
	const root = at < 0 ? resolve(import.meta.dir, "..") : args[at + 1];
	const rest = at < 0 ? args : args.toSpliced(at, 2);
	const [command, version, date] = rest;
	if (command !== "release" || version === undefined || date === undefined || rest.length !== 3 || !root) {
		console.error(USAGE);
		return 1;
	}
	const { moved, removed } = release(resolve(root), version, date);
	console.log(`[changelog] ${version}: ${moved}줄을 옮기고 조각 ${removed}개를 지웠습니다`);
	return 0;
}

if (import.meta.main) {
	try {
		process.exit(main(process.argv.slice(2)));
	} catch (error) {
		console.error(`[changelog] ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
