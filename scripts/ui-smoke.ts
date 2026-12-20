/**
 * API smoke: a temp home and the loopback dashboard server on a random port; every row of `## 스모크 대상` in
 * docs/feature-map.md is requested once. An HTTP status >= 400 or a request error is a finding. `summary.json` and
 * `summary.md` are always written to `--out <dir>` (a temp dir when omitted); no browser is needed.
 *
 *   bun run ui-smoke [--out <dir>] [--json]
 *
 * Exit: 0 clean, 1 a finding, 2 the run itself could not happen (bad map, fixture failure) — never a skip.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { callDaemon } from "../src/daemon/ipc";
import { snapshotReader } from "../src/dashboard/snapshot-assembly";
import { startDashboardServer } from "../src/dashboard/server";
import "../src/monitors/store-ledgers";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import { makeHome } from "../test/helpers/bot-home";

export interface SmokeRoute {
	path: string;
	kind: "api";
}

export interface PageError {
	source: "http";
	text: string;
}

export interface Visit {
	route: string;
	kind: "api";
	status: number | null;
	errors: PageError[];
}

export interface SmokeSummary {
	ok: boolean;
	visits: number;
	errors: number;
	results: Visit[];
}

const SECTION = "## 스모크 대상";
const REQUEST_TIMEOUT_MS = 15_000;

/** The rows of the table under `## 스모크 대상` in docs/feature-map.md: `| 경로 | 종류 |`. */
export function parseFeatureMap(markdown: string): SmokeRoute[] {
	const start = markdown.indexOf(SECTION);
	if (start < 0) throw new Error(`feature-map에 '${SECTION}' 절이 없습니다`);
	const rest = markdown.slice(start + SECTION.length);
	const end = rest.search(/^## /m);
	const routes: SmokeRoute[] = [];
	for (const line of (end < 0 ? rest : rest.slice(0, end)).split("\n")) {
		if (!line.startsWith("|")) continue;
		const cells = line
			.slice(1, line.endsWith("|") ? -1 : undefined)
			.split("|")
			.map((cell) => cell.trim());
		const [rawPath = "", kind] = cells;
		if (!rawPath.startsWith("`")) continue;
		if (kind !== "api") throw new Error(`feature-map 스모크 표의 종류 값이 잘못됐습니다: ${line}`);
		routes.push({ path: rawPath.replaceAll("`", ""), kind });
	}
	if (routes.length === 0) throw new Error("feature-map 스모크 표에 경로 행이 없습니다");
	return routes;
}

/** Whether a visit is clean: the route answered 2xx/3xx and the request raised no error. */
export function visitOk(visit: Visit): boolean {
	return visit.status !== null && visit.status < 400 && visit.errors.length === 0;
}

export function summarize(results: Visit[]): SmokeSummary {
	return {
		ok: results.length > 0 && results.every(visitOk),
		visits: results.length,
		errors: results.reduce((sum, visit) => sum + visit.errors.length, 0),
		results,
	};
}

export function renderSummaryMarkdown(summary: SmokeSummary): string {
	const lines = [
		`### API smoke: ${summary.ok ? "통과" : "실패"}`,
		"",
		`방문 ${summary.visits}회 · 오류 ${summary.errors}건`,
		"",
		"| 경로 | 상태 | 오류 |",
		"| --- | --- | --- |",
	];
	for (const visit of summary.results) {
		const mark = visitOk(visit) ? "통과" : "실패";
		lines.push(`| \`${visit.route}\` | ${visit.status ?? "-"} ${mark} | ${visit.errors.length} |`);
	}
	const findings: string[] = [];
	for (const visit of summary.results) {
		for (const error of visit.errors) findings.push(`- \`${visit.route}\` ${error.source}: ${error.text}`);
		if (visit.status === null || visit.status >= 400) {
			findings.push(`- \`${visit.route}\` 응답 상태 ${visit.status ?? "없음"}`);
		}
	}
	if (findings.length > 0) lines.push("", "#### 발견", ...findings);
	return `${lines.join("\n")}\n`;
}

export async function visitApi(origin: string, route: SmokeRoute): Promise<Visit> {
	const errors: PageError[] = [];
	let status: number | null = null;
	try {
		const response = await fetch(`${origin}${route.path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
		status = response.status;
		await response.body?.cancel();
	} catch (error) {
		errors.push({ source: "http", text: error instanceof Error ? error.message : String(error) });
	}
	return { route: route.path, kind: "api", status, errors };
}

interface Fixture {
	origin: string;
	stop(): void;
}

/** A temp home and the dashboard server on a random loopback port. */
function startFixture(): Fixture {
	const home = makeHome("jabbu-ui-smoke-home-");
	const { config } = home;
	openStore({ path: join(home.dir, "jabbu.db"), clock: { now: Date.now }, redact }).close();
	const server = startDashboardServer({
		port: 0,
		hostname: "127.0.0.1",
		snapshot: snapshotReader({ homeDir: home.dir, config, callDaemon }),
	});
	return {
		origin: `http://127.0.0.1:${server.port}`,
		stop: () => {
			void server.stop(true);
			home.remove();
		},
	};
}

async function run(): Promise<SmokeSummary> {
	const { values } = parseArgs({ options: { out: { type: "string" }, json: { type: "boolean" } } });
	const mapPath = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "feature-map.md");
	const routes = parseFeatureMap(readFileSync(mapPath, "utf8"));
	const outDir = values.out ?? mkdtempSync(join(tmpdir(), "jabbu-ui-smoke-out-"));
	mkdirSync(outDir, { recursive: true });
	const fixture = startFixture();
	try {
		const results: Visit[] = [];
		for (const route of routes) results.push(await visitApi(fixture.origin, route));
		const summary = summarize(results);
		writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, "\t")}\n`);
		const markdown = renderSummaryMarkdown(summary);
		writeFileSync(join(outDir, "summary.md"), markdown);
		process.stdout.write(values.json === true ? `${JSON.stringify(summary, null, "\t")}\n` : markdown);
		process.stderr.write(`요약: ${outDir}\n`);
		return summary;
	} finally {
		fixture.stop();
	}
}

if (import.meta.main) {
	try {
		process.exitCode = (await run()).ok ? 0 : 1;
	} catch (error) {
		process.stderr.write(`ui-smoke 실행 실패: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	}
}
