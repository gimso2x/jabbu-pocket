import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderItemDetail, renderMonitorDetail } from "../src/dashboard/detail";
import { SCRIPT } from "../src/dashboard/html";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { readMonitorDetail } from "../src/dashboard/monitor-detail";
import { resolvePeers } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import { startDashboardServer } from "../src/dashboard/server";
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import type { MonitorInfo } from "../src/dashboard/snapshot-monitors";
import { openStore } from "../src/store/db";
import { localIso } from "../src/time";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

const tempDir = useTempDirs();

/** 2026-11-06 01:00 KST (a Friday). */
const NOW = Date.parse("2026-11-05T16:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A bot token shape `redact` masks, put together here so no token literal sits in the file. */
const TOKEN = ["xox", "b-", "1234567890-abcdefABCDEF"].join("");

/** The production instructions' opening and script sentences as the owner wrote them (2026-11-06). */
const MORNING_BRIEF =
	"아침 브리핑을 쓴다.\n1) `python3 /home/owner/.jabbu/scripts/morning-brief-collect.py`를 한 번만 실행한다.";
const LEDGER_SUMMARY =
	"전달 장부 요약을 올린다. `python3 /home/owner/.jabbu/scripts/ledger-summary.py`를 한 번 실행하고, 그 출력을 그대로 답한다.";
const cron = (schedule: string, timezone = "Asia/Seoul") => ({ kind: "cron", schedule, timezone });

let home: string;
beforeEach(() => {
	home = tempDir("jabbu-dash-monitors-");
	openStore({
		timezone: "Asia/Seoul",
		path: join(home, "jabbu.db"),
		clock: { now: () => NOW },
		redact: (text) => text,
	}).close();
});
interface Mon {
	id: string;
	name: string;
	trigger: unknown;
	instruction?: string;
	channel?: string;
	copyChannel?: string;
	model?: string;
	thinking?: string;
	deliver?: "turn" | "verbatim";
	procedureFiles?: string[];
}

interface Ev {
	slotAt: number;
	updatedAt: number;
	stage: string;
	attempts?: number;
	manual?: boolean;
	answer?: string;
	payload?: string;
	error?: string;
}

function insert(table: string, rows: Array<Record<string, string | number | null>>, dir = home): void {
	const db = new Database(join(dir, "jabbu.db"), { strict: true });
	for (const row of rows) {
		const keys = Object.keys(row);
		db.run(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => "?")})`, Object.values(row));
	}
	db.close();
}

function addMonitors(monitors: Mon[], dir = home): void {
	insert(
		"monitors",
		monitors.map((m, index) => ({
			id: m.id,
			name: m.name,
			trigger_json: JSON.stringify(m.trigger),
			instruction: m.instruction ?? `${m.name}을 한다.`,
			channel: m.channel ?? null,
			copy_channel: m.copyChannel ?? null,
			model: m.model ?? null,
			thinking: m.thinking ?? null,
			deliver: m.deliver ?? "turn",
			procedure_files: m.procedureFiles === undefined ? null : JSON.stringify(m.procedureFiles),
			cursor_at: NOW,
			created_at: NOW - 1_000 * (monitors.length - index),
			updated_at: NOW,
		})),
		dir,
	);
}

function addEvents(monitorId: string, events: Ev[]): void {
	insert(
		"monitor_events",
		events.map((e) => ({
			monitor_id: monitorId,
			slot_at: e.slotAt,
			stage: e.stage,
			payload: e.payload ?? null,
			attempts: e.attempts ?? 0,
			answer: e.answer ?? null,
			error: e.error ?? null,
			manual: e.manual ? 1 : 0,
			created_at: e.slotAt,
			updated_at: e.updatedAt,
		})),
	);
}

/** A home with only a database (and config channels): the monitors section is under test. */
function deps(): SnapshotDeps {
	return stubSnapshotDeps({
		homeDir: home,
		config: {
			channels: { discord: { logChannelId: "678901234567890123", escalationChannelId: "789012345678901234" } },
		},
		now: () => NOW,
	});
}

async function monitorsOf(): Promise<{ snapshot: DashboardSnapshot; items: MonitorInfo[]; json: string }> {
	const snapshot = await buildSnapshot(deps());
	if (!snapshot.monitors.ok) throw new Error(snapshot.monitors.error);
	return { snapshot, items: snapshot.monitors.items, json: JSON.stringify(snapshot) };
}

const byName = (items: MonitorInfo[], name: string): MonitorInfo => {
	const found = items.find((item) => item.name === name);
	if (found === undefined) throw new Error(`no monitor ${name}`);
	return found;
};

const monitorsHtml = (snapshot: DashboardSnapshot): string =>
	renderDashboardMain(snapshot, undefined, NOW, { view: "monitors" });

/** The `<a class="row …">` of one monitor in the monitors view. */
function rowHtml(html: string, id: string): string {
	const start = html.indexOf(`data-row="${id}"`);
	if (start < 0) throw new Error(`no row ${id}`);
	const from = html.lastIndexOf("<a ", start);
	return html.slice(from, html.indexOf("</a>", start) + 4);
}

const textOf = (html: string): string => html.replace(/<[^>]*>/g, "");

describe("dashboard monitors snapshot", () => {
	test("AC-1: cron in words in its time zone; at and script lines, and a stored webhook row as unsupported", async () => {
		addMonitors([
			{ id: "c1", name: "매일", trigger: cron("30 7 * * *") },
			{ id: "c2", name: "평일", trigger: cron("0 9 * * 1-5") },
			{ id: "c3", name: "요일", trigger: cron("0 9 * * 1,3") },
			{ id: "c4", name: "매시", trigger: cron("15 * * * *") },
			{ id: "c5", name: "분마다", trigger: cron("*/10 * * * *") },
			{ id: "c6", name: "그밖", trigger: cron("0 */6 * * *") },
			{ id: "c7", name: "UTC", trigger: cron("30 22 * * *", "UTC") },
			{ id: "a1", name: "한번", trigger: { kind: "at", at: "2026-11-07T00:30:00.000Z" } },
			{
				id: "s1",
				name: "조건",
				trigger: { kind: "script", command: ["/srv/scripts/check.sh", "--secret-arg"], intervalMs: 5 * MINUTE },
			},
			{ id: "w1", name: "훅", trigger: { kind: "webhook", id: "hook-id", token: "hook-token-value" } },
			{ id: "f1", name: "옛감시", trigger: { kind: "fswatch", root: "/srv/secret-parent/inbox" } }, // unsupported stored row
		]);
		const { items, json } = await monitorsOf();
		expect(Object.fromEntries(items.map((item) => [item.name, item.schedule]))).toEqual({
			매일: "매일 07:30",
			평일: "평일 09:00",
			요일: "매주 월·수 09:00",
			매시: "매시 15분",
			분마다: "10분마다",
			그밖: "cron 0 */6 * * *",
			UTC: "매일 22:30 (UTC)",
			한번: "한 번 · 11-07 09:30",
			조건: "조건 감시 · 5분마다",
			훅: "지원 안 함 (webhook)",
			옛감시: "지원 안 함 (fswatch)",
		});
		expect(byName(items, "매일").cron).toBe("30 7 * * * (Asia/Seoul)");
		expect(byName(items, "UTC").cron).toBe("30 22 * * * (UTC)");
		expect(byName(items, "한번").cron).toBeNull();
		// The script command and the webhook secret stay out of the snapshot.
		for (const leak of ["--secret-arg", "hook-token-value", "secret-parent"]) expect(json).not.toContain(leak);
	});

	test("AC-2: summary is the masked first sentence (80 chars); the rest and event bodies stay out", async () => {
		const longFirst = `${"가".repeat(90)}를 정리한다. TAIL-MARKER-AFTER-80 ${"나".repeat(40)}`;
		addMonitors([
			{ id: "long", name: "긴 지시", trigger: { kind: "at", at: "2026-11-07T00:00:00.000Z" }, instruction: longFirst },
			{
				id: "latin",
				name: "라틴",
				trigger: { kind: "at", at: "2026-11-07T00:00:00.000Z" },
				instruction: "README.md 의 내용을 본다. 다음 줄은 SECOND-SENTENCE-MARKER 를 담는다.",
			},
			{
				id: "token",
				name: "토큰",
				trigger: { kind: "at", at: "2026-11-07T00:00:00.000Z" },
				instruction: `토큰 ${TOKEN} 으로 v1.0 을 확인한다? 그 뒤 AFTER-QUESTION-MARKER`,
			},
		]);
		addEvents("long", [
			{
				slotAt: NOW - HOUR,
				updatedAt: NOW - HOUR + MINUTE,
				stage: "failed",
				answer: "ANSWER-MUST-NOT-LEAK",
				payload: "PAYLOAD-MUST-NOT-LEAK",
				error: "ERROR-MUST-NOT-LEAK",
			},
		]);
		const { items, json } = await monitorsOf();
		expect(longFirst.length).toBeGreaterThan(120);
		const long = byName(items, "긴 지시");
		expect(Array.from(long.summary)).toHaveLength(80);
		expect(long.summary).toBe(`${"가".repeat(79)}…`);
		expect(byName(items, "라틴").summary).toBe("README.md 의 내용을 본다.");
		expect(byName(items, "토큰").summary).toBe("토큰 [REDACTED] 으로 v1.0 을 확인한다?");
		for (const leak of [
			longFirst.slice(80),
			"TAIL-MARKER-AFTER-80",
			"SECOND-SENTENCE-MARKER",
			"AFTER-QUESTION-MARKER",
			TOKEN,
			"ANSWER-MUST-NOT-LEAK",
			"PAYLOAD-MUST-NOT-LEAK",
			"ERROR-MUST-NOT-LEAK",
		]) {
			expect(json).not.toContain(leak);
		}
	});

	test("the Discord log and escalation channels get their own names", async () => {
		addMonitors([
			{
				id: "discord",
				name: "디스코드",
				trigger: cron("0 23 * * *"),
				channel: "678901234567890123",
				copyChannel: "789012345678901234",
			},
		]);
		const { items } = await monitorsOf();
		expect(items.map((item) => [item.destination, item.copyTo])).toEqual([["로그 채널", "에스컬레이션 채널"]]);
	});

	test("AC-3: next-fire order, destination and copy names, bare file names", async () => {
		addMonitors([
			{
				id: "late",
				name: "늦게",
				trigger: cron("0 23 * * *"),
				channel: "890123456789012345",
				copyChannel: "678901234567890123",
				procedureFiles: ["procedures/owner-distill.md", "/srv/elsewhere/scripts/a.md"],
				instruction: "절차를 따른다. `bash ~/.jabbu/scripts/check-disk.sh`와 run.ts 를 본다.",
			},
			{ id: "hook", name: "훅", trigger: { kind: "webhook", id: "h", token: "t" }, channel: "789012345678901234" },
			{ id: "early", name: "아침 브리핑", trigger: cron("0 2 * * *"), instruction: MORNING_BRIEF },
			{
				id: "mid",
				name: "전달 장부 요약",
				trigger: { kind: "at", at: "2026-11-05T18:00:00.000Z" },
				channel: "678901234567890123",
				copyChannel: "789012345678901234",
				instruction: LEDGER_SUMMARY,
			},
		]);
		const { snapshot, items, json } = await monitorsOf();
		expect(items.map((item) => [item.id, item.nextFireAt])).toEqual([
			["early", "2026-11-06T02:00:00+09:00"],
			["mid", "2026-11-06T03:00:00+09:00"],
			["late", "2026-11-06T23:00:00+09:00"],
			["hook", null],
		]);
		expect(items.map((item) => [item.destination, item.copyTo])).toEqual([
			["오너 DM", null],
			["로그 채널", "에스컬레이션 채널"],
			["채널 890123456789012345", "로그 채널"],
			["에스컬레이션 채널", null],
		]);
		expect(byName(items, "아침 브리핑").files).toEqual([{ kind: "script", name: "morning-brief-collect.py" }]);
		expect(byName(items, "전달 장부 요약").files).toEqual([{ kind: "script", name: "ledger-summary.py" }]);
		expect(byName(items, "늦게").files).toEqual([
			{ kind: "procedure", name: "owner-distill.md" },
			{ kind: "procedure", name: "a.md" },
			{ kind: "script", name: "check-disk.sh" },
			{ kind: "script", name: "run.ts" },
		]);
		for (const item of items) for (const file of item.files) expect(file.name).not.toContain("/");
		for (const leak of ["/home/owner/.jabbu/scripts", "/srv/elsewhere", "procedures/owner-distill.md"]) {
			expect(json).not.toContain(leak);
		}
		const html = monitorsHtml(snapshot);
		expect(rowHtml(html, "late")).toContain("+ 사본 로그 채널");
		expect(rowHtml(html, "mid")).toContain("+ 사본 에스컬레이션 채널");
		expect(rowHtml(html, "early")).not.toContain("+ 사본");
	});

	test("AC-4: last 7 events oldest first; lastRun duration and attempts; 지연 포함", async () => {
		addMonitors([
			{ id: "mon", name: "재시도", trigger: cron("55 23 * * *") },
			{ id: "run", name: "도는 중", trigger: cron("0 1 * * *") },
			{ id: "wait", name: "대기 중", trigger: cron("0 1 * * *") },
			{ id: "skew", name: "시계", trigger: cron("0 1 * * *") },
		]);
		const day = 24 * HOUR;
		const stages = "failed delivered no_report delivered skipped failed_no_retry no_report authored".split(" ");
		const events: Ev[] = stages.map((stage, index) => ({
			slotAt: NOW - (9 - index) * day,
			updatedAt: NOW - (9 - index) * day + 5 * MINUTE,
			stage,
			manual: index === 6,
		}));
		// The last one: three retries, the 23:55 slot delivered the next morning.
		events.push({ slotAt: NOW - 7 * HOUR, updatedAt: NOW - 45 * MINUTE, stage: "delivered", attempts: 3 });
		addEvents("mon", events);
		addEvents("run", [{ slotAt: NOW - 5 * MINUTE, updatedAt: NOW - 4 * MINUTE, stage: "dispatched", attempts: 1 }]);
		addEvents("wait", [{ slotAt: NOW - MINUTE, updatedAt: NOW - MINUTE, stage: "admitted" }]);
		addEvents("skew", [{ slotAt: NOW, updatedAt: NOW - 1_000, stage: "no_report", manual: true }]);
		const { snapshot, items } = await monitorsOf();
		const mon = byName(items, "재시도");
		expect(mon.recent).toEqual(
			events
				.slice(2)
				.map((e) => ({ stage: e.stage, manual: e.manual === true, at: localIso(e.updatedAt, "Asia/Seoul") })),
		);
		expect(mon.lastRun).toEqual({
			stage: "delivered",
			at: localIso(NOW - 45 * MINUTE, "Asia/Seoul"),
			slotAt: localIso(NOW - 7 * HOUR, "Asia/Seoul"),
			durationMs: 6 * HOUR + 15 * MINUTE,
			attempts: 3,
			manual: false,
		});
		expect(byName(items, "도는 중").lastRun).toMatchObject({ stage: "dispatched", durationMs: null, attempts: 1 });
		expect(byName(items, "대기 중").lastRun).toMatchObject({ stage: "admitted", durationMs: null, attempts: 0 });
		expect(byName(items, "시계").lastRun).toMatchObject({ stage: "no_report", durationMs: 0, manual: true });
		const html = monitorsHtml(snapshot);
		const retried = textOf(rowHtml(html, "mon"));
		expect(retried).toContain("재시도 3회");
		expect(retried).toContain("지연 포함 6시간 15분");
		expect(textOf(rowHtml(html, "run"))).toContain("진행 중 · 시작 후 5분");
		expect(textOf(rowHtml(html, "skew"))).not.toContain("재시도");
	});
});

describe("dashboard monitors view", () => {
	test("AC-5: rows show summary, schedule, destination; 조용히 끝남, 수동, labelled dots", async () => {
		addMonitors([
			{
				id: "quiet",
				name: "관찰지 증류",
				trigger: cron("40 23 * * *"),
				instruction: "오너 관찰지를 증류한다. 큰 변화가 없으면 정확히 [SILENT] 한 줄로만 답한다.",
				model: "anthropic/claude-sonnet-5-5",
				procedureFiles: ["procedures/owner-distill.md"],
			},
			{
				id: "greet",
				name: "아침 인사",
				trigger: cron("30 7 * * *"),
				instruction: "오너에게 아침 인사를 한다. 절차를 따른다.",
				channel: "678901234567890123",
			},
			{ id: "busy", name: "수동 잦음", trigger: cron("0 9 * * *") },
			// A verbatim monitor runs no turn: its stored model is not shown.
			{
				id: "wiki",
				name: "스크립트 직행",
				trigger: { ...cron("10 0 * * *"), command: ["/srv/scripts/wiki.sh"] },
				model: "zai/glm-5.3-flash",
				deliver: "verbatim",
			},
		]);
		// The one scheduled run sits behind 8 manual ones, outside the 7 recent dots.
		addEvents("busy", [
			{ slotAt: NOW - 30 * HOUR, updatedAt: NOW - 30 * HOUR + MINUTE, stage: "delivered" },
			...Array.from({ length: 8 }, (_, i) => ({
				slotAt: NOW - (9 - i) * HOUR,
				updatedAt: NOW - (9 - i) * HOUR + MINUTE,
				stage: "delivered",
				manual: true,
			})),
		]);
		addEvents("quiet", [
			{ slotAt: NOW - 26 * HOUR, updatedAt: NOW - 26 * HOUR + MINUTE, stage: "no_report" },
			{ slotAt: NOW - 2 * HOUR, updatedAt: NOW - 2 * HOUR + 30_000, stage: "no_report" },
		]);
		addEvents("greet", [
			{ slotAt: NOW - 15 * HOUR, updatedAt: NOW - 15 * HOUR + 59_000, stage: "delivered", manual: true },
		]);
		const { snapshot } = await monitorsOf();
		const html = monitorsHtml(snapshot);
		const quiet = rowHtml(html, "quiet");
		const words = {
			quiet: [
				"오너 관찰지를 증류한다.",
				"매일 23:40",
				"→ 오너 DM",
				"claude-sonnet-5-5",
				"절차 owner-distill.md",
				"보고 없음",
			],
			greet: ["오너에게 아침 인사를 한다.", "매일 07:30", "→ 로그 채널", "기본 모델", "수동", "정기 실행 아직 없음"],
		};
		for (const [id, list] of Object.entries(words))
			for (const word of list) expect(textOf(rowHtml(html, id))).toContain(word);
		const greet = rowHtml(html, "greet");
		const busy = textOf(rowHtml(html, "busy"));
		expect(busy).toContain("수동");
		expect(busy).not.toContain("정기 실행 아직 없음");
		const wiki = textOf(rowHtml(html, "wiki"));
		expect(wiki).toContain("턴 없음");
		expect(wiki).not.toContain("glm-5.3-flash");
		expect(textOf(html)).not.toContain("no_report");
		for (const row of [quiet, greet]) {
			const dots = row.match(/<span class="mon-dot[ "][^>]*>/g) ?? [];
			expect(dots).toHaveLength(7);
			for (const dot of dots) expect(dot).toMatch(/aria-label="[^"]+"/);
		}
		expect(quiet).toContain(
			`aria-label="${localIso(NOW - 2 * HOUR + 30_000, "Asia/Seoul")
				.slice(5, 16)
				.replace("T", " ")} 보고 없음"`,
		);
		expect(greet).toMatch(/aria-label="[^"]*전달 · 수동"/);
	});

	test("AC-6: api/monitor/detail: masked instruction, procedure heads, last 10 runs, errors", async () => {
		const workspaceDir = join(home, "workspace");
		const scriptsRoot = join(home, "scripts");
		mkdirSync(join(workspaceDir, "procedures"), { recursive: true });
		mkdirSync(scriptsRoot);
		writeFileSync(join(workspaceDir, "procedures", "guide.md"), `# 절차\n토큰 ${TOKEN}\n${"나".repeat(2500)}`);
		const instruction = `점검한다. 토큰 ${TOKEN}\n둘째 줄 ${"다".repeat(5000)}`;
		addMonitors([
			{
				id: "mon-a",
				name: "점검",
				trigger: cron("0 9 * * *"),
				instruction,
				procedureFiles: ["procedures/guide.md", "procedures/missing.md"],
			},
		]);
		const events: Ev[] = Array.from({ length: 12 }, (_, index) => ({
			slotAt: NOW - (12 - index) * HOUR,
			updatedAt: NOW - (12 - index) * HOUR + 2 * MINUTE,
			stage: index === 11 ? "failed" : "delivered",
			attempts: index === 11 ? 2 : 0,
			manual: index === 10,
			answer: `ANSWER-LEAK-${index}`,
			payload: `PAYLOAD-LEAK-${index}`,
			...(index === 11 ? { error: `boom ${TOKEN} ${"x".repeat(200)}\nsecond line` } : {}),
		}));
		addEvents("mon-a", events);
		const roots = { workspaceDir, scriptsRoot, timezone: "Asia/Seoul" };
		const detail = readMonitorDetail(home, roots, "mon-a");
		if (!detail.ok) throw new Error(detail.error);
		expect(detail.instruction.startsWith("점검한다. 토큰 [REDACTED]\n둘째 줄 ")).toBe(true);
		expect(Array.from(detail.instruction)).toHaveLength(4000);
		expect(detail.instruction.endsWith("…")).toBe(true);
		expect(detail.procedures).toHaveLength(2);
		const guide = detail.procedures[0];
		if (guide === undefined || !("text" in guide)) throw new Error("guide.md was not read");
		expect(guide).toMatchObject({ name: "guide.md", truncated: true });
		expect(guide.text.startsWith("# 절차\n토큰 [REDACTED]\n")).toBe(true);
		expect(Array.from(guide.text)).toHaveLength(2000);
		expect(detail.procedures[1]).toEqual({ name: "missing.md", error: "unreadable" });
		expect(detail.runs).toHaveLength(10);
		expect(detail.runs[0]).toEqual({
			slotAt: localIso(NOW - HOUR, "Asia/Seoul"),
			at: localIso(NOW - HOUR + 2 * MINUTE, "Asia/Seoul"),
			stage: "failed",
			manual: false,
			attempts: 2,
			durationMs: 2 * MINUTE,
			error: `boom [REDACTED] ${"x".repeat(200)}`.slice(0, 160),
		});
		expect(detail.runs[1]).toMatchObject({ manual: true, error: null });
		expect(detail.runs.map((run) => run.slotAt)).toEqual(
			events
				.slice(2)
				.reverse()
				.map((e) => localIso(e.slotAt, "Asia/Seoul")),
		);
		const json = JSON.stringify(detail);
		for (const leak of [TOKEN, "ANSWER-LEAK", "PAYLOAD-LEAK", "second line", join(workspaceDir, "procedures")]) {
			expect(json).not.toContain(leak);
		}

		const { snapshot } = await monitorsOf();
		const errors: unknown[] = [];
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => snapshot,
			monitorDetail: (id) => {
				if (id === "explode") throw new Error("boom");
				return readMonitorDetail(id === "no-db" ? join(home, "absent") : home, roots, id);
			},
			onError: (error) => errors.push(error),
		});
		const bare = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: async () => snapshot });
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const get = async (path: string, init?: RequestInit) => {
				const response = await fetch(`${base}${path}`, init);
				return { status: response.status, body: await response.text() };
			};
			const ok = await get("/api/monitor/detail?id=mon-a");
			expect(ok.status).toBe(200);
			expect(JSON.parse(ok.body)).toEqual(JSON.parse(JSON.stringify(detail)));
			for (const leak of ["ANSWER-LEAK", "PAYLOAD-LEAK", TOKEN]) expect(ok.body).not.toContain(leak);
			expect((await get("/task/api/monitor/detail?id=mon-a")).status).toBe(200);
			for (const [id, status, error] of [
				["", 400, "invalid_id"],
				["nope", 404, "unknown_monitor"],
				["no-db", 404, "no_database"],
				["explode", 500, "monitor_detail_failed"],
			] as const) {
				expect(await get(`/api/monitor/detail?id=${id}`)).toEqual({ status, body: JSON.stringify({ error }) });
			}
			expect(errors).toHaveLength(1);
			expect((await get("/api/monitor/detail?id=mon-a", { method: "POST" })).status).toBe(405);
			const disabled = await fetch(`http://127.0.0.1:${bare.port}/api/monitor/detail?id=mon-a`);
			expect(disabled.status).toBe(404);
			expect(await disabled.text()).toBe('{"error":"monitor_detail_disabled"}');
		} finally {
			server.stop(true);
			bare.stop(true);
		}

		// The row links by id; an old link by name opens the same panel.
		const html = monitorsHtml(snapshot);
		expect(rowHtml(html, "mon-a")).toContain('href="?view=monitors&amp;item=mon-a"');
		const byId = renderItemDetail(snapshot, "monitors", "mon-a");
		expect(byId).toContain("점검");
		expect(byId).toContain("하는 일");
		expect(renderItemDetail(snapshot, "monitors", "점검")).toBe(byId);
		const filled = renderItemDetail(snapshot, "monitors", "mon-a", renderMonitorDetail(detail));
		expect(filled).toContain("토큰 [REDACTED]");
		expect(filled).toContain("guide.md");
		expect(filled).toContain("지연 포함");
		expect(filled).toContain("재시도 2회");
	});

	test("a procedure file past the 64KiB head is never read whole: content past the head stays out", async () => {
		const workspaceDir = join(home, "workspace");
		mkdirSync(join(workspaceDir, "procedures"), { recursive: true });
		// 32 PEM blocks of exactly 2048 bytes fill the 64KiB head; each masks to [REDACTED], so the visible tail
		// past the head only shows if the whole file is read.
		const block = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(1993)}\n-----END PRIVATE KEY-----\n`;
		expect(Buffer.byteLength(block)).toBe(2048);
		writeFileSync(join(workspaceDir, "procedures", "big.md"), `${block.repeat(32)}\nTAIL-MARKER-12345\n`);
		addMonitors([
			{
				id: "big",
				name: "큼",
				trigger: cron("0 9 * * *"),
				instruction: "점검한다.",
				procedureFiles: ["procedures/big.md"],
			},
		]);
		const detail = readMonitorDetail(
			home,
			{ workspaceDir, scriptsRoot: join(home, "scripts"), timezone: "Asia/Seoul" },
			"big",
		);
		if (!detail.ok) throw new Error(detail.error);
		expect(detail.procedures).toHaveLength(1);
		const proc = detail.procedures[0];
		if (proc === undefined || !("text" in proc)) throw new Error("big.md was not read");
		expect(proc.text).toBe("[REDACTED]\n".repeat(32));
		expect(proc.truncated).toBe(false);
		expect(JSON.stringify(detail)).not.toContain("TAIL-MARKER-12345");
	});

	test("AC-7: a <script> in the instruction or a procedure file stays text", async () => {
		const workspaceDir = join(home, "workspace");
		mkdirSync(join(workspaceDir, "procedures"), { recursive: true });
		writeFileSync(join(workspaceDir, "procedures", "x.md"), "<script>alert(2)</script> 절차");
		addMonitors([
			{
				id: "xss",
				name: "<img src=x onerror=alert(3)>",
				trigger: cron("0 9 * * *"),
				instruction: "<script>alert(1)</script> 를 본다. 다음",
				procedureFiles: ["procedures/x.md"],
			},
		]);
		addEvents("xss", [
			{ slotAt: NOW - HOUR, updatedAt: NOW - HOUR, stage: "failed", error: "<script>alert(4)</script>" },
		]);
		const { snapshot, items } = await monitorsOf();
		expect(byName(items, "<img src=x onerror=alert(3)>").summary).toBe("<script>alert(1)</script> 를 본다.");
		const detail = readMonitorDetail(
			home,
			{ workspaceDir, scriptsRoot: join(home, "scripts"), timezone: "Asia/Seoul" },
			"xss",
		);
		if (!detail.ok) throw new Error(detail.error);
		const loading = renderItemDetail(snapshot, "monitors", "xss");
		expect(loading).not.toContain("<script");
		expect(loading).toContain("&lt;img src=x onerror=alert(3)&gt;");
		for (const html of [
			monitorsHtml(snapshot),
			renderItemDetail(snapshot, "monitors", "xss", renderMonitorDetail(detail)),
		]) {
			expect(html).not.toContain("<script");
			expect(html).not.toContain("<img");
			expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		}
		const loaded = renderMonitorDetail(detail);
		expect(loaded).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
		expect(loaded).toContain("&lt;script&gt;alert(4)&lt;/script&gt;");
	});

	test("AC-8: 30-day outcome counts and median, fail streak and running flag; the list's summary line, badges, search and panel", async () => {
		addMonitors([
			{ id: "bad", name: "실패 잦음", trigger: cron("0 1 * * *") },
			{ id: "run", name: "도는 중", trigger: cron("0 1 * * *") },
			{ id: "ok", name: "잘 돎", trigger: cron("30 7 * * *"), model: "zai/glm-5.3" },
		]);
		const day = 24 * HOUR;
		const ended = (ago: number, stage: string, took: number, manual = false): Ev => ({
			slotAt: NOW - ago,
			updatedAt: NOW - ago + took,
			stage,
			manual,
		});
		addEvents("bad", [
			ended(40 * day, "delivered", MINUTE),
			ended(3 * day, "delivered", 5 * MINUTE),
			ended(2 * day, "failed", MINUTE),
			ended(day, "failed_no_retry", MINUTE),
		]);
		addEvents("run", [{ slotAt: NOW - 5 * MINUTE, updatedAt: NOW - 4 * MINUTE, stage: "dispatched" }]);
		addEvents("ok", [
			ended(4 * day, "skipped", 0),
			ended(3 * day, "delivered", 2 * MINUTE),
			ended(2 * day, "delivered", 30 * MINUTE, true),
			ended(day, "no_report", 4 * MINUTE),
		]);
		const { snapshot, items } = await monitorsOf();
		expect(byName(items, "실패 잦음")).toMatchObject({
			originKey: "monitor/bad",
			running: false,
			failStreak: 2,
			// The 40-day-old run is outside the window.
			stats: { days: 30, delivered: 1, quiet: 0, failed: 2, skipped: 0, medianMs: 5 * MINUTE },
		});
		expect(byName(items, "도는 중")).toMatchObject({
			running: true,
			failStreak: 0,
			stats: { days: 30, delivered: 0, quiet: 0, failed: 0, skipped: 0, medianMs: null },
		});
		// The median leaves the manual run and the skipped slot out.
		expect(byName(items, "잘 돎")).toMatchObject({
			running: false,
			failStreak: 0,
			stats: { days: 30, delivered: 2, quiet: 1, failed: 0, skipped: 1, medianMs: 3 * MINUTE },
		});

		const html = monitorsHtml(snapshot);
		const lead = /<p class="list-lead">(.*?)<\/p>/.exec(html)?.[1] ?? "";
		expect(lead).toContain('<span class="is-danger">실패 2</span>');
		for (const word of ["오늘 남은 실행 1", "최근 30일 전달 3", "보고 없음 1", "건너뜀 1", "지금 실행 중 있음"]) {
			expect(textOf(lead)).toContain(word);
		}
		expect(textOf(rowHtml(html, "bad"))).toContain("연속 실패 2회");
		expect(textOf(rowHtml(html, "run"))).toContain("실행 중");
		expect(rowHtml(html, "ok")).not.toContain('class="badges"');
		expect(html).toMatch(/data-view="monitors"[^>]*><span>모니터<\/span><span class="nav-count is-warn">3</);
		const found = renderDashboardMain(snapshot, undefined, NOW, { view: "monitors", q: "glm-5.3" });
		expect(found).toContain('data-row="ok"');
		expect(found).not.toContain('data-row="bad"');

		const panel = renderItemDetail(snapshot, "monitors", "bad");
		expect(panel).toContain("<dt>상태</dt><dd>연속 실패 2회 · 열린 인시던트 없음</dd>");
		expect(panel).toContain("<dt>최근 30일</dt><dd>전달 1 · 보고 없음 0 · 실패 2 · 정기 실행 중앙값 5분 0초</dd>");
		// No conversation on the turn board yet: no link to it.
		expect(panel).not.toContain("이 모니터의 대화 보기");
		expect(renderItemDetail(snapshot, "monitors", "run")).toContain(
			"<dt>상태</dt><dd>실행 중 · 열린 인시던트 없음</dd>",
		);

		// Once the monitor's run is a conversation on the turn board, the panel links to it.
		insert("origins", [
			{ origin_key: "monitor/bad", epoch: 1, session_dir: join(home, "sessions", "bad"), updated_at: NOW },
		]);
		insert("inbound", [
			{
				platform_message_id: "m0",
				origin_key: "monitor/bad",
				epoch: 1,
				text_ref: "실패 잦음",
				state: "answered",
				created_at: NOW - day,
				thread_ref: "678901234567890123:-",
				op_ref: "op0",
			},
		]);
		const linked = renderItemDetail((await monitorsOf()).snapshot, "monitors", "bad");
		expect(linked).toContain('href="?view=turns&amp;item=monitor%2Fbad">이 모니터의 대화 보기</a>');
	});
});

describe("dashboard peer monitors", () => {
	let peer: string;
	beforeEach(() => {
		peer = tempDir("jabbu-dash-peer-");
		openStore({
			timezone: "Asia/Seoul",
			path: join(peer, "jabbu.db"),
			clock: { now: () => NOW },
			redact: (text) => text,
		}).close();
	});
	const peerDeps = (
		peers = resolvePeers({ port: 1, peerHomes: [{ name: "bot-b", home: peer }] }, "Asia/Seoul"),
	): SnapshotDeps => ({
		...deps(),
		peers,
	});
	const peerSnapshot = async (peers?: ReturnType<typeof resolvePeers>) => {
		const snapshot = await buildSnapshot(peerDeps(peers));
		if (!snapshot.monitors.ok) throw new Error(snapshot.monitors.error);
		return { snapshot, monitors: snapshot.monitors };
	};

	test("AC-1/AC-2/AC-7: peer monitors join the list with install, prefixed name and id; no peers = no install key", async () => {
		addMonitors([{ id: "same", name: "bot-a 일", trigger: cron("0 9 * * *"), channel: "678901234567890123" }]);
		addMonitors(
			[{ id: "same", name: "후속 장부 정리", trigger: cron("0 10 * * *"), channel: "678901234567890123" }],
			peer,
		);
		const { monitors } = await peerSnapshot();
		expect(monitors.items.map((item) => item.id).sort()).toEqual(["bot-b:same", "same"]);
		const own = monitors.items.find((item) => item.id === "same");
		const theirs = monitors.items.find((item) => item.id === "bot-b:same");
		expect(own).toBeDefined();
		expect("install" in (own as MonitorInfo)).toBe(false);
		expect(own?.originKey).toBe("monitor/same");
		expect(theirs).toMatchObject({
			install: "bot-b",
			name: "bot-b · 후속 장부 정리",
			originKey: null,
			destination: "채널 678901234567890123",
		});
		expect(own?.destination).toBe("로그 채널");
		// The peer has no config.json: its reason is listed, and the monitors stay.
		expect(monitors.peerErrors).toEqual([{ install: "bot-b", error: "config.json이 없음" }]);

		const plain = await monitorsOf();
		expect(plain.items.map((item) => item.id)).toEqual(["same"]);
		expect("peerErrors" in plain.snapshot.monitors).toBe(false);
		expect(plain.json).not.toContain('"install"');
	});

	test("AC-3: a missing or broken peer db leaves the own monitors and one peerErrors line; none without errors", async () => {
		addMonitors([{ id: "own", name: "bot-a 일", trigger: cron("0 9 * * *") }]);
		writeFileSync(join(peer, "config.json"), "{}");
		rmSync(join(peer, "jabbu.db"));
		const missing = await peerSnapshot([
			{ name: "bot-b", home: peer, workspaceDir: join(peer, "workspace"), timezone: "Asia/Seoul" },
		]);
		expect(missing.monitors.items.map((item) => item.id)).toEqual(["own"]);
		expect(missing.monitors.peerErrors).toEqual([{ install: "bot-b", error: "jabbu.db가 없음" }]);
		writeFileSync(join(peer, "jabbu.db"), "not a database".repeat(50));
		const broken = await peerSnapshot([
			{ name: "bot-b", home: peer, workspaceDir: join(peer, "workspace"), timezone: "Asia/Seoul" },
		]);
		expect(broken.monitors.items.map((item) => item.id)).toEqual(["own"]);
		expect(broken.monitors.peerErrors).toHaveLength(1);
		expect(broken.monitors.peerErrors?.[0]?.error.includes("\n")).toBe(false);
		rmSync(join(peer, "jabbu.db"));
		openStore({
			timezone: "Asia/Seoul",
			path: join(peer, "jabbu.db"),
			clock: { now: () => NOW },
			redact: (t) => t,
		}).close();
		const fine = await peerSnapshot([
			{ name: "bot-b", home: peer, workspaceDir: join(peer, "workspace"), timezone: "Asia/Seoul" },
		]);
		expect("peerErrors" in fine.monitors).toBe(false);
	});

	test("AC-4/AC-7: detail of <install>:<id> reads the peer db, workspace and zone; unknown install is unknown_monitor", () => {
		mkdirSync(join(peer, "workspace", "procedures"), { recursive: true });
		writeFileSync(join(peer, "workspace", "procedures", "p.md"), "# bot-b 절차");
		addMonitors([{ id: "m1", name: "후속", trigger: cron("0 9 * * *"), procedureFiles: ["procedures/p.md"] }], peer);
		insert(
			"monitor_events",
			[
				{
					monitor_id: "m1",
					slot_at: NOW,
					stage: "delivered",
					attempts: 0,
					manual: 0,
					created_at: NOW,
					updated_at: NOW,
				},
			],
			peer,
		);
		const peers = resolvePeers({ port: 1, peerHomes: [{ name: "bot-b", home: peer }] }, "Asia/Seoul");
		const roots = { workspaceDir: undefined, scriptsRoot: join(home, "scripts"), timezone: "UTC" };
		const detail = readMonitorDetail(home, roots, "bot-b:m1", peers);
		if (!detail.ok) throw new Error(detail.error);
		expect(detail.procedures).toEqual([{ name: "p.md", text: "# bot-b 절차", truncated: false }]);
		// The peer's zone (the dashboard's, as it has no config), not the caller's roots zone.
		expect(detail.runs[0]?.slotAt).toBe(localIso(NOW, "Asia/Seoul"));
		expect(readMonitorDetail(home, roots, "bot-c:m1", peers)).toEqual({ ok: false, error: "unknown_monitor" });
		expect(readMonitorDetail(home, roots, "bot-b:nope", peers)).toEqual({ ok: false, error: "unknown_monitor" });
		expect(readMonitorDetail(home, roots, "m1", peers)).toEqual({ ok: false, error: "unknown_monitor" });
	});

	test("AC-6: the peer row shows the install and no conversation link; the own row keeps its link", async () => {
		addMonitors([{ id: "same", name: "bot-a 일", trigger: cron("0 9 * * *") }]);
		addMonitors([{ id: "same", name: "후속 장부 정리", trigger: cron("0 10 * * *") }], peer);
		insert("origins", [
			{ origin_key: "monitor/same", epoch: 1, session_dir: join(home, "sessions", "same"), updated_at: NOW },
		]);
		insert("inbound", [
			{
				platform_message_id: "m0",
				origin_key: "monitor/same",
				epoch: 1,
				text_ref: "실행",
				state: "answered",
				created_at: NOW - HOUR,
				thread_ref: "678901234567890123:-",
				op_ref: "op0",
			},
		]);
		const { snapshot } = await peerSnapshot();
		const list = monitorsHtml(snapshot);
		expect(textOf(rowHtml(list, "bot-b:same"))).toContain("bot-b · 후속 장부 정리");
		expect(textOf(list)).toContain("bot-b 모니터를 읽지 못함(config.json이 없음)");
		expect(renderItemDetail(snapshot, "monitors", "same")).toContain("이 모니터의 대화 보기");
		expect(renderItemDetail(snapshot, "monitors", "bot-b:same")).not.toContain("이 모니터의 대화 보기");
		expect(renderDashboardMain(snapshot, undefined, NOW, { view: "system" })).toContain("(+다른 봇 1)");
	});

	test("the server answers 404 for an unknown install", async () => {
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => buildSnapshot(deps()),
			monitorDetail: (id) =>
				readMonitorDetail(home, { workspaceDir: undefined, scriptsRoot: home, timezone: "Asia/Seoul" }, id),
		});
		try {
			const response = await fetch(
				`http://127.0.0.1:${server.port}/api/monitor/detail?id=${encodeURIComponent("bot-c:x")}`,
			);
			expect(response.status).toBe(404);
		} finally {
			server.stop(true);
		}
	});

	test("UX-001: page SCRIPT evaluates monitor renderItemDetail without monitorModelDetail ReferenceError", async () => {
		addMonitors([
			{
				id: "m1",
				name: "정기 점검",
				trigger: cron("0 9 * * *"),
				model: "openai-codex/gpt-5.4",
				thinking: "medium",
			},
		]);
		const snapshot = await buildSnapshot(deps());
		const clientDetail = new Function("document", "setInterval", `${SCRIPT}\nreturn renderItemDetail;`)(
			{ getElementById: () => ({}) },
			() => 0,
		) as typeof renderItemDetail;
		const html = clientDetail(snapshot, "monitors", "m1");
		expect(html).toContain("정기 점검");
		expect(html).toContain("openai-codex/gpt-5.4 · thinking medium");
	});
});

describe("dashboard monitor checkError", () => {
	test("lastCheckError populates masked checkError, renders danger badge with title, and increments troubled count", async () => {
		addMonitors([
			{
				id: "err-1",
				name: "단발오류",
				trigger: { kind: "script", command: ["/srv/scripts/watch1.sh"], intervalMs: 5 * MINUTE },
			},
			{
				id: "err-3",
				name: "연속오류",
				trigger: { kind: "script", command: ["/srv/scripts/watch2.sh"], intervalMs: 5 * MINUTE },
			},
			{
				id: "ok-1",
				name: "정상감시",
				trigger: { kind: "script", command: ["/srv/scripts/watch3.sh"], intervalMs: 5 * MINUTE },
			},
		]);
		const db = new Database(join(home, "jabbu.db"), { strict: true });
		db.run("UPDATE monitors SET last_check_error = ?, last_check_error_at = ?, check_error_streak = ? WHERE id = ?", [
			`watch start failed: cannot be read: /home/private/dir and ~/secret/key token=${TOKEN}\nsecond line ignored`,
			NOW - MINUTE,
			1,
			"err-1",
		]);
		db.run("UPDATE monitors SET last_check_error = ?, last_check_error_at = ?, check_error_streak = ? WHERE id = ?", [
			`watch error: ${"x".repeat(150)}`,
			NOW - 2 * MINUTE,
			3,
			"err-3",
		]);
		db.close();

		const snapshot = await buildSnapshot(deps());
		expect(snapshot.monitors.ok).toBe(true);
		if (!snapshot.monitors.ok) return;
		const byId = new Map(snapshot.monitors.items.map((m) => [m.id, m]));

		const e1 = byId.get("err-1")?.checkError;
		expect(e1).toBeDefined();
		expect(e1?.streak).toBe(1);
		expect(e1?.at).toBe(localIso(NOW - MINUTE, "Asia/Seoul"));
		expect(e1?.message).not.toContain("/home/private");
		expect(e1?.message).not.toContain("~/secret");
		expect(e1?.message).not.toContain(TOKEN);
		expect(e1?.message).not.toContain("second line");
		expect(e1?.message).toContain("<path>");

		const e3 = byId.get("err-3")?.checkError;
		expect(e3?.streak).toBe(3);
		expect((e3?.message ?? "").length).toBeLessThanOrEqual(120);
		expect(byId.get("ok-1")?.checkError).toBeUndefined();

		const monitorsHtml = renderDashboardMain(snapshot, undefined, NOW, { view: "monitors" });
		expect(monitorsHtml).toContain(">점검 오류</span>");
		expect(monitorsHtml).toContain(">점검 오류 ×3</span>");
		expect(monitorsHtml).toContain('<span title="');
		expect(monitorsHtml).not.toContain("/home/private");

		const sysHtml = renderDashboardMain(snapshot, undefined, NOW, { view: "system" });
		expect(sysHtml).toContain("· 인시던트 2");
	});
});

describe("dashboard owner-thread timers", () => {
	const timer = (row: Record<string, string | number | null>) => ({
		origin: "discord/ch/1",
		thread_ref: "1:2",
		armed_at: NOW - HOUR,
		expires_at: NOW + 40 * 24 * HOUR,
		set_at: NOW - HOUR,
		...row,
	});

	test("open timers list next first in the monitors view, masked; closed timers and wait rows stay out", async () => {
		insert("followups", [
			timer({
				label: "도메인 등록",
				note: `쿠폰 확인 ${TOKEN}\n둘째 줄`,
				cron: "0 10 16 1 *",
				zone: "Asia/Seoul",
				due_at: Date.parse("2027-01-16T01:00:00Z"),
				fired: 1,
			}),
			timer({ label: "빌드 확인", note: "빌드 끝났나 본다", due_at: NOW + 30 * MINUTE }),
			timer({ label: "닫힌 예약", note: "x", due_at: NOW + HOUR, closed_at: NOW - MINUTE, close_reason: "disarmed" }),
			// A turn wait mark (no set_at) is not a timer.
			{ origin: "discord/ch/1", thread_ref: "1:3", label: "대기 표시", armed_at: NOW, expires_at: NOW + HOUR },
		]);
		const { snapshot, json } = await monitorsOf();
		if (!snapshot.monitors.ok) throw new Error("monitors");
		expect(snapshot.monitors.timers).toEqual([
			{
				id: "#2",
				label: "빌드 확인",
				schedule: "한 번 · 11-06 01:30",
				nextAt: localIso(NOW + 30 * MINUTE, "Asia/Seoul"),
				summary: "빌드 끝났나 본다",
				fired: 0,
			},
			expect.objectContaining({ id: "#1", label: "도메인 등록", schedule: "cron 0 10 16 1 *", fired: 1 }),
		]);
		expect(json).not.toContain(TOKEN);
		expect(json).not.toContain("둘째 줄");

		const html = monitorsHtml(snapshot);
		expect(textOf(html.slice(html.indexOf('data-row="timer:#2"')))).toContain("#2 빌드 확인");
		expect(html.indexOf('data-row="timer:#2"')).toBeLessThan(html.indexOf('data-row="timer:#1"'));
		expect(textOf(html)).toContain("다음 01-16 10:00");
		expect(textOf(html)).toContain("1회 울림");
		expect(html).not.toContain("닫힌 예약");
		// No monitor needs attention, yet the tab stays in the nav while a timer is open.
		const inbox = renderDashboardMain(snapshot, undefined, NOW, {});
		expect(inbox).toMatch(/data-view="monitors"[^>]*><span>모니터<\/span><span class="nav-count">2</);
		expect(renderDashboardMain(snapshot, undefined, NOW, { view: "monitors", q: "도메인" })).not.toContain("timer:#2");
	});
});
