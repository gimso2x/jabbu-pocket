import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LOC_SLACK, locViolations, lowerBaseline, NEW_FILE_MAX, scanLoc } from "../src/dev/check-loc";
import {
	checkTotals,
	countLines,
	type LocTotals,
	lowerTotals,
	raiseViolations,
	scanTotals,
	totalViolations,
} from "../src/dev/loc-total";

const root = mkdtempSync(path.join(tmpdir(), "check-loc-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("check-loc", () => {
	test("줄 수는 끝 개행을 한 줄로 세지 않는다", () => {
		expect([countLines(""), countLines("a"), countLines("a\n"), countLines("a\n\nb\n")]).toEqual([0, 1, 1, 3]);
	});

	test("기존 파일은 기준선+여유를 넘으면 실패하고 그 안이면 통과한다", () => {
		expect(locViolations({ "src/a.ts": 300 + LOC_SLACK + 1 }, { "src/a.ts": 300 })).toEqual([
			`src/a.ts: ${300 + LOC_SLACK + 1}줄 > ${300 + LOC_SLACK}줄 (기준선 300+여유 ${LOC_SLACK})`,
		]);
		expect(locViolations({ "src/a.ts": 300 + LOC_SLACK }, { "src/a.ts": 300 })).toEqual([]);
		expect(locViolations({ "src/a.ts": 300 }, { "src/a.ts": 300 })).toEqual([]);
		expect(locViolations({ "src/a.ts": 10 }, { "src/a.ts": 300 })).toEqual([]);
	});

	test("기준선에 없는 새 파일은 여유 없이 400줄을 넘으면 실패한다", () => {
		expect(locViolations({ "src/new.ts": NEW_FILE_MAX }, {})).toEqual([]);
		expect(locViolations({ "src/new.ts": NEW_FILE_MAX + 1 }, {})).toHaveLength(1);
	});

	test("기준선 하향은 줄어든 파일만 낮추고 지운 파일은 빼며 새 파일은 넣지 않는다", () => {
		expect(
			lowerBaseline(
				{ "src/a.ts": 120, "src/b.ts": 50, "src/new.ts": 9 },
				{ "src/a.ts": 300, "src/b.ts": 40, "src/gone.ts": 7 },
			),
		).toEqual({ "src/a.ts": 120, "src/b.ts": 40 });
	});

	test("scanLoc는 src 아래 .ts만 줄 수를 센다", () => {
		mkdirSync(path.join(root, "src", "x"), { recursive: true });
		mkdirSync(path.join(root, "test"));
		writeFileSync(path.join(root, "src", "x", "a.ts"), "1\n2\n3\n");
		writeFileSync(path.join(root, "src", "b.json"), "{}\n");
		writeFileSync(path.join(root, "test", "c.ts"), "1\n");
		expect(scanLoc(root)).toEqual({ "src/x/a.ts": 3 });
	});

	test("저장소의 현재 src는 커밋된 기준선을 넘지 않는다", () => {
		const repo = path.join(import.meta.dir, "..");
		const baseline = JSON.parse(readFileSync(path.join(repo, "src/dev/loc-baseline.json"), "utf8"));
		expect(locViolations(scanLoc(repo), baseline)).toEqual([]);
	});

	test("저장소의 현재 총줄 수는 loc-total.json 상한을 넘지 않는다", () => {
		const repo = path.join(import.meta.dir, "..");
		const cap = JSON.parse(readFileSync(path.join(repo, "src/dev/loc-total.json"), "utf8")) as LocTotals;
		expect(totalViolations(scanTotals(repo), cap)).toEqual([]);
	});
});

function write(dir: string, rel: string, text: string): void {
	mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	writeFileSync(path.join(dir, rel), text);
}

describe("loc-total", () => {
	test("scanTotals는 src·scripts를 src 쪽, test를 test 쪽으로 .ts·.mts·.js만 센다", () => {
		const dir = mkdtempSync(path.join(root, "totals-"));
		write(dir, "src/a.ts", "1\n2\n");
		write(dir, "src/m.mts", "1\n");
		write(dir, "scripts/s.js", "1\n2\n3\n");
		write(dir, "test/t.ts", "1\n2\n3\n4\n");
		write(dir, "test/u.mts", "1\n");
		write(dir, "src/node_modules/p/i.js", "1\n2\n3\n");
		write(dir, "test/node_modules/p/i.ts", "1\n");
		write(dir, "src/c.json", "{}\n");
		write(dir, "test/x.snap", "x\n");
		write(dir, "README.md", "x\n");
		expect(scanTotals(dir)).toEqual({ srcLines: 6, testLines: 5 });
	});

	test("totalViolations는 상한을 넘은 키만 보고하고 상한과 같으면 통과한다", () => {
		const cap = { srcLines: 100, testLines: 50 };
		expect(totalViolations({ srcLines: 101, testLines: 50 }, cap)).toEqual([
			"src 총줄 101줄 > 상한 100줄 (src/dev/loc-total.json)",
		]);
		expect(totalViolations({ srcLines: 100, testLines: 51 }, cap)).toEqual([
			"test 총줄 51줄 > 상한 50줄 (src/dev/loc-total.json)",
		]);
		expect(totalViolations(cap, cap)).toEqual([]);
	});

	test("lowerTotals는 src를 1% 여유까지, test를 2% 여유까지만 내리고 올리지는 않는다", () => {
		expect(lowerTotals({ srcLines: 90, testLines: 70 }, { srcLines: 100, testLines: 50 })).toEqual({
			srcLines: 91,
			testLines: 50,
		});
		expect(lowerTotals({ srcLines: 1000, testLines: 1000 }, { srcLines: 2000, testLines: 2000 })).toEqual({
			srcLines: 1010,
			testLines: 1020,
		});
		expect(lowerTotals({ srcLines: 1000, testLines: 1000 }, { srcLines: 1005, testLines: 1010 })).toEqual({
			srcLines: 1005,
			testLines: 1010,
		});
	});

	test("raiseViolations는 라벨 없는 인상을 키마다 막고 라벨·하향·동일·기준 없음은 통과한다", () => {
		const base = { srcLines: 100, testLines: 50 };
		expect(raiseViolations({ srcLines: 101, testLines: 50 }, base, false)).toEqual([
			"src 상한 100→101줄 인상: 소유자 전용 GitHub 라벨 loc-raise가 필요합니다 (src/dev/loc-total.json)",
		]);
		expect(raiseViolations({ srcLines: 100, testLines: 51 }, base, false)).toEqual([
			"test 상한 50→51줄 인상: 소유자 전용 GitHub 라벨 loc-raise가 필요합니다 (src/dev/loc-total.json)",
		]);
		expect(raiseViolations({ srcLines: 101, testLines: 51 }, base, false)).toHaveLength(2);
		expect(raiseViolations({ srcLines: 101, testLines: 51 }, base, true)).toEqual([]);
		expect(raiseViolations({ srcLines: 90, testLines: 40 }, base, false)).toEqual([]);
		expect(raiseViolations(base, base, false)).toEqual([]);
		expect(raiseViolations({ srcLines: 999, testLines: 999 }, undefined, false)).toEqual([]);
	});

	describe("checkTotals LOC_BASE_SHA", () => {
		const git = (dir: string, ...args: string[]): string => {
			const r = Bun.spawnSync(
				["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
				{
					cwd: dir,
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			if (r.exitCode !== 0) throw new Error(r.stderr.toString());
			return r.stdout.toString().trim();
		};
		const capFile = (cap: LocTotals) => `${JSON.stringify(cap)}\n`;
		const setup = (baseCap: LocTotals | undefined, headCap: LocTotals) => {
			const dir = mkdtempSync(path.join(root, "git-"));
			git(dir, "init", "-q");
			write(dir, "src/a.ts", "1\n2\n");
			if (baseCap) write(dir, "src/dev/loc-total.json", capFile(baseCap));
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", "base");
			const sha = git(dir, "rev-parse", "HEAD");
			write(dir, "src/dev/loc-total.json", capFile(headCap));
			return { dir, sha };
		};
		const quiet = <T>(fn: () => T): T => {
			const log = console.log;
			console.log = () => {};
			try {
				return fn();
			} finally {
				console.log = log;
			}
		};

		test("기준 커밋에 loc-total.json이 없으면 인상 검사를 건너뛴다", () => {
			const { dir, sha } = setup(undefined, { srcLines: 10, testLines: 10 });
			expect(quiet(() => checkTotals(dir, false, { LOC_BASE_SHA: sha }))).toEqual([]);
		});

		test("기준보다 큰 상한은 라벨이 없으면 실패하고 LOC_RAISE_LABEL=true면 통과한다", () => {
			const { dir, sha } = setup({ srcLines: 5, testLines: 10 }, { srcLines: 10, testLines: 10 });
			const failed = quiet(() => checkTotals(dir, false, { LOC_BASE_SHA: sha }));
			expect(failed).toHaveLength(1);
			expect(failed[0]).toContain("src 상한 5→10줄");
			expect(quiet(() => checkTotals(dir, false, { LOC_BASE_SHA: sha, LOC_RAISE_LABEL: "false" }))).toHaveLength(1);
			expect(quiet(() => checkTotals(dir, false, { LOC_BASE_SHA: sha, LOC_RAISE_LABEL: "true" }))).toEqual([]);
		});

		test("LOC_BASE_SHA가 없으면 인상 검사를 하지 않는다", () => {
			const { dir } = setup({ srcLines: 5, testLines: 10 }, { srcLines: 10, testLines: 10 });
			expect(quiet(() => checkTotals(dir, false, {}))).toEqual([]);
		});

		test("저장소에 없는 sha는 오류 줄을 돌려준다", () => {
			const { dir } = setup({ srcLines: 5, testLines: 10 }, { srcLines: 10, testLines: 10 });
			const bad = "0123456789abcdef0123456789abcdef01234567";
			const failed = quiet(() => checkTotals(dir, false, { LOC_BASE_SHA: bad }));
			expect(failed).toHaveLength(1);
			expect(failed[0]).toContain(bad);
		});

		test("--update는 상한을 내리기만 한다", () => {
			const { dir } = setup(undefined, { srcLines: 10, testLines: 0 });
			expect(quiet(() => checkTotals(dir, true, {}))).toEqual([]);
			expect(JSON.parse(readFileSync(path.join(dir, "src/dev/loc-total.json"), "utf8"))).toEqual({
				srcLines: 3,
				testLines: 0,
			});
		});
	});
});
