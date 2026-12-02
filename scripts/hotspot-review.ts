// 핫스팟 적대 리뷰(P7, 이슈 #989): 리뷰 라운드에서 반복 지적이 가장 많은 디렉터리(핫스팟)를 git 이력에서 골라,
// 그 PR이 리뷰 지적 PR이면 본문에 `Gate:`와 `Class:`를 요구한다(`check-finding-gate.ts`의 판정을 그대로 쓴다).
// 머지 전 이동: 같은 핫스팟의 새 변경은 그 핫스팟의 결함 종류를 다시 만들지 않는 게이트를 선언해야 한다.
//
//   bun scripts/hotspot-review.ts [--top N] [--commits N] [--json]
//
// 보고 전용(종료 코드 0). PR 판정은 `check-finding-gate.ts`가 CI에서 따로 한다 — 이 스크립트는 그 목록을 만든다.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { FindingClass } from "./check-finding-gate";
import { readLog } from "./quality-metrics";

/** 한 핫스팟: 디렉터리와 그 디렉터리를 건드린 수정(fix) 커밋 수, 지배적인 결함 종류. */
export interface Hotspot {
	dir: string;
	fixes: number;
	/** 이 디렉터리의 수정 커밋이 가장 많이 닿은 결함 종류 id(없으면 undefined). */
	classId?: string;
}

/** 파일 경로에서 핫스팟 디렉터리를 뽑는다: `src/<모듈>/…`이면 그 모듈, 아니면 첫 두 구간. */
export function hotspotOf(file: string): string | undefined {
	const parts = file.split("/").filter((p) => p !== "");
	if (parts.length < 2) return undefined;
	if (parts[0] === "src" && parts.length >= 3) return `src/${parts[1]}`;
	return `${parts[0]}/${parts[1]}`;
}

const isFix = (subject: string): boolean => /^fix(?:\(|!?:|\s)/i.test(subject);

/** 수정 커밋들의 범위(`fix(<scope>): …`)를 핫스팟별로 센다. `classes`로 그 디렉터리의 지배 결함 종류를 붙인다. */
export function rankHotspots(
	entries: readonly { subject: string; files: readonly string[] }[],
	classes: Readonly<Record<string, FindingClass>> = {},
): Hotspot[] {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (!isFix(entry.subject)) continue;
		const dirs = new Set(entry.files.map(hotspotOf).filter((d): d is string => d !== undefined));
		for (const dir of dirs) counts.set(dir, (counts.get(dir) ?? 0) + 1);
	}
	// 디렉터리 이름과 결함 종류 id의 앞부분(`discord-chunk-boundary` → `discord`)으로 지배 종류를 고른다.
	const byPrefix = (dir: string): string | undefined => {
		const name = dir.split("/").at(-1) ?? "";
		return Object.keys(classes)
			.filter((id) => id === name || id.startsWith(`${name}-`))
			.sort((a, b) => (classes[b]?.count ?? 0) - (classes[a]?.count ?? 0))[0];
	};
	return [...counts.entries()]
		.map(([dir, fixes]) => {
			const classId = byPrefix(dir);
			return { dir, fixes, ...(classId === undefined ? {} : { classId }) };
		})
		.sort((a, b) => b.fixes - a.fixes || a.dir.localeCompare(b.dir));
}

/** PR 본문·job summary에 붙일 Markdown: 핫스팟 표와 그 PR이 지켜야 할 `Gate:`·`Class:` 안내. */
export function renderHotspots(hotspots: readonly Hotspot[], top: number): string {
	const lines = [
		`## 핫스팟 적대 리뷰 (상위 ${Math.min(top, hotspots.length)}개)`,
		"",
		"| 핫스팟 | 수정 커밋 | 결함 종류 | PR 본문에 적을 것 |",
		"| --- | ---: | --- | --- |",
	];
	for (const spot of hotspots.slice(0, top)) {
		const gate = spot.classId === undefined ? "Gate: test" : "Gate: test, property";
		const cls = spot.classId === undefined ? "—" : `\`${spot.classId}\``;
		lines.push(`| \`${spot.dir}\` | ${spot.fixes} | ${cls} | \`${gate}\`${spot.classId === undefined ? "" : ` \`Class: ${spot.classId}\``} |`);
	}
	return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			top: { type: "string" },
			commits: { type: "string" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help === true) {
		process.stdout.write("usage: bun scripts/hotspot-review.ts [--top N] [--commits N] [--json]\\n");
		process.exit(0);
	}
	const top = values.top === undefined ? 10 : Number(values.top);
	const limit = values.commits === undefined ? 500 : Number(values.commits);
	if (!Number.isInteger(top) || top < 1) throw new Error(`--top은 1 이상의 정수여야 합니다: ${values.top}`);
	if (!Number.isInteger(limit) || limit < 1) throw new Error(`--commits는 1 이상의 정수여야 합니다: ${values.commits}`);
	const root = join(import.meta.dir, "..");
	const classes = JSON.parse(readFileSync(join(root, "src", "dev", "finding-classes.json"), "utf8")) as Record<
		string,
		FindingClass
	>;
	const hotspots = rankHotspots(readLog(root, limit), classes);
	process.stdout.write(values.json === true ? `${JSON.stringify(hotspots, null, 2)}\\n` : renderHotspots(hotspots, top));
}
