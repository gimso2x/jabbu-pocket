import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFeatureMap, renderSummaryMarkdown, summarize, type Visit, visitOk } from "../scripts/ui-smoke";

/** The Tern relay smoke row: a valid query, so the visit is a 200. */
const TERN_OPEN_ROUTE = "/tern/omp?v=1&pane=0&session=%2Fx%2Fs.jsonl";

const visit = (overrides: Partial<Visit> = {}): Visit => ({
	route: "/",
	kind: "api",
	status: 200,
	errors: [],
	...overrides,
});

describe("parseFeatureMap", () => {
	const map = [
		"# 지도",
		"| 경로 | 종류 |",
		"| --- | --- |",
		"| `/무시` | api |",
		"## 스모크 대상",
		"| `/` | api |",
		"| `/healthz` | api | 추가 칸은 무시 |",
		"| 설명 | 줄 | 은 | 건너뜀 |",
		"## 다음 절",
		"| `/무시2` | api |",
	].join("\n");

	test("reads only the rows of the 스모크 대상 section and ignores extra cells", () => {
		expect(parseFeatureMap(map)).toEqual([
			{ path: "/", kind: "api" },
			{ path: "/healthz", kind: "api" },
		]);
	});

	test("rejects a non-api kind, a missing section and a section without rows", () => {
		expect(() => parseFeatureMap("## 스모크 대상\n| `/` | page |")).toThrow("잘못");
		expect(() => parseFeatureMap("표 없음")).toThrow("스모크 대상");
		expect(() => parseFeatureMap("## 스모크 대상\n\n설명만 있음")).toThrow();
	});

	test("the committed docs/feature-map.md parses to the four API routes", () => {
		const routes = parseFeatureMap(readFileSync(join(import.meta.dir, "..", "docs", "feature-map.md"), "utf8"));
		expect(routes.map((route) => route.path)).toEqual(["/", "/healthz", "/api/snapshot", TERN_OPEN_ROUTE]);
		expect(routes.every((route) => route.kind === "api")).toBe(true);
	});
});

describe("summary verdict", () => {
	test("visitOk: 2xx/3xx without errors is clean; no status, 4xx/5xx or errors are not", () => {
		expect(visitOk(visit({ status: 200 }))).toBe(true);
		expect(visitOk(visit({ status: 302 }))).toBe(true);
		expect(visitOk(visit({ status: null }))).toBe(false);
		expect(visitOk(visit({ status: 400 }))).toBe(false);
		expect(visitOk(visit({ status: 500 }))).toBe(false);
		expect(visitOk(visit({ errors: [{ source: "http", text: "boom" }] }))).toBe(false);
	});

	test("summarize counts visits and errors; an empty run is not ok", () => {
		expect(summarize([])).toMatchObject({ ok: false, visits: 0, errors: 0 });
		const clean = summarize([visit(), visit({ route: "/healthz" })]);
		expect(clean).toMatchObject({ ok: true, visits: 2, errors: 0 });
		const failed = summarize([visit(), visit({ route: "/x", errors: [{ source: "http", text: "a" }] })]);
		expect(failed).toMatchObject({ ok: false, visits: 2, errors: 1 });
	});

	test("renderSummaryMarkdown: clean run has no findings; a failure lists http errors and the status", () => {
		const clean = renderSummaryMarkdown(summarize([visit()]));
		expect(clean).toContain("API smoke: 통과");
		expect(clean).not.toContain("#### 발견");

		const bad = renderSummaryMarkdown(
			summarize([visit({ route: "/?view=system", status: 500, errors: [{ source: "http", text: "서버 오류" }] })]),
		);
		expect(bad).toContain("API smoke: 실패");
		expect(bad).toContain("- `/?view=system` http: 서버 오류");
		expect(bad).toContain("- `/?view=system` 응답 상태 500");

		const none = renderSummaryMarkdown(summarize([visit({ route: "/?view=system", status: null })]));
		expect(none).toContain("- `/?view=system` 응답 상태 없음");
	});
});

describe("ui-smoke against a temporary loopback dashboard", () => {
	test("exits 0 with four clean 200 visits and writes summary.json and summary.md", async () => {
		const out = mkdtempSync(join(tmpdir(), "jabbu-ui-smoke-"));
		try {
			const child = Bun.spawn([process.execPath, "scripts/ui-smoke.ts", "--out", out, "--json"], {
				cwd: join(import.meta.dir, ".."),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect([await child.exited, stderr.includes("요약:")]).toEqual([0, true]);
			const summary = JSON.parse(stdout) as { ok: boolean; visits: number; errors: number; results: Visit[] };
			expect(summary).toMatchObject({ ok: true, visits: 4, errors: 0 });
			expect(summary.results.map((result) => [result.route, result.status])).toEqual([
				["/", 200],
				["/healthz", 200],
				["/api/snapshot", 200],
				[TERN_OPEN_ROUTE, 200],
			]);
			expect(existsSync(join(out, "summary.json"))).toBe(true);
			expect(JSON.parse(readFileSync(join(out, "summary.json"), "utf8"))).toEqual(summary);
			expect(readFileSync(join(out, "summary.md"), "utf8")).toContain("API smoke: 통과");
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	});
});
