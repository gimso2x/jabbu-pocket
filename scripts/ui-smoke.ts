/**
 * UI smoke: a temp home, the loopback dashboard and the owner web chat on a random port, driven by the system Chrome
 * (headless, CDP over Bun's WebSocket). Every page route of docs/feature-map.md is visited at 1280x800 and 390x844:
 * console errors, uncaught exceptions, error log entries and HTTP >= 400 answers must be 0 and the listed elements
 * must exist. Prints a Markdown summary (paste it into the PR body of a dashboard/web change); `summary.json` and the
 * screenshots go to `--out <dir>`.
 *
 *   bun run ui-smoke [--out <dir>] [--json] [--chrome <path>]
 *
 * Exit: 0 clean, 1 a finding, 2 the run itself could not happen (no Chrome, no map, CDP failure) — never a skip.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { JabbuConfig } from "../src/config";
import { callDaemon } from "../src/daemon/ipc";
import { snapshotReader } from "../src/dashboard/snapshot-assembly";
import { startDashboardServer } from "../src/dashboard/server";
import "../src/monitors/store-ledgers";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import { threadIdForMessage } from "../src/store/web-messages";
import { webDashboardOptionsFor } from "../src/web/routes";
import { makeHome } from "../test/helpers/bot-home";

export interface SmokeRoute {
	path: string;
	kind: "page" | "api";
	auth: "none" | "token";
	/** CSS selectors that must match at least one element (pages only). */
	selectors: string[];
}

export interface Viewport {
	name: "desktop" | "mobile";
	width: number;
	height: number;
	mobile: boolean;
}

export const VIEWPORTS: readonly Viewport[] = [
	{ name: "desktop", width: 1280, height: 800, mobile: false },
	{ name: "mobile", width: 390, height: 844, mobile: true },
];

export interface PageError {
	source: "console" | "exception" | "log" | "http";
	text: string;
}

export interface Visit {
	route: string;
	kind: SmokeRoute["kind"];
	viewport: string;
	status: number | null;
	errors: PageError[];
	missing: string[];
	screenshot?: string;
}

export interface SmokeSummary {
	ok: boolean;
	visits: number;
	errors: number;
	missing: number;
	screenshots: number;
	results: Visit[];
}

const SECTION = "## 스모크 대상";
const NAV_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 3_000;
const CHROME_START_TIMEOUT_MS = 20_000;
const CDP_CALL_TIMEOUT_MS = 20_000;
const LOCAL_TOKEN = ["ui", "smoke", "local"].join("-");
const CONVERSATION = "w_uismoke01";

/** The rows of the table under `## 스모크 대상` in docs/feature-map.md: `| 경로 | 종류 | 인증 | 필수 요소 |`. */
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
		const [rawPath = "", kind, auth, rawSelectors = ""] = cells;
		if (!rawPath.startsWith("`")) continue;
		if ((kind !== "page" && kind !== "api") || (auth !== "none" && auth !== "token")) {
			throw new Error(`feature-map 스모크 표의 종류·인증 값이 잘못됐습니다: ${line}`);
		}
		const selectors = [...rawSelectors.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
		if (kind === "page" && selectors.length === 0) throw new Error(`필수 요소가 없는 page 행: ${line}`);
		routes.push({ path: rawPath.replaceAll("`", ""), kind, auth, selectors });
	}
	if (routes.length === 0) throw new Error("feature-map 스모크 표에 경로 행이 없습니다");
	return routes;
}

export type CdpMessage =
	| { kind: "response"; id: number; result?: unknown; error?: string }
	| { kind: "event"; method: string; params: Record<string, unknown>; sessionId?: string };

/** One CDP frame; `undefined` for anything that is neither a response nor an event. */
export function parseCdpMessage(raw: string): CdpMessage | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const frame = value as Record<string, unknown>;
	if (typeof frame.id === "number") {
		const error = frame.error as { message?: unknown } | undefined;
		return {
			kind: "response",
			id: frame.id,
			...(frame.result === undefined ? {} : { result: frame.result }),
			...(error === undefined ? {} : { error: typeof error.message === "string" ? error.message : "cdp error" }),
		};
	}
	if (typeof frame.method !== "string") return undefined;
	return {
		kind: "event",
		method: frame.method,
		params: (frame.params ?? {}) as Record<string, unknown>,
		...(typeof frame.sessionId === "string" ? { sessionId: frame.sessionId } : {}),
	};
}

interface RemoteObject {
	value?: unknown;
	description?: string;
}

/** The page errors one CDP event stands for (none for a non-error event). */
export function pageErrorOf(message: CdpMessage): PageError | undefined {
	if (message.kind !== "event") return undefined;
	const { method, params } = message;
	if (method === "Runtime.consoleAPICalled" && params.type === "error") {
		const args = (params.args as RemoteObject[] | undefined) ?? [];
		return { source: "console", text: args.map((a) => String(a.value ?? a.description ?? "")).join(" ") };
	}
	if (method === "Runtime.exceptionThrown") {
		const details = (params.exceptionDetails ?? {}) as { text?: string; exception?: RemoteObject };
		return { source: "exception", text: details.exception?.description ?? details.text ?? "exception" };
	}
	if (method === "Log.entryAdded") {
		const entry = (params.entry ?? {}) as { level?: string; text?: string; url?: string };
		if (entry.level !== "error") return undefined;
		return { source: "log", text: `${entry.text ?? ""}${entry.url ? ` (${entry.url})` : ""}` };
	}
	if (method === "Network.responseReceived") {
		const response = (params.response ?? {}) as { status?: number; url?: string };
		if (typeof response.status === "number" && response.status >= 400) {
			return { source: "http", text: `HTTP ${response.status} ${response.url ?? ""}` };
		}
	}
	return undefined;
}

/** Whether a visit is clean: the page answered 2xx/3xx, nothing logged an error and every listed element exists. */
export function visitOk(visit: Visit): boolean {
	return visit.status !== null && visit.status < 400 && visit.errors.length === 0 && visit.missing.length === 0;
}

export function summarize(results: Visit[]): SmokeSummary {
	return {
		ok: results.length > 0 && results.every(visitOk),
		visits: results.length,
		errors: results.reduce((sum, visit) => sum + visit.errors.length, 0),
		missing: results.reduce((sum, visit) => sum + visit.missing.length, 0),
		screenshots: results.filter((visit) => visit.screenshot !== undefined).length,
		results,
	};
}

export function renderSummaryMarkdown(summary: SmokeSummary): string {
	const lines = [
		`### UI smoke: ${summary.ok ? "통과" : "실패"}`,
		"",
		`방문 ${summary.visits}회 · 오류 ${summary.errors}건 · 빠진 요소 ${summary.missing}건 · 스크린샷 ${summary.screenshots}장`,
		"",
		"| 경로 | 화면 | 상태 | 오류 | 빠진 요소 |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const visit of summary.results) {
		const mark = visitOk(visit) ? "통과" : "실패";
		lines.push(
			`| \`${visit.route}\` | ${visit.viewport} | ${visit.status ?? "-"} ${mark} | ${visit.errors.length} | ${visit.missing.length} |`,
		);
	}
	const findings = summary.results.filter((visit) => !visitOk(visit));
	if (findings.length > 0) {
		lines.push("", "#### 발견");
		for (const visit of findings) {
			for (const error of visit.errors) lines.push(`- \`${visit.route}\` (${visit.viewport}) ${error.source}: ${error.text}`);
			for (const selector of visit.missing) lines.push(`- \`${visit.route}\` (${visit.viewport}) 요소 없음: \`${selector}\``);
			if (visit.status === null || visit.status >= 400) {
				lines.push(`- \`${visit.route}\` (${visit.viewport}) 응답 상태 ${visit.status ?? "없음"}`);
			}
		}
	}
	return `${lines.join("\n")}\n`;
}

/** A CDP connection over one WebSocket; calls and event waits are bounded. */
class Cdp {
	#next = 1;
	readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	readonly #listeners = new Set<(message: CdpMessage) => void>();
	readonly #socket: WebSocket;

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", (event) => {
			const message = parseCdpMessage(String(event.data));
			if (message === undefined) return;
			if (message.kind === "response") {
				const waiter = this.#pending.get(message.id);
				this.#pending.delete(message.id);
				if (message.error !== undefined) waiter?.reject(new Error(message.error));
				else waiter?.resolve(message.result);
				return;
			}
			for (const listener of [...this.#listeners]) listener(message);
		});
		socket.addEventListener("close", () => {
			for (const waiter of this.#pending.values()) waiter.reject(new Error("CDP 연결이 닫혔습니다"));
			this.#pending.clear();
		});
	}

	static async connect(url: string): Promise<Cdp> {
		const socket = new WebSocket(url);
		const opened = Promise.withResolvers<void>();
		socket.addEventListener("open", () => opened.resolve());
		socket.addEventListener("error", () => opened.reject(new Error(`CDP 연결 실패: ${url}`)));
		await opened.promise;
		return new Cdp(socket);
	}

	send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
		const id = this.#next++;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`CDP ${method} 응답 시간 초과`));
		}, CDP_CALL_TIMEOUT_MS);
		this.#pending.set(id, {
			resolve: (value) => {
				clearTimeout(timer);
				resolve(value);
			},
			reject: (error) => {
				clearTimeout(timer);
				reject(error);
			},
		});
		this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
		return promise as Promise<T>;
	}

	on(listener: (message: CdpMessage) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Resolves true when a matching event arrives, false at the deadline. Register it before the call that causes the event. */
	waitFor(match: (message: CdpMessage) => boolean, timeoutMs: number): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const off = this.on((message) => {
			if (!match(message)) return;
			clearTimeout(timer);
			off();
			resolve(true);
		});
		const timer = setTimeout(() => {
			off();
			resolve(false);
		}, timeoutMs);
		return promise;
	}

	close(): void {
		this.#socket.close();
	}
}

interface Chrome {
	cdp: Cdp;
	stop(): Promise<void>;
}

async function launchChrome(binary: string): Promise<Chrome> {
	if (!existsSync(binary)) {
		throw new Error(`Chrome을 찾지 못했습니다: ${binary} (--chrome <경로> 또는 CHROME_BIN으로 지정하세요)`);
	}
	const profile = mkdtempSync(join(tmpdir(), "jabbu-ui-smoke-chrome-"));
	const child = spawn(
		binary,
		[
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-gpu",
			"--disable-extensions",
			...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
			"about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	const listening = Promise.withResolvers<string>();
	let stderrTail = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderrTail = (stderrTail + chunk.toString()).slice(-2000);
		const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrTail);
		if (match?.[1] !== undefined) listening.resolve(match[1]);
	});
	child.once("error", (error) => listening.reject(error));
	child.once("exit", (code) => listening.reject(new Error(`Chrome이 바로 종료했습니다(코드 ${code}): ${stderrTail}`)));
	const timer = setTimeout(
		() => listening.reject(new Error(`Chrome 디버그 포트가 ${CHROME_START_TIMEOUT_MS} ms 안에 열리지 않았습니다`)),
		CHROME_START_TIMEOUT_MS,
	);
	let cdp: Cdp | undefined;
	const stop = async (): Promise<void> => {
		cdp?.close();
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			const killer = setTimeout(() => child.kill("SIGKILL"), 5_000);
			await exited;
			clearTimeout(killer);
		}
		rmSync(profile, { recursive: true, force: true });
	};
	try {
		cdp = await Cdp.connect(await listening.promise);
	} catch (error) {
		await stop();
		throw error;
	} finally {
		clearTimeout(timer);
	}
	return { cdp, stop };
}

/** In-page wait (a MutationObserver, no polling) until every selector matches or `timeoutMs` passes. */
const waitForSelectorsExpression = (selectors: string[], timeoutMs: number): string => `new Promise((resolve) => {
	const selectors = ${JSON.stringify(selectors)};
	const done = () => selectors.every((selector) => document.querySelector(selector) !== null);
	if (done()) return resolve(true);
	const observer = new MutationObserver(() => { if (done()) { observer.disconnect(); resolve(true); } });
	observer.observe(document, { childList: true, subtree: true, attributes: true });
	setTimeout(() => { observer.disconnect(); resolve(done()); }, ${timeoutMs});
})`;

async function visitPage(
	cdp: Cdp,
	origin: string,
	route: SmokeRoute,
	path: string,
	viewport: Viewport,
	token: string | undefined,
	outDir: string,
): Promise<Visit> {
	const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
	const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
	const errors: PageError[] = [];
	let status: number | null = null;
	const target = `${origin}${path}`;
	const off = cdp.on((message) => {
		if (message.kind !== "event" || message.sessionId !== sessionId) return;
		const found = pageErrorOf(message);
		if (found !== undefined) errors.push(found);
		if (message.method === "Network.responseReceived" && message.params.type === "Document") {
			const response = message.params.response as { url?: string; status?: number };
			if (response.url === target) status = response.status ?? null;
		}
	});
	try {
		const call = <T = Record<string, unknown>>(method: string, params: object = {}) => cdp.send<T>(method, params, sessionId);
		await Promise.all([
			call("Page.enable"),
			call("Runtime.enable"),
			call("Log.enable"),
			call("DOM.enable"),
			call("Network.enable"),
			call("Page.setLifecycleEventsEnabled", { enabled: true }),
		]);
		await call("Emulation.setDeviceMetricsOverride", {
			width: viewport.width,
			height: viewport.height,
			deviceScaleFactor: 1,
			mobile: viewport.mobile,
		});
		if (token !== undefined) await call("Network.setExtraHTTPHeaders", { headers: { authorization: `Bearer ${token}` } });
		const loaded = cdp.waitFor(
			(m) => m.kind === "event" && m.sessionId === sessionId && m.method === "Page.loadEventFired",
			NAV_TIMEOUT_MS,
		);
		const navigated = await call<{ errorText?: string }>("Page.navigate", { url: target });
		if (navigated.errorText !== undefined) errors.push({ source: "http", text: `이동 실패: ${navigated.errorText}` });
		else if (!(await loaded)) errors.push({ source: "http", text: `load 이벤트가 ${NAV_TIMEOUT_MS} ms 안에 오지 않음` });
		await call("Runtime.evaluate", {
			expression: waitForSelectorsExpression(route.selectors, NAV_TIMEOUT_MS),
			awaitPromise: true,
		});
		// Let the page's first snapshot/stream requests finish so a late console error is counted; bounded, not an assertion.
		await cdp.waitFor(
			(m) => m.kind === "event" && m.sessionId === sessionId && m.method === "Page.lifecycleEvent" && m.params.name === "networkAlmostIdle",
			SETTLE_TIMEOUT_MS,
		);
		const { root } = await call<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
		const missing: string[] = [];
		for (const selector of route.selectors) {
			const { nodeId } = await call<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector });
			if (nodeId === 0) missing.push(selector);
		}
		const shot = await call<{ data: string }>("Page.captureScreenshot", { format: "png" });
		const slug = `${path === "/" ? "root" : path.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")}-${viewport.name}.png`;
		writeFileSync(join(outDir, slug), Buffer.from(shot.data, "base64"));
		return { route: route.path, kind: "page", viewport: viewport.name, status, errors, missing, screenshot: slug };
	} finally {
		off();
		await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
	}
}

async function visitApi(origin: string, route: SmokeRoute, token: string | undefined): Promise<Visit> {
	const errors: PageError[] = [];
	let status: number | null = null;
	try {
		const response = await fetch(`${origin}${route.path}`, {
			headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(NAV_TIMEOUT_MS),
		});
		status = response.status;
		await response.body?.cancel();
	} catch (error) {
		errors.push({ source: "http", text: error instanceof Error ? error.message : String(error) });
	}
	return { route: route.path, kind: "api", viewport: "-", status, errors, missing: [] };
}

interface Fixture {
	origin: string;
	token: string;
	/** `{conv}` and `{thread}` in feature-map paths. */
	placeholders: Record<string, string>;
	stop(): void;
}

/** A temp home with one seeded web conversation (a thread included) and the dashboard server on a random loopback port. */
function startFixture(): Fixture {
	const home = makeHome("jabbu-ui-smoke-home-");
	const stateDir = join(home.dir, "state");
	mkdirSync(stateDir, { mode: 0o700 });
	writeFileSync(join(stateDir, "web-local.token"), `${LOCAL_TOKEN}\n`, { mode: 0o600 });
	const config: JabbuConfig = {
		...home.config,
		channels: {
			...home.config.channels,
			web: { enabled: true, ownerEmails: ["owner@example.test"], accessTeamDomain: "team.example.test", accessAud: "aud-ui-smoke" },
		},
	};
	const store = openStore({ path: join(home.dir, "jabbu.db"), clock: { now: Date.now }, timezone: "Asia/Seoul", redact });
	const first = store.web.insert({ conversation: CONVERSATION, role: "owner", text: "UI smoke 첫 질문" });
	const thread = threadIdForMessage(first.id);
	store.web.insert({ conversation: CONVERSATION, role: "assistant", text: "UI smoke 답변\n\n- 목록 항목\n- `코드` 조각" });
	store.web.insert({ conversation: CONVERSATION, thread, role: "owner", text: "스레드 답글" });
	store.close();
	const web = webDashboardOptionsFor(home.dir, config.channels.web, callDaemon, config);
	const server = startDashboardServer({
		port: 0,
		hostname: "127.0.0.1",
		snapshot: snapshotReader({ homeDir: home.dir, config, callDaemon }),
		...(web === undefined ? {} : { web }),
	});
	return {
		origin: `http://127.0.0.1:${server.port}`,
		token: LOCAL_TOKEN,
		placeholders: { conv: CONVERSATION, thread },
		stop: () => {
			void server.stop(true);
			home.remove();
		},
	};
}

async function run(): Promise<SmokeSummary> {
	const { values } = parseArgs({
		options: { out: { type: "string" }, json: { type: "boolean" }, chrome: { type: "string" } },
	});
	const mapPath = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "feature-map.md");
	const routes = parseFeatureMap(readFileSync(mapPath, "utf8"));
	const outDir = values.out ?? mkdtempSync(join(tmpdir(), "jabbu-ui-smoke-out-"));
	mkdirSync(outDir, { recursive: true });
	const fixture = startFixture();
	let chrome: Chrome | undefined;
	try {
		chrome = await launchChrome(values.chrome ?? process.env.CHROME_BIN ?? "/usr/bin/google-chrome");
		const results: Visit[] = [];
		for (const route of routes) {
			const path = route.path.replace(/\{(\w+)\}/g, (_, key: string) => fixture.placeholders[key] ?? "");
			const token = route.auth === "token" ? fixture.token : undefined;
			if (route.kind === "api") {
				results.push(await visitApi(fixture.origin, { ...route, path }, token));
				continue;
			}
			for (const viewport of VIEWPORTS) {
				results.push(await visitPage(chrome.cdp, fixture.origin, route, path, viewport, token, outDir));
			}
		}
		const summary = summarize(results);
		writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, "\t")}\n`);
		const markdown = renderSummaryMarkdown(summary);
		writeFileSync(join(outDir, "summary.md"), markdown);
		process.stdout.write(values.json === true ? `${JSON.stringify(summary, null, "\t")}\n` : markdown);
		process.stderr.write(`스크린샷·요약: ${outDir}\n`);
		return summary;
	} finally {
		await chrome?.stop();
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
