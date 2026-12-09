// 총줄 수 상한: src 쪽(src·scripts)과 test 쪽 전체 줄 수가 loc-total.json 상한을 넘으면 실패한다.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** src 쪽(`src/**`·`scripts/**`)과 test 쪽(`test/**`) 총줄 수. */
export type LocTotals = { srcLines: number; testLines: number };

const TOTAL = "src/dev/loc-total.json";
const KEYS = ["srcLines", "testLines"] as const;
const NAME = { srcLines: "src", testLines: "test" } as const;

/** 텍스트의 줄 수. 끝 개행은 빈 줄을 더하지 않는다(`"a\n"`은 1줄). */
export function countLines(text: string): number {
	return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function sumLines(root: string, pattern: string): number {
	let sum = 0;
	for (const file of new Bun.Glob(pattern).scanSync(root)) {
		if (file.split(/[\\/]/).includes("node_modules")) continue;
		sum += countLines(readFileSync(join(root, file), "utf8"));
	}
	return sum;
}

/** `root` 아래 `.ts`·`.mts`·`.js` 총줄 수. `node_modules`는 세지 않는다. */
export function scanTotals(root: string): LocTotals {
	return {
		srcLines: sumLines(root, "{src,scripts}/**/*.{ts,mts,js}"),
		testLines: sumLines(root, "test/**/*.{ts,mts,js}"),
	};
}

/** 상한을 넘은 키마다 `"<src|test> 총줄 <N>줄 > 상한 <M>줄 (src/dev/loc-total.json)"` 한 줄. */
export function totalViolations(totals: LocTotals, cap: LocTotals): string[] {
	return KEYS.filter((k) => totals[k] > cap[k]).map(
		(k) => `${NAME[k]} 총줄 ${totals[k]}줄 > 상한 ${cap[k]}줄 (${TOTAL})`,
	);
}

/** 상한이 현재 총줄 수 위로 두는 여유 비율(src 1%, test 2%). 작은 수정·회귀 테스트 추가가 막히지 않게 하고 큰 팽창만 막는다. */
const SRC_HEADROOM = 0.01;
const TEST_HEADROOM = 0.02;

/** 상한을 내리기만 한다: src는 현재 총줄 수의 1% 여유까지, test는 2% 여유까지만 내린다. */
export function lowerTotals(totals: LocTotals, cap: LocTotals): LocTotals {
	return {
		srcLines: Math.min(cap.srcLines, Math.ceil(totals.srcLines * (1 + SRC_HEADROOM))),
		testLines: Math.min(cap.testLines, Math.ceil(totals.testLines * (1 + TEST_HEADROOM))),
	};
}

/** PR이 기준(base) 상한보다 상한을 올렸는데 `loc-raise` 라벨이 없으면 키마다 한 줄. */
export function raiseViolations(cap: LocTotals, baseCap: LocTotals | undefined, labelled: boolean): string[] {
	if (baseCap === undefined || labelled) return [];
	return KEYS.filter((k) => cap[k] > baseCap[k]).map(
		(k) => `${NAME[k]} 상한 ${baseCap[k]}→${cap[k]}줄 인상: 소유자 전용 GitHub 라벨 loc-raise가 필요합니다 (${TOTAL})`,
	);
}

function git(repo: string, ...args: string[]) {
	return Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
}

/** `LOC_BASE_SHA` 시점의 상한. 변수가 비면 undefined, 커밋이 없으면 던지고, 그 시점에 파일이 없으면 undefined. */
function readBaseCap(repo: string, sha: string | undefined): LocTotals | undefined {
	if (!sha) return undefined;
	if (git(repo, "cat-file", "-e", `${sha}^{commit}`).exitCode !== 0)
		throw new Error(`LOC_BASE_SHA ${sha} 커밋이 저장소에 없습니다 (fetch-depth를 확인하세요)`);
	const shown = git(repo, "show", `${sha}:${TOTAL}`);
	return shown.exitCode === 0 ? (JSON.parse(shown.stdout.toString()) as LocTotals) : undefined;
}

/** 총줄 수 검사 전체: 상한 읽기, `update`면 하향 기록, 로그, 기준 상한 인상 검사. 실패 줄을 돌려준다. */
export function checkTotals(
	repo: string,
	update: boolean,
	env: Record<string, string | undefined> = process.env,
): string[] {
	const path = join(repo, ...TOTAL.split("/"));
	let cap = JSON.parse(readFileSync(path, "utf8")) as LocTotals;
	const totals = scanTotals(repo);
	const lowered = lowerTotals(totals, cap);
	const down = KEYS.filter((k) => lowered[k] !== cap[k]).length;
	if (update) {
		writeFileSync(path, `${JSON.stringify(lowered, null, "\t")}\n`);
		console.log(`[check-loc] 총줄 상한 하향 ${down}건`);
		cap = lowered;
	} else if (down > 0)
		console.log("[check-loc] 총줄이 상한보다 줄었습니다 — bun src/dev/check-loc.ts --update로 상한을 내리세요");
	const ratio = totals.srcLines === 0 ? 0 : totals.testLines / totals.srcLines;
	console.log(`[check-loc] 총줄 src ${totals.srcLines} / test ${totals.testLines} (test/src ${ratio.toFixed(2)})`);
	let base: LocTotals | undefined;
	try {
		base = readBaseCap(repo, env.LOC_BASE_SHA);
	} catch (e) {
		return [...totalViolations(totals, cap), (e as Error).message];
	}
	return [...totalViolations(totals, cap), ...raiseViolations(cap, base, env.LOC_RAISE_LABEL === "true")];
}
