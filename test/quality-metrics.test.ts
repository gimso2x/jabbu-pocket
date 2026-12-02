// 품질 지표 스크립트(P0): git log 파싱, 수정 범위, 손길 나이 보정 재수정률, finding-classes 재발 판정.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { FindingClass } from "../scripts/check-finding-gate";
import { type CommitEntry, fixScopeOf, parseLog, renderMetrics, summarize } from "../scripts/quality-metrics";

const RECORD = "\u001e";
const FIELD = "\u001f";

/** `git log --name-only --format=%x1e%H%x1f%aI%x1f%s` 출력 한 덩어리. */
const entry = (sha: string, date: string, subject: string, files: string[]): string =>
	`${RECORD}${sha}${FIELD}${date}${FIELD}${subject}\n${files.map((file) => `${file}\n`).join("")}`;

const commit = (sha: string, date: string, subject: string, files: string[]): CommitEntry => ({
	sha,
	date,
	subject,
	files,
});

const classes: Record<string, FindingClass> = {
	"discord-chunk-boundary": { title: "chunk", count: 6, examples: [161, 542] },
	"omp-sync-mirror": { title: "mirror", count: 2, examples: [699, 731] },
	"web-once": { title: "once", count: 1, examples: [925] },
};

describe("parseLog", () => {
	test("reads each record's sha, date, subject and files", () => {
		const text = [
			entry("a1", "2026-12-01T00:00:00+09:00", "fix(discord): keep links whole (#161)", [
				"src/discord/card.ts",
				"test/discord-card.test.ts",
			]),
			entry("b2", "2026-12-02T00:00:00+09:00", "feat(ops): add slo", ["src/ops/slo.ts"]),
		].join("\n");
		const parsed = parseLog(text);
		expect(parsed.map((c) => c.sha)).toEqual(["a1", "b2"]);
		expect(parsed[0]?.subject).toBe("fix(discord): keep links whole (#161)");
		expect(parsed[0]?.files).toEqual(["src/discord/card.ts", "test/discord-card.test.ts"]);
		expect(parsed[1]?.files).toEqual(["src/ops/slo.ts"]);
	});

	test("skips empty chunks and records without a sha or date", () => {
		expect(parseLog("")).toEqual([]);
		expect(parseLog(`${RECORD}only-a-subject`)).toEqual([]);
	});
});

describe("fixScopeOf", () => {
	test("takes the first name of a scoped fix and `root` without one", () => {
		expect(fixScopeOf("fix(discord,daemon): x")).toBe("discord");
		expect(fixScopeOf("fix: x")).toBe("root");
		expect(fixScopeOf("fix!: x")).toBe("root");
		expect(fixScopeOf("fix(): x")).toBe("root");
		expect(fixScopeOf("feat(x): y")).toBe("root");
	});
});

describe("summarize", () => {
	test("counts the test companion rate over src commits", () => {
		const metrics = summarize(
			[
				commit("a", "2026-12-01T00:00:00Z", "feat(x): y", ["src/a.ts", "test/a.test.ts"]),
				commit("b", "2026-12-02T00:00:00Z", "feat(x): y", ["src/b.ts"]),
				commit("c", "2026-12-03T00:00:00Z", "docs: z", ["docs/z.md"]),
			],
			classes,
		);
		expect(metrics.commits).toBe(3);
		expect(metrics.srcCommits).toBe(2);
		expect(metrics.testCompanions).toBe(1);
		expect(metrics.testRate).toBe(0.5);
	});

	test("a fix touching a file an earlier fix touched is a re-fix, and the young window narrows it", () => {
		const metrics = summarize(
			[
				commit("a", "2026-12-01T00:00:00Z", "fix(x): first", ["src/a.ts"]),
				commit("b", "2026-12-05T00:00:00Z", "fix(x): second", ["src/a.ts"]),
				commit("c", "2026-12-20T00:00:00Z", "fix(x): third", ["src/a.ts"]),
			],
			classes,
			14,
		);
		// b follows a (4일) → young; c follows b (15일) → not young.
		expect(metrics.fixTouches).toBe(2);
		expect(metrics.refixTouches).toBe(2);
		expect(metrics.refixRate).toBe(1);
		expect(metrics.youngFixTouches).toBe(1);
		expect(metrics.youngRefixTouches).toBe(1);
	});

	test("a fix over a feature commit is not a re-fix", () => {
		const metrics = summarize(
			[
				commit("a", "2026-12-01T00:00:00Z", "feat(x): add", ["src/a.ts"]),
				commit("b", "2026-12-02T00:00:00Z", "fix(x): correct", ["src/a.ts"]),
			],
			classes,
		);
		expect(metrics.fixTouches).toBe(1);
		expect(metrics.refixTouches).toBe(0);
		expect(metrics.refixRate).toBe(0);
	});

	test("orders fix scopes by count and marks the classes at the repeat limit", () => {
		const metrics = summarize([], classes);
		expect(metrics.classes.map((c) => [c.id, c.repeated])).toEqual([
			["discord-chunk-boundary", true],
			["omp-sync-mirror", true],
			["web-once", false],
		]);
	});

	test("renders a Markdown table with the totals", () => {
		const text = renderMetrics(summarize([commit("a", "2026-12-01T00:00:00Z", "fix(x): y", ["src/a.ts"])], classes));
		expect(text).toContain("## 품질 지표");
		expect(text).toContain("| 수정(fix) 커밋 | 1 |");
		expect(text).toContain("`discord-chunk-boundary`");
	});
});

describe("the quality-metrics CLI", () => {
	test("accepts the documented --young-days flag and prints JSON", () => {
		const script = join(import.meta.dir, "..", "scripts", "quality-metrics.ts");
		const run = Bun.spawnSync(["bun", script, "--commits", "20", "--young-days", "7", "--json"]);
		expect(run.stderr.toString()).toBe("");
		expect(run.exitCode).toBe(0);
		const metrics = JSON.parse(run.stdout.toString()) as { commits: number };
		expect(metrics.commits).toBeGreaterThan(0);
	});
});
