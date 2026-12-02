import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CdpMessage,
	pageErrorOf,
	parseCdpMessage,
	parseFeatureMap,
	renderSummaryMarkdown,
	summarize,
	type Visit,
	visitOk,
} from "../scripts/ui-smoke";

const visit = (overrides: Partial<Visit> = {}): Visit => ({
	route: "/",
	kind: "page",
	viewport: "desktop",
	status: 200,
	errors: [],
	missing: [],
	screenshot: "root-desktop.png",
	...overrides,
});

const event = (method: string, params: Record<string, unknown>): CdpMessage => ({ kind: "event", method, params });

describe("parseFeatureMap", () => {
	const map = [
		"# 지도",
		"| 경로 | 종류 | 인증 | 필수 요소 |",
		"| --- | --- | --- | --- |",
		"| `/?view=chat&c={conv}` | page | token | `#wc-sidebar`, `.wc-row[data-msg-id]` |",
		"| `/healthz` | api | none | |",
		"## 스모크 대상",
		"| `/` | page | none | `#main[data-board]`, `.topbar` |",
		"| `/healthz` | api | none | |",
		"| 설명 | 줄 | 은 | 건너뜀 |",
		"## 다음 절",
		"| `/무시` | page | none | `#x` |",
	].join("\n");

	test("reads only the rows of the 스모크 대상 section", () => {
		expect(parseFeatureMap(map)).toEqual([
			{ path: "/", kind: "page", auth: "none", selectors: ["#main[data-board]", ".topbar"] },
			{ path: "/healthz", kind: "api", auth: "none", selectors: [] },
		]);
	});

	test("rejects a page row without elements, an unknown kind and a missing section", () => {
		expect(() => parseFeatureMap("## 스모크 대상\n| `/` | page | none | |")).toThrow("필수 요소");
		expect(() => parseFeatureMap("## 스모크 대상\n| `/` | pgae | none | `#a` |")).toThrow("잘못");
		expect(() => parseFeatureMap("표 없음")).toThrow("스모크 대상");
	});

	test("the committed docs/feature-map.md parses and covers the chat and every dashboard view", () => {
		const routes = parseFeatureMap(readFileSync(join(import.meta.dir, "..", "docs", "feature-map.md"), "utf8"));
		const paths = routes.map((route) => route.path);
		for (const view of ["list", "turns", "flow", "lanes", "approvals", "monitors", "alerts", "system", "chat"]) {
			expect(paths).toContain(`/?view=${view}`);
		}
		expect(
			routes
				.filter((route) => route.auth === "token")
				.every((route) => route.path.includes("chat") || route.path.startsWith("/api/web/")),
		).toBe(true);
	});
});

describe("parseCdpMessage", () => {
	test("tells a response, an error response and an event with its session apart", () => {
		expect(parseCdpMessage('{"id":3,"result":{"frameId":"F"}}')).toEqual({
			kind: "response",
			id: 3,
			result: { frameId: "F" },
		});
		expect(parseCdpMessage('{"id":4,"error":{"code":-32000,"message":"No target"}}')).toEqual({
			kind: "response",
			id: 4,
			error: "No target",
		});
		expect(parseCdpMessage('{"method":"Page.loadEventFired","params":{"timestamp":1},"sessionId":"S1"}')).toEqual({
			kind: "event",
			method: "Page.loadEventFired",
			params: { timestamp: 1 },
			sessionId: "S1",
		});
	});

	test("drops frames that are not JSON objects with an id or a method", () => {
		expect(parseCdpMessage("not json")).toBeUndefined();
		expect(parseCdpMessage("[1]")).toBeUndefined();
		expect(parseCdpMessage('{"foo":1}')).toBeUndefined();
	});
});

describe("pageErrorOf", () => {
	test("counts console.error, exceptions, error logs and HTTP >= 400 answers", () => {
		expect(
			pageErrorOf(
				event("Runtime.consoleAPICalled", { type: "error", args: [{ value: "boom" }, { description: "Error: x" }] }),
			),
		).toEqual({
			source: "console",
			text: "boom Error: x",
		});
		expect(
			pageErrorOf(
				event("Runtime.exceptionThrown", {
					exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: y" } },
				}),
			),
		).toEqual({
			source: "exception",
			text: "TypeError: y",
		});
		expect(
			pageErrorOf(event("Log.entryAdded", { entry: { level: "error", text: "Failed to load", url: "http://h/a.js" } })),
		).toEqual({
			source: "log",
			text: "Failed to load (http://h/a.js)",
		});
		expect(pageErrorOf(event("Network.responseReceived", { response: { status: 404, url: "http://h/x" } }))).toEqual({
			source: "http",
			text: "HTTP 404 http://h/x",
		});
	});

	test("ignores console.log, warnings, 2xx/3xx answers and responses", () => {
		expect(pageErrorOf(event("Runtime.consoleAPICalled", { type: "log", args: [{ value: "hi" }] }))).toBeUndefined();
		expect(pageErrorOf(event("Log.entryAdded", { entry: { level: "warning", text: "w" } }))).toBeUndefined();
		expect(
			pageErrorOf(event("Network.responseReceived", { response: { status: 304, url: "http://h/x" } })),
		).toBeUndefined();
		expect(pageErrorOf({ kind: "response", id: 1 })).toBeUndefined();
	});
});

describe("summary verdict", () => {
	test("a visit passes only with a 2xx/3xx status, no errors and no missing element", () => {
		expect(visitOk(visit())).toBe(true);
		expect(visitOk(visit({ status: null }))).toBe(false);
		expect(visitOk(visit({ status: 500 }))).toBe(false);
		expect(visitOk(visit({ errors: [{ source: "console", text: "x" }] }))).toBe(false);
		expect(visitOk(visit({ missing: ["#main"] }))).toBe(false);
	});

	test("an empty run is not ok; totals count errors, missing elements and screenshots", () => {
		expect(summarize([]).ok).toBe(false);
		const summary = summarize([
			visit(),
			visit({
				viewport: "mobile",
				errors: [
					{ source: "http", text: "a" },
					{ source: "log", text: "b" },
				],
				missing: ["#x"],
				screenshot: undefined,
			}),
		]);
		expect(summary).toMatchObject({ ok: false, visits: 2, errors: 2, missing: 1, screenshots: 1 });
	});

	test("the Markdown names every finding of a failed visit and nothing for a clean run", () => {
		const clean = renderSummaryMarkdown(summarize([visit()]));
		expect(clean).toContain("UI smoke: 통과");
		expect(clean).not.toContain("#### 발견");
		const failed = renderSummaryMarkdown(
			summarize([
				visit({
					route: "/?view=chat",
					errors: [{ source: "http", text: "HTTP 404 /favicon.ico" }],
					missing: ["#wc-send"],
				}),
			]),
		);
		expect(failed).toContain("UI smoke: 실패");
		expect(failed).toContain("`/?view=chat` (desktop) http: HTTP 404 /favicon.ico");
		expect(failed).toContain("요소 없음: `#wc-send`");
	});
});

// A real Chrome run: only when asked for, because CI has no browser guarantee.
describe.skipIf(process.env.JABBU_UI_SMOKE !== "1")("ui-smoke against the system Chrome (JABBU_UI_SMOKE=1)", () => {
	test("visits every page route at both viewports and stores a screenshot per visit", async () => {
		const out = mkdtempSync(join(tmpdir(), "jabbu-ui-smoke-test-"));
		try {
			const child = Bun.spawn(["bun", join(import.meta.dir, "..", "scripts", "ui-smoke.ts"), "--out", out, "--json"], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			expect([0, 1]).toContain(code);
			const summary = JSON.parse(stdout) as { visits: number; screenshots: number };
			expect(summary.screenshots).toBe(readdirSync(out).filter((name) => name.endsWith(".png")).length);
			expect(summary.screenshots).toBeGreaterThan(0);
			expect(existsSync(join(out, "summary.md"))).toBe(true);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	}, 120_000);
});
