import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { taskOriginKey } from "../src/core/origin-prefixes";
import type { BoardCard, BoardView } from "../src/dashboard/board";
import { renderItemDetail, renderTaskDetail } from "../src/dashboard/detail";
import { renderDashboardPage, SCRIPT } from "../src/dashboard/html";
import { type InboxEntry, inboxEntries, isStale } from "../src/dashboard/inbox";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { renderHistory } from "../src/dashboard/openboard-history";
import {
	collectSpaces,
	matchesSpace,
	renderBoardToolbar,
	renderLanesKanban,
	renderOpenboardNav,
	renderPinnedList,
	renderSpaceRail,
	scopeSnapshot,
} from "../src/dashboard/openboard-view";
import { resolvePeers } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import { startDashboardServer } from "../src/dashboard/server";
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps, type TaskInfo } from "../src/dashboard/snapshot";
import { renderTaskWork, withoutTaskThreads } from "../src/dashboard/task-work-client";
import type { LaneInfo } from "../src/dashboard/work-types";
import { openStore } from "../src/store/db";
import type { TaskHostOps } from "../src/tasks/host";
import { emptySnapshot } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** Dashboard reads keep a read-only handle per database; release them so no temporary home keeps a file open. */
afterEach(closeReadDbs);

describe("dashboard-stale", () => {
	const NOW = Date.parse("2026-11-04T01:00:00Z");
	const HOUR = 3_600_000;

	const card = (
		key: string,
		status: string,
		column: BoardCard["column"],
		extra: Partial<BoardCard> = {},
	): BoardCard => ({
		key,
		local: true,
		machineId: "local",
		machineName: "oci",
		paneId: key,
		workspaceId: "w3",
		workspaceLabel: "main",
		tabLabel: "tab",
		paneLabel: `pane ${key}`,
		name: `agent-${key}`,
		agent: "omp",
		status,
		column,
		unknown: false,
		since: NOW - 5 * 60_000,
		cwd: "/srv/work",
		...extra,
	});

	const task = (taskId: string, extra: Partial<TaskInfo> = {}): TaskInfo => ({
		taskId,
		title: `title ${taskId}`,
		risk: "L2",
		status: "working",
		host: "local",
		agent: taskId.toLowerCase(),
		runtime: "herdr",
		branch: `task/${taskId}`,
		open: true,
		updatedAt: "2026-11-04T09:30:00+09:00",
		acTotal: 3,
		worker: { ok: true, status: "idle" },
		...extra,
	});

	const off = { ok: false as const, error: "not in this test" };

	const snapshotOf = (tasks: DashboardSnapshot["tasks"] = { ok: true, items: [] }): DashboardSnapshot => ({
		generatedAt: "2026-11-04T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: off,
		turns: off,
		tasks,
		lanes: off,
		herdr: { ok: true, hosts: [] },
		approvals: off,
		monitors: off,
		alerts: off,
		gates: off,
		backup: off,
		jobs: off,
	});

	const boardOf = (cards: BoardCard[]): BoardView => ({
		ok: true,
		generatedAt: NOW,
		machines: [{ id: "local", name: "oci", connected: true }],
		cards,
	});

	/** Two 방치 panes (unknown since, 25 hours idle) and three that are not (working, blocked, idle for 5 minutes). */
	const MIXED = boardOf([
		card("s1", "idle", "idle", { since: 0 }),
		card("s2", "done", "done", { since: NOW - 25 * HOUR }),
		card("n1", "working", "working"),
		card("n2", "blocked", "attention"),
		card("n3", "idle", "idle"),
	]);
	const CALM = boardOf([card("n1", "working", "working"), card("n3", "idle", "idle")]);
	const SNAP = snapshotOf();

	const cardsOf = (html: string): string[] =>
		[...html.matchAll(/<a class="card[ "][^>]*data-row="([^"]+)"/g)].map((m) => m[1] ?? "");
	/** Rows the filter and the search leave lit; the rest stay in place, dimmed (`is-dim`). */
	const litOf = (html: string): string[] =>
		[...html.matchAll(/<a class="card (?![^"]*is-dim)[^"]*"[^>]*data-row="([^"]+)"/g)].map((m) => m[1] ?? "");
	const rowsOf = (html: string): string[] =>
		[...html.matchAll(/<tr data-row="([^"]+)"[^>]*class="(?![^"]*is-dim)/g)].map((m) => m[1] ?? "");
	/** The server-drawn `#main` of a page, without the inline script. */
	const mainOf = (page: string): string =>
		/<div id="main"[^>]*>([\s\S]*?)<\/div>\n<aside id="detail"/.exec(page)?.[1] ?? "";
	/** The shared head row of the inbox: from the view head to the next line under it. */
	const headOf = (html: string): string => html.slice(html.indexOf('class="view-head"'), html.indexOf('class="next-'));

	describe("방치 herdr 패널 필터", () => {
		test("AC-1: isStale draws the line at 24 hours, counts an unknown since, and leaves TASK panes, other columns and TASK entries out", () => {
			const entry = (extra: Partial<InboxEntry>): InboxEntry => ({
				id: "p",
				kind: "card",
				col: "done",
				since: NOW - 24 * HOUR,
				title: "pane",
				machine: "oci",
				taskId: "",
				card: card("p", "idle", "idle"),
				...extra,
			});
			const rows: Array<[string, InboxEntry, boolean]> = [
				["24h 정각", entry({}), true],
				["23h59m", entry({ since: NOW - 24 * HOUR + 60_000 }), false],
				["since 0", entry({ since: 0 }), true],
				["TASK 묶임", entry({ since: 0, taskId: "T-1", task: task("T-1") }), false],
				["TASK 목록 실패라 taskId만", entry({ since: 0, taskId: "T-1" }), false],
				["내 차례 묶음", entry({ since: 0, col: "mine" }), false],
				["진행 중 열", entry({ since: 0, col: "working" }), false],
				["TASK 항목", entry({ since: 0, kind: "task", card: undefined }), false],
			];
			expect(rows.map(([name, item]) => [name, isStale(item, NOW)])).toEqual(
				rows.map(([name, , want]) => [name, want]),
			);

			// With the TASK list unreadable the pane still carries its taskId, so it stays out.
			const failed = snapshotOf({ ok: false, error: "tasks db locked" });
			const entries = inboxEntries(failed, boardOf([card("t1", "idle", "idle", { since: 0, taskId: "T-9" })]));
			expect(entries.map((item) => [item.id, item.task === undefined, isStale(item, NOW)])).toEqual([
				["t1", true, false],
			]);
		});

		test("AC-2: the 방치 chip sits in the shared head outside the group chips; on, only 방치 panes stay lit with an off button", () => {
			const offHtml = renderDashboardMain(SNAP, MIXED, NOW);
			const chipOff = '<button type="button" class="chip" data-stale aria-pressed="false">방치 <b>2</b></button>';
			expect(headOf(offHtml)).toContain(chipOff);
			expect(offHtml.indexOf(chipOff)).toBeLessThan(offHtml.indexOf('<p class="badges group-sum"'));
			const groupChips = /<p class="badges group-sum">([\s\S]*?)<\/p>/.exec(offHtml)?.[1] ?? "";
			expect(groupChips).not.toContain("data-stale");
			// Every pane is drawn; the 방치 ones are dimmed in 확인함 while the filter is off.
			expect(cardsOf(offHtml).sort()).toEqual(["n1", "n2", "n3", "s1", "s2"]);
			expect(litOf(offHtml).sort()).toEqual(["n1", "n2", "n3"]);
			expect(offHtml).not.toContain("방치 필터 끄기");

			const onHtml = renderDashboardMain(SNAP, MIXED, NOW, { stale: true });
			expect(cardsOf(onHtml).length).toBe(5);
			expect(litOf(onHtml).sort()).toEqual(["s1", "s2"]);
			expect(headOf(onHtml)).toContain(
				'<button type="button" class="chip" data-stale aria-pressed="true">방치 <b>2</b></button><button type="button" class="button is-ghost is-sm" data-stale-off>방치 필터 끄기</button>',
			);
		});

		test("AC-3: no 방치 pane and the filter off draws no chip; the filter on shows the empty box in the inbox and the list", () => {
			expect(renderDashboardMain(SNAP, CALM, NOW)).not.toContain("data-stale");
			for (const view of ["inbox", "list"]) {
				const html = renderDashboardMain(SNAP, CALM, NOW, { view, stale: true });
				expect([
					view,
					html.includes("방치된 패널이 없어요"),
					html.includes('aria-pressed="true">방치 <b>0</b>'),
				]).toEqual([view, true, true]);
				expect(litOf(html).concat(rowsOf(html))).toEqual([]);
			}
		});

		test("AC-4: the filter and the search both apply, the chip keeps the count before the search, and the list filters the same", () => {
			const one = renderDashboardMain(SNAP, MIXED, NOW, { stale: true, q: "pane s1" });
			expect(litOf(one)).toEqual(["s1"]);
			expect(one).toContain('aria-pressed="true">방치 <b>2</b>');

			const none = renderDashboardMain(SNAP, MIXED, NOW, { stale: true, q: "pane n1" });
			expect(litOf(none)).toEqual([]);
			expect(none).toContain("검색어와 방치 필터를 모두 만족하는 항목이 없어요");
			expect(none).not.toContain("와 맞는 항목이 없어요");
			expect(none).toContain('aria-pressed="true">방치 <b>2</b>');

			const list = renderDashboardMain(SNAP, MIXED, NOW, { view: "list", stale: true });
			expect(litOf(list).sort()).toEqual(["s1", "s2"]);
			expect(list).toContain('aria-pressed="true">방치 <b>2</b>');
			expect(litOf(renderDashboardMain(SNAP, MIXED, NOW, { view: "list", stale: true, q: "pane s2" }))).toEqual(["s2"]);
			const listNone = renderDashboardMain(SNAP, MIXED, NOW, { view: "list", stale: true, q: "pane n3" });
			expect(listNone).toContain("검색어와 방치 필터를 모두 만족하는 항목이 없어요");
			// Other views ignore the flag.
			expect(renderDashboardMain(SNAP, MIXED, NOW, { view: "approvals", stale: true })).not.toContain("data-stale");
		});

		test("AC-7: a search or the filter opens a 더 보기 fold that still holds a lit row; a search opens 최근 닫힘", () => {
			const done = ["d1", "d2", "d3", "d4", "d5"].map((key, i) =>
				card(key, "done", "done", { since: key === "d5" ? 0 : NOW - i * 60_000 }),
			);
			const board = boardOf(done);
			const snap = snapshotOf({ ok: true, items: [task("T-C", { open: false, status: "done", title: "닫힌 작업" })] });
			const fold = (html: string): string => /<details class="closed" id="more-done"[^>]*>/.exec(html)?.[0] ?? "";
			const closedFold = (html: string): string => /<details class="closed" id="closed"[^>]*>/.exec(html)?.[0] ?? "";
			// 확인함 keeps three; the oldest card sits in the fold, closed while nothing is filtered.
			expect(fold(renderDashboardMain(snap, board, NOW))).toBe('<details class="closed" id="more-done">');
			expect(closedFold(renderDashboardMain(snap, board, NOW))).toBe('<details class="closed" id="closed">');
			// The 방치 filter lights d4 (unknown since) and the search for it too: the fold holding it opens.
			expect(fold(renderDashboardMain(snap, board, NOW, { stale: true }))).toBe(
				'<details class="closed" id="more-done" open>',
			);
			expect(fold(renderDashboardMain(snap, board, NOW, { q: "d4" }))).toBe(
				'<details class="closed" id="more-done" open>',
			);
			// A match among the first three leaves the fold closed; a search opens 최근 닫힘 only when it holds a match.
			expect(fold(renderDashboardMain(snap, board, NOW, { q: "d1" }))).toBe('<details class="closed" id="more-done">');
			expect(closedFold(renderDashboardMain(snap, board, NOW, { q: "닫힌" }))).toBe(
				'<details class="closed" id="closed" open>',
			);
			expect(closedFold(renderDashboardMain(snap, board, NOW, { q: "d1" }))).toBe("");
		});

		test("AC-5: a 방치 card carries the 방치 badge and an unknown since still reads '-'", () => {
			const html = renderDashboardMain(SNAP, MIXED, NOW);
			const cardHtml = (id: string): string => {
				const start = html.indexOf(`data-row="${id}"`);
				return html.slice(start, html.indexOf("</a>", start));
			};
			expect(cardHtml("s1")).toContain('<b class="tw">방치</b>');
			expect(cardHtml("s1")).toContain('<span class="card-time">-</span>');
			expect(cardHtml("s2")).toContain('<b class="tw">방치</b>');
			expect(cardHtml("s2")).toContain('<span class="card-time">1일 전</span>');
			for (const id of ["n1", "n2", "n3"]) expect([id, cardHtml(id).includes(">방치<")]).toEqual([id, false]);
		});

		test("AC-6: the shipped renderer draws the same filtered inbox, and ?stale=1 starts the page with the filter on", () => {
			const html = renderDashboardMain(SNAP, MIXED, NOW, { stale: true });
			const page = renderDashboardPage(SNAP, { board: MIXED, stale: "1" });
			const script = SCRIPT;
			const clientRender = new Function("document", "setInterval", `${script}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(clientRender(SNAP, MIXED, NOW, { stale: true })).toBe(html);

			const main = mainOf(page);
			expect(litOf(main).sort()).toEqual(["s1", "s2"]);
			expect(main).toContain('aria-pressed="true">방치 <b>2</b>');
			expect(cardsOf(mainOf(renderDashboardPage(SNAP, { board: MIXED }))).length).toBe(5);
			// A view that has no 방치 filter drops it.
			expect(mainOf(renderDashboardPage(SNAP, { board: MIXED, view: "approvals", stale: "1" }))).not.toContain(
				"data-stale",
			);
		});
	});

	describe("방치 필터 서버 주소", () => {
		let stop: (() => void) | undefined;
		afterEach(() => stop?.());

		test("AC-6: the server passes ?stale=1 to the first render", async () => {
			const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: async () => SNAP });
			stop = () => server.stop(true);
			const base = `http://127.0.0.1:${server.port}`;
			expect(mainOf(await (await fetch(`${base}/?stale=1`)).text())).toContain('aria-pressed="true">방치 <b>0</b>');
			expect(mainOf(await (await fetch(`${base}/`)).text())).not.toContain("data-stale");
		});
	});
});

describe("dashboard-openboard", () => {
	/** A TASK with every field the OpenBoard views read; `over` replaces what a case is about. */
	const task = (over: Partial<TaskInfo> & Pick<TaskInfo, "taskId">): TaskInfo => ({
		title: "작업",
		risk: "L1",
		status: "working",
		host: "local",
		agent: "claude",
		branch: `task/${over.taskId}`,
		open: true,
		updatedAt: "2026-12-11T08:11:58+09:00",
		acTotal: 0,
		runtime: "headless",
		...over,
	});

	/** A lane with the fields the rail, the kanban and the history read. */
	const lane = (over: Partial<LaneInfo> & Pick<LaneInfo, "name">): LaneInfo => ({
		originKey: `discord/dm/100000000000000001/${over.name}`,
		title: "레인",
		status: "working",
		cwd: "/srv/work/repo",
		updatedAt: "2026-12-11T07:00:00+09:00",
		uncertainCount: 0,
		...over,
	});

	const snapshot = (tasks: TaskInfo[], lanes: LaneInfo[] = []): DashboardSnapshot =>
		emptySnapshot({ tasks: { ok: true, items: tasks }, lanes: { ok: true, items: lanes } });

	const labels = (html: string): string[] =>
		Array.from(html.matchAll(/<span class="ob-space-name">([^<]*)<\/span>/g), (match) => match[1] ?? "");

	const counts = (html: string): string[] =>
		Array.from(html.matchAll(/<span class="ob-space-n[^"]*">(\d+)<\/span>/g), (match) => match[1] ?? "");

	describe("space rail", () => {
		test("collectSpaces: 전체, 본체, then every peer install once — the 본체 count excludes peers", () => {
			const spaces = collectSpaces(
				snapshot(
					[
						task({ taskId: "T-1" }),
						task({ taskId: "T-2", status: "blocked" }),
						task({ taskId: "T-3", install: "서팍" }),
						task({ taskId: "T-4", install: "서팍", status: "review" }),
						task({ taskId: "T-5", install: "서팍", open: false, status: "done" }),
					],
					[lane({ name: "서팍-1", install: "서팍", uncertainCount: 2 })],
				),
			);
			expect(spaces.map((space) => [space.id, space.label, space.theme, space.count, space.warn])).toEqual([
				["all", "전체", "all", 5, 3],
				["self", "본체", "self", 2, 1],
				["서팍", "서팍", "indigo", 3, 2],
			]);
		});

		test("renderSpaceRail: one button per space with its accent theme, count and pressed state (no key badge)", () => {
			const html = renderSpaceRail(collectSpaces(snapshot([task({ taskId: "T-1" })])), "self");
			expect(labels(html)).toEqual(["전체", "본체"]);
			expect(counts(html)).toEqual(["1", "1"]);
			expect(html).toContain('data-ob-space="all" data-space-accent="all" aria-pressed="false"');
			expect(html).toContain('data-ob-space="self" data-space-accent="self" aria-pressed="true" aria-current="true"');
			expect(html).toContain('title="본체"');
			expect(html).not.toContain("ob-space-key");
		});

		test("matchesSpace: 전체/self/install, and an entry's own install wins over the TASK it carries", () => {
			expect(matchesSpace(task({ taskId: "T-1" }), "")).toBe(true);
			expect(matchesSpace(task({ taskId: "T-1", install: "서팍" }), "all")).toBe(true);
			expect(matchesSpace(task({ taskId: "T-1" }), "self")).toBe(true);
			expect(matchesSpace(task({ taskId: "T-1", install: "서팍" }), "self")).toBe(false);
			expect(matchesSpace(task({ taskId: "T-1", install: "서팍" }), "서팍")).toBe(true);
			expect(matchesSpace({ install: "뚱기", task: { install: "서팍" } }, "service")).toBe(false);
			expect(matchesSpace({ task: { install: "서팍" } }, "서팍")).toBe(true);
			expect(matchesSpace({ thread: { install: "서팍" } }, "서팍")).toBe(true);
			expect(matchesSpace({ install: "서팍" }, "뚱기")).toBe(false);
		});

		test("collectSpaces: attention lanes (not-done, paused, blocked landState) raise space warn", () => {
			const spaces = collectSpaces(
				snapshot(
					[],
					[
						lane({ name: "ok-work", status: "working" }),
						lane({ name: "ok-done", status: "done" }),
						lane({ name: "need-fix", status: "not-done" }),
						lane({ name: "blocked-land", status: "closed", landState: "blocked", install: "서팍" }),
					],
				),
			);
			expect(spaces.map((s) => [s.id, s.count, s.warn])).toEqual([
				["all", 4, 2],
				["self", 3, 1],
				["서팍", 1, 1],
			]);
		});

		test("lane detail and history localize closed status and landState", () => {
			const closed = lane({ name: "lane-closed", status: "closed", landState: "blocked" });
			const hist = renderHistory(closed);
			expect(hist).toContain("닫힘");
			expect(hist).toContain("머지 막힘");
			expect(hist).not.toContain(">closed<");
			const det = renderItemDetail(snapshot([], [closed]), "lanes", "lane-closed");
			expect(det).toContain("<dt>상태</dt><dd>닫힘</dd>");
			expect(det).toContain("<dt>머지 상태</dt><dd>머지 막힘</dd>");
		});

		test("collectSpaces: uses botName for self space when present", () => {
			const s = emptySnapshot({ botName: "송박", tasks: { ok: true, items: [task({ taskId: "T-1" })] } });
			expect(collectSpaces(s).map((space) => [space.id, space.label])).toEqual([
				["all", "전체"],
				["self", "송박"],
			]);
		});

		test("scopeSnapshot: tasks, turns and lanes drop the other spaces, and 전체 keeps the same object", () => {
			const s = snapshot(
				[task({ taskId: "T-1" }), task({ taskId: "T-2", install: "서팍" })],
				[lane({ name: "a" }), lane({ name: "b", install: "서팍" })],
			);
			expect(scopeSnapshot(s, "")).toBe(s);
			expect(scopeSnapshot(s, "all")).toBe(s);
			const self = scopeSnapshot(s, "self");
			expect(self.tasks.ok && self.tasks.items.map((row) => row.taskId)).toEqual(["T-1"]);
			expect(self.lanes.ok && self.lanes.items.map((row) => row.name)).toEqual(["a"]);
			const peer = scopeSnapshot(s, "서팍");
			expect(peer.tasks.ok && peer.tasks.items.map((row) => row.taskId)).toEqual(["T-2"]);
			expect(peer.lanes.ok && peer.lanes.items.map((row) => row.name)).toEqual(["b"]);
		});

		test("renderDashboardMain: space filters closed inbox TASKs, closed lane shows 닫힘, nav items carry title", () => {
			const s = emptySnapshot({
				botName: "송박",
				tasks: {
					ok: true,
					items: [
						task({ taskId: "T-self", open: false, status: "done", title: "송박 완료" }),
						task({ taskId: "T-peer", open: false, status: "done", title: "서팍 완료", install: "서팍" }),
					],
				},
				lanes: { ok: true, items: [lane({ name: "done-lane", status: "closed" })] },
			});
			const peerInbox = renderDashboardMain(s, undefined, undefined, { view: "inbox", space: "서팍" });
			expect(peerInbox).toContain("서팍 완료");
			expect(peerInbox).not.toContain("송박 완료");
			expect(peerInbox).toContain('title="인박스" aria-label="인박스"');
			expect(peerInbox).toContain('<path d="M2 3h12v10H2zM6 3v10"/>');
			const lanesHtml = renderDashboardMain(s, undefined, undefined, { view: "lanes" });
			expect(lanesHtml).toContain("닫힘");
		});
	});

	describe("pins, toolbar and kanban", () => {
		test("renderPinnedList: nothing without pins, at most eight, each with its open link and unpin key", () => {
			expect(renderPinnedList([])).toBe("");
			expect(renderPinnedList([{ kind: "task", id: "", label: "빈 id" }])).toBe("");
			const pins = Array.from({ length: 10 }, (_, index) => ({
				kind: index === 0 ? "item" : "card",
				id: `id-${index}`,
				label: `항목 ${index}`,
				view: "turns",
			}));
			const html = renderPinnedList(pins);
			expect(html.match(/class="ob-pin"/g)?.length).toBe(8);
			expect(html).toContain('고정됨 <span class="count-chip">8</span>');
			expect(html).toContain('href="?view=turns&amp;item=id-0" data-pin-open="item:id-0"');
			expect(html).toContain('href="?card=id-1" data-pin-open="card:id-1"');
			expect(html).toContain('data-pin-off="card:id-1" aria-label="고정 해제: 항목 1"');
		});

		test("renderBoardToolbar: density and layout segments carry aria-pressed, and a space shows its reset chip", () => {
			const spaces = collectSpaces(snapshot([task({ taskId: "T-1", install: "서팍" })]));
			const html = renderBoardToolbar({ density: "compact", obLayout: "kanban" }, spaces, "서팍");
			expect(html).toContain('data-ob-density="full" aria-pressed="false"');
			expect(html).toContain('data-ob-density="compact" aria-pressed="true"');
			expect(html).toContain('data-ob-layout="list" aria-pressed="false"');
			expect(html).toContain('data-ob-layout="kanban" aria-pressed="true"');
			expect(html).toContain('서팍<button type="button" class="ob-chip-x" data-space-reset');
			expect(renderBoardToolbar({}, spaces, "")).not.toContain("ob-space-chip");
		});

		test("renderOpenboardNav: the rail, the pins and the toolbar in one call", () => {
			const nav = renderOpenboardNav(snapshot([task({ taskId: "T-1", install: "서팍" })]), {
				space: "서팍",
				pins: [{ kind: "task", id: "T-1", label: "고정한 TASK" }],
				density: "compact",
				obLayout: "kanban",
			});
			expect(nav.rail).toContain('data-ob-space="서팍" data-space-accent="indigo" aria-pressed="true"');
			expect(nav.pins).toContain("고정한 TASK");
			expect(nav.toolbar).toContain('aria-pressed="true"');
		});

		test("renderLanesKanban: three columns, each lane in the column effectiveLaneColumn gives it", () => {
			const lanes = [
				lane({ name: "held", uncertainCount: 1 }),
				lane({ name: "busy", status: "working", prUrl: "https://example.test/pr/1" }),
				lane({ name: "merged", status: "done", landState: "merged" }),
			];
			const html = renderLanesKanban(lanes, {
				badge: (text, tone) => `<span class="badge ${tone}">${text}</span>`,
				state: (name) => `<span class="badge">${name}</span>`,
				at: () => "12-11 07:00",
				selected: "busy",
			});
			expect(html.match(/<section class="ob-kcol" data-col="/g)?.length).toBe(3);
			const column = (id: string): string => html.split(`data-col="${id}"`)[1]?.split("</section>")[0] ?? "";
			expect(column("attention")).toContain('data-row="held"');
			expect(column("working")).toContain('data-row="busy"');
			expect(column("working")).toContain('class="ob-kcard is-selected" href="?view=lanes&amp;item=busy"');
			expect(column("working")).toContain('<span class="ob-kpr">PR 연결됨</span>');
			expect(column("done")).toContain('data-row="merged"');
			expect(html.replace(/data-row="[^"]*"/g, "").replace(/<[^>]+>/g, "")).not.toContain("undefined");
		});

		test("an empty column says so, and a lane's meta line joins the repository, the update time and 보류", () => {
			const html = renderLanesKanban([lane({ name: "one", repo: "jabbu", uncertainCount: 3 })], {
				badge: () => "",
				state: () => "",
				at: () => "12-11 07:00",
				selected: "",
			});
			expect(html.match(/해당 레인 없음/g)?.length).toBe(2);
			expect(html).toContain("jabbu · 갱신 12-11 07:00 · 보류 3건");
		});
	});

	describe("status history", () => {
		test("a TASK timeline: timed steps newest first, timeless steps below them with their note", () => {
			const html = renderHistory(
				task({
					taskId: "T-1",
					updatedAt: "2026-12-11T08:11:58+09:00",
					progress: {
						status: "blocked",
						updated: "2026-12-11T07:00:00+09:00",
						current: "S3",
						blockedReason: "CI 빨강",
					},
					stepsTotal: 4,
					stepsDone: 2,
					acChecked: 1,
					acTotal: 3,
					status: "blocked",
				}),
			);
			expect(html.startsWith('<section class="ob-history" aria-label="상태 이력"><h3 class="h3">상태 이력</h3>')).toBe(
				true,
			);
			const order = ["12-11 08:11", "12-11 07:00", "시각 없음"].map((needle) => html.indexOf(needle));
			expect(order.every((at) => at >= 0)).toBe(true);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			expect(html).toContain("시각이 없는 4건은 시각이 있는 항목 아래에 모았어요.");
			expect(html).toContain("2/4단계");
			expect(html).toContain("1/3");
			expect(html).toContain("막힌 이유");
			expect(html).toContain("is-warning");
		});

		test("a closed TASK with no checked count shows no AC step (never a slash with a dash)", () => {
			const html = renderHistory(
				task({ taskId: "T-1", open: false, status: "done", acTotal: 7, closedAt: "2026-12-10T09:00:00+09:00" }),
			);
			expect(html).not.toContain("-/7");
			expect(html).toContain("종료 상태");
			expect(html).toContain("12-10 09:00");
		});

		test("a lane timeline lists its state, landing, 보류, elapsed time and evidence hash", () => {
			const html = renderHistory(
				lane({
					name: "held",
					status: "paused",
					landState: "blocked",
					uncertainCount: 2,
					elapsedMs: 90 * 60_000,
					evidence: { file: "PROGRESS.md", sha256: "0123456789abcdef0123" },
					install: "서팍",
				}),
			);
			expect(html).toContain("레인 갱신");
			expect(html).toContain("멈춤");
			expect(html).toContain("머지 막힘");
			expect(html).toContain("2건이 결정을 기다려요");
			expect(html).toContain("90분");
			expect(html).toContain("PROGRESS.md · sha256 0123456789ab…");
			expect(html).toContain("봇");
		});

		test("a lane with an empty update time still says when each step happened", () => {
			const html = renderHistory({ ...lane({ name: "plain" }), updatedAt: "" });
			expect(html).toContain('<span class="ob-h-at">시각 없음</span>');
			expect(html).toContain("시각이 없는 2건은 시각이 있는 항목 아래에 모았어요.");
		});
	});

	describe("shipped script", () => {
		test("the page script carries the OpenBoard renderers and client without palette search or module references", () => {
			expect(SCRIPT).toContain("function openboardClient(ctx)");
			expect(SCRIPT).not.toContain("matchMultiWord");
			expect(SCRIPT).toContain("function renderOpenboardNav(");
			expect(SCRIPT).toContain("function scopeSnapshot(");
			expect(SCRIPT).toContain("function renderHistory(");
			expect(SCRIPT).toContain('document.addEventListener("keydown"');
			expect(SCRIPT).not.toContain("ob.render");
			expect(SCRIPT).not.toContain("obh.render");
			expect(SCRIPT).not.toContain("ctx.view(");
		});

		test("the shipped client compiles and exposes click/sync/paint without keyboard or command handlers", () => {
			const fakeDoc = {
				documentElement: { setAttribute: () => {} },
				body: { classList: { toggle: () => {} } },
				querySelectorAll: () => [],
			};
			const factory = new Function("document", "setInterval", `${SCRIPT}\nreturn { openboardClient };`);
			const shipped = factory(fakeDoc, () => 0) as {
				openboardClient: (ctx: Record<string, unknown>) => Record<string, unknown>;
			};
			const instance = shipped.openboardClient({
				ui: {},
				target: () => null,
				go: () => {},
				reveal: () => {},
				toast: () => {},
				redraw: () => {},
			});
			expect(Object.keys(instance).sort()).toEqual(["click", "paint", "sync"]);
		});

		test("the shipped page script renders the inbox, the kanban and both detail panels without a missing global", () => {
			const factory = new Function(
				"document",
				"setInterval",
				`${SCRIPT}\nreturn { renderDashboardMain, renderTaskDetail, renderItemDetail };`,
			);
			const page = factory({}, () => 0) as {
				renderDashboardMain: (s: DashboardSnapshot, board?: undefined, now?: number, ui?: object) => string;
				renderTaskDetail: (id: string, task?: TaskInfo) => string;
				renderItemDetail: (s: DashboardSnapshot, view: string, id: string) => string;
			};
			const s = snapshot(
				[task({ taskId: "T-1", status: "blocked", acTotal: 2, acChecked: 1 })],
				[lane({ name: "lane-a" })],
			);
			expect(page.renderDashboardMain(s, undefined, 0, { space: "self", density: "compact" })).toContain(
				'class="ob-spaces"',
			);
			expect(page.renderDashboardMain(s, undefined, 0, { view: "lanes", obLayout: "kanban" })).toContain(
				'class="ob-lane-kanban"',
			);
			expect(page.renderTaskDetail("T-1", s.tasks.ok ? s.tasks.items[0] : undefined)).toContain('class="ob-history"');
			expect(page.renderItemDetail(s, "lanes", "lane-a")).toContain('class="ob-history"');
		});
	});

	describe("page wiring", () => {
		test("the rail, the toolbar and the pins render into the sidebar, and 칸반 turns the lanes view into a board", () => {
			const s = snapshot(
				[task({ taskId: "T-1" }), task({ taskId: "T-2", install: "서팍" })],
				[lane({ name: "lane-a" })],
			);
			const html = renderDashboardMain(s, undefined, undefined, {
				space: "self",
				density: "compact",
				obLayout: "kanban",
				pins: [{ kind: "task", id: "T-1", label: "고정한 TASK" }],
			});
			expect(html).toContain('class="ob-spaces" role="group" aria-label="작업 공간"');
			expect(html).toContain("고정한 TASK");
			expect(html).toContain('data-ob-density="compact" aria-pressed="true"');
			expect(html).toContain("data-sidebar-toggle");
			const lanes = renderDashboardMain(s, undefined, undefined, { view: "lanes", obLayout: "kanban" });
			expect(lanes).toContain('class="ob-lane-kanban"');
			expect(lanes).toContain('data-row="lane-a"');
			const list = renderDashboardMain(s, undefined, undefined, { view: "lanes", obLayout: "list" });
			expect(list).not.toContain("ob-lane-kanban");
		});
	});
});

describe("dashboard-channel-board", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-28T01:00:00Z");
	const MIN = 60_000;
	const DAY = 24 * 3_600_000;
	const CH_ROOT = "1570379273099943978";
	const CH_PEER = "1575736191767019612";

	let tempRoot: string;
	let ownHome: string;
	let peerHome: string;

	beforeEach(() => {
		tempRoot = tempDir("jabbu-channel-board-");
		ownHome = join(tempRoot, "own");
		peerHome = join(tempRoot, "bot-b");
		mkdirSync(ownHome, { recursive: true });
		mkdirSync(peerHome, { recursive: true });
	});

	const stubHostOps = (): TaskHostOps =>
		({
			pathExists: async () => ({ ok: true, value: false }),
			readFile: async () => ({ ok: true, value: undefined }),
			readText: async () => ({ ok: true, value: undefined }),
		}) as unknown as TaskHostOps;

	const makeDeps = (extra: Partial<SnapshotDeps> = {}): SnapshotDeps => ({
		homeDir: ownHome,
		repoDir: "/srv/jabbu-pocket",
		timezone: "Asia/Seoul",
		config: {
			dashboard: {
				channelNames: { [CH_ROOT]: "#루트", [CH_PEER]: "#bot-b" },
				peerHomes: [{ name: "bot-b", home: peerHome }],
			},
		} as unknown as JabbuConfig,
		peers: resolvePeers({ port: 1, peerHomes: [{ name: "bot-b", home: peerHome }] }, "Asia/Seoul"),
		now: () => NOW,
		callDaemon: async () => {
			throw new Error("no daemon");
		},
		run: async () => ({ code: 1, stdout: "", timedOut: false }),
		ompVersion: async () => "omp-stub 0.0.0",
		hostOps: stubHostOps,
		collectGates: () => [],
		...extra,
	});

	function withDb(dir: string, fn: (db: Database) => void): void {
		const path = join(dir, "jabbu.db");
		openStore({ timezone: "Asia/Seoul", path, clock: { now: () => NOW }, redact: (s) => s }).close();
		const db = new Database(path, { strict: true });
		try {
			fn(db);
		} finally {
			db.close();
		}
	}

	function addInbound(
		db: Database,
		dir: string,
		id: string,
		origin: string,
		text: string,
		state: string,
		createdAt: number,
		threadRef: string,
	): void {
		db.run("INSERT OR IGNORE INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			origin,
			join(dir, "sessions", encodeURIComponent(origin)),
			NOW,
		]);
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref)
		 VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
			[id, origin, text, state, createdAt, state === "dispatched" ? createdAt : null, threadRef],
		);
	}

	function addLane(
		db: Database,
		dir: string,
		name: string,
		title: string,
		status: string,
		cwd: string,
		updatedAt: number,
		meta: unknown = {},
	): void {
		const origin = `jabbu/work/${name}`;
		db.run("INSERT OR IGNORE INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			origin,
			join(dir, "sessions", encodeURIComponent(origin)),
			NOW,
		]);
		db.run(
			`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
			[
				name,
				title,
				`111111111111111111:${name}`,
				origin,
				cwd,
				join(dir, "sessions", encodeURIComponent(origin)),
				status,
				JSON.stringify(meta),
				updatedAt - 10 * MIN,
				updatedAt,
			],
		);
	}

	function registerTask(dir: string, title: string, ch: string, threadRef: string, repo: string, headless = true) {
		const store = openStore({
			timezone: "Asia/Seoul",
			path: join(dir, "jabbu.db"),
			clock: { now: () => NOW },
			redact: (s) => s,
		});
		try {
			return store.tasks.register({
				title,
				risk: "L2",
				originKey: `discord/ch/${ch}`,
				threadRef,
				host: null,
				repo,
				acceptance: [{ id: "AC-1", text: "ok" }],
				...(headless ? { runtime: "headless" as const } : {}),
			});
		} finally {
			store.close();
		}
	}

	describe("channel strip and lane-aware work board", () => {
		test("separates channel mains into top strip without bottom duplication and updates inbox active cards", async () => {
			withDb(ownHome, (db) => {
				addInbound(
					db,
					ownHome,
					"m1",
					`discord/ch/${CH_ROOT}`,
					"이전 요청 1",
					"answered",
					NOW - 20 * MIN,
					`${CH_ROOT}:1001`,
				);
				addInbound(
					db,
					ownHome,
					"m2",
					`discord/ch/${CH_ROOT}`,
					"현재 채널 최신 요청",
					"dispatched",
					NOW - 2 * MIN,
					`${CH_ROOT}:1002`,
				);
				addLane(
					db,
					ownHome,
					"L-20261128-01",
					"대시보드 개편",
					"working",
					"/home/user/work/wt/bot-a-dash",
					NOW - 3 * MIN,
					{
						repo: "/home/user/work/jabbu-pocket",
					},
				);
				addInbound(
					db,
					ownHome,
					"m3",
					"jabbu/work/L-20261128-01",
					"긴 초기 지시문 프롬프트 본문",
					"dispatched",
					NOW - 3 * MIN,
					`${CH_ROOT}:1003`,
				);
			});
			withDb(peerHome, (db) => {
				addInbound(
					db,
					peerHome,
					"p1",
					`discord/ch/${CH_PEER}`,
					"bot-b 채널 최신 요청",
					"answered",
					NOW - 5 * MIN,
					`${CH_PEER}:1004`,
				);
			});

			const snap = await buildSnapshot(makeDeps());
			const turnsHtml = renderDashboardMain(snap, undefined, NOW, { view: "turns" });

			expect(turnsHtml).toContain('class="ch-strip"');
			expect(turnsHtml).toContain('<p class="card-title">#루트</p>');
			expect(turnsHtml).toContain('<p class="card-title">bot-b · #bot-b</p>');
			expect(turnsHtml).toContain("현재 채널 최신 요청");
			expect(turnsHtml).toContain('<p class="ch-recent">이전: 이전 요청 1</p>');

			const inboxSplit = turnsHtml.split('<div class="inbox">');
			expect(inboxSplit.length).toBe(2);
			expect(inboxSplit[1]).not.toContain(`data-row="discord/ch/${CH_ROOT}"`);
			expect(inboxSplit[1]).not.toContain(`data-row="bot-b:discord/ch/${CH_PEER}"`);
			expect(inboxSplit[1]).toContain("레인 · 본체 · jabbu-pocket");
			expect(inboxSplit[1]).toContain('<p class="card-title">대시보드 개편</p>');

			const inboxHtml = renderDashboardMain(snap, undefined, NOW, { view: "inbox" });
			expect(inboxHtml).toContain('<p class="active-title">현재 채널 최신 요청</p>');
			expect(inboxHtml).toContain('<p class="active-title">대시보드 개편</p>');
			expect(inboxHtml).toContain("레인 · jabbu-pocket");
		});

		test("includes peer and closed landing lanes, routes aged pending lanes to 확인 필요, and hides peer CLI", async () => {
			withDb(ownHome, (db) => {
				addLane(
					db,
					ownHome,
					"L-20261125-01",
					"오래된 머지 대기 레인",
					"closed",
					"/home/user/work/wt/widgets-old",
					NOW - 3 * DAY,
					{
						repo: "acme/widgets",
						land: { state: "pending", prLand: { url: "https://github.com/acme/widgets/pull/42" } },
					},
				);
				addLane(
					db,
					ownHome,
					"L-20261125-02",
					"완전 종료 레인",
					"closed",
					"/home/user/work/wt/widgets-done",
					NOW - 3 * DAY,
					{
						land: { state: "merged" },
					},
				);
			});
			withDb(peerHome, (db) => {
				addLane(
					db,
					peerHome,
					"L-20261128-09",
					"bot-b PR 열린 레인",
					"closed",
					"/home/user/work/wt/bot-b-pr",
					NOW - 30 * MIN,
					{
						repo: "/home/user/work/jabbu-pocket",
						land: { state: "pr-open", prLand: { url: "https://github.com/acme/jabbu-pocket/pull/9" } },
					},
				);
			});

			const snap = await buildSnapshot(makeDeps());
			expect(snap.lanes.ok).toBe(true);
			if (snap.lanes.ok) {
				const names = snap.lanes.items.map((l) => l.name);
				expect(names).toContain("L-20261125-01");
				expect(names).toContain("bot-b:L-20261128-09");
				expect(names).not.toContain("L-20261125-02");
				const peerLane = snap.lanes.items.find((l) => l.name === "bot-b:L-20261128-09");
				expect(peerLane?.install).toBe("bot-b");
				expect(peerLane?.landState).toBe("pr-open");
				expect(peerLane?.repo).toBe("jabbu-pocket");
			}

			const turnsHtml = renderDashboardMain(snap, undefined, NOW, { view: "turns" });
			const colAttention = turnsHtml.split('id="col-attention"')[1]?.split('id="col-working"')[0] ?? "";
			const colWorking = turnsHtml.split('id="col-working"')[1]?.split('id="col-done"')[0] ?? "";
			expect(colAttention).toContain('data-row="lane:L-20261125-01"');
			expect(colAttention).toContain("머지 대기");
			expect(colAttention).toContain("https://github.com/acme/widgets/pull/42");
			expect(colWorking).toContain('data-row="lane:bot-b:L-20261128-09"');
			expect(colWorking).toContain("PR 열림");

			const lanesHtml = renderDashboardMain(snap, undefined, NOW, { view: "lanes" });
			expect(lanesHtml).toContain("widgets");
			expect(lanesHtml).toContain("머지 대기");
			expect(lanesHtml).toContain("bot-b");

			const peerDetail = renderItemDetail(snap, "lanes", "bot-b:L-20261128-09");
			expect(peerDetail).toContain("PR 열기");
			expect(peerDetail).not.toContain("lanes watch");
		});

		test("botName renames the own-lane eyebrow and own-bot chip while keeping data-turn-bot", async () => {
			withDb(ownHome, (db) => {
				addLane(db, ownHome, "L-20261207-01", "본체 레인", "working", "/srv/jabbu-pocket", NOW, {
					repo: "jabbu-pocket",
				});
			});
			withDb(peerHome, (db) => {
				addLane(db, peerHome, "L-20261207-02", "bot-b 레인", "working", "/srv/widgets", NOW, { repo: "widgets" });
			});
			const deps = makeDeps();
			const snap = await buildSnapshot({
				...deps,
				config: { ...deps.config, channels: { discord: { displayName: "송박" } } } as JabbuConfig,
			});
			expect(snap.botName).toBe("송박");
			const turnsHtml = renderDashboardMain(snap, undefined, NOW, { view: "turns" });
			expect(turnsHtml).toContain('data-turn-bot="own" aria-pressed="false">송박 <b>1</b></button>');
			expect(turnsHtml).toContain("레인 · 송박 · jabbu-pocket");
			expect(turnsHtml).not.toContain("레인 · 본체");
		});

		test("integrates peer headless TASKs and flow chains without ID collision, orphan false alarm, or form", async () => {
			const ownRow = registerTask(ownHome, "본체 작업", CH_ROOT, `${CH_ROOT}:200000000000000001`, "/srv/jabbu-pocket");
			const peerRow = registerTask(peerHome, "bot-b 작업", CH_PEER, `${CH_PEER}:200000000000000002`, "/srv/widgets");
			withDb(peerHome, (db) => {
				addInbound(
					db,
					peerHome,
					"tw1",
					taskOriginKey(peerRow.agent),
					"워커 스레드",
					"dispatched",
					NOW - MIN,
					`${CH_PEER}:2099`,
				);
				addInbound(
					db,
					peerHome,
					"tw0",
					`discord/ch/${CH_PEER}/t/200000000000000002`,
					"요청 원문",
					"answered",
					NOW - 5 * MIN,
					`${CH_PEER}:200000000000000002`,
				);
			});

			const snap = await buildSnapshot(makeDeps());
			expect(snap.tasks.ok).toBe(true);
			const peerTask = snap.tasks.ok ? snap.tasks.items.find((t) => t.taskId === `bot-b:${peerRow.taskId}`) : undefined;
			expect(peerTask?.install).toBe("bot-b");
			expect(peerTask?.rawTaskId).toBe(ownRow.taskId);

			const filtered = withoutTaskThreads({
				ok: true,
				items: [],
				threads: [
					{
						originKey: `bot-b:${taskOriginKey(peerRow.agent)}`,
						threadRef: null,
						kind: "message",
						title: "w",
						column: "working",
						latest: {
							inboundId: 1,
							state: "dispatched",
							createdAt: "",
							preview: null,
							ageMs: 0,
							silentMs: 0,
							stalled: false,
							waitReason: null,
						},
						turnCount: 1,
						openCount: 1,
						runCount: 1,
						pendingCount: 0,
						stalledCount: 0,
						updatedAt: "",
						recent: [],
					},
				],
			});
			expect(filtered.ok && filtered.threads.length).toBe(0);

			const liveBoard: BoardView = {
				ok: true,
				generatedAt: NOW,
				machines: [{ id: "local", name: "oci", connected: true }],
				cards: [],
			};
			const peerEntry = inboxEntries(snap, liveBoard).find((e) => e.taskId === `bot-b:${peerRow.taskId}`);
			expect(peerEntry?.orphan).toBeUndefined();

			expect(peerTask).toBeDefined();
			const workHtml = peerTask ? renderTaskWork(peerTask) : "";
			expect(workHtml).toContain(encodeURIComponent(`bot-b:${taskOriginKey(peerRow.agent)}`));

			expect(snap.flows?.ok).toBe(true);
			const peerChain = snap.flows?.ok ? snap.flows.items.find((c) => c.here === `bot-b:${peerRow.taskId}`) : undefined;
			expect(peerChain?.tasks[0]?.taskId).toBe(`bot-b:${peerRow.taskId}`);

			const flowDetail = renderItemDetail(snap, "flow", `bot-b:${peerRow.taskId}`);
			expect(flowDetail).not.toContain("lanes watch");
		});

		test("keeps SSR and shipped client SCRIPT identical across views and ui.bot filter", async () => {
			registerTask(ownHome, "본체 작업", CH_ROOT, `${CH_ROOT}:300000000000000001`, "/srv/jabbu-pocket", false);
			const pt = registerTask(peerHome, "bot-b 작업", CH_PEER, `${CH_PEER}:300000000000000002`, "/srv/widgets");
			withDb(peerHome, (db) => {
				addLane(
					db,
					peerHome,
					"L-20261128-11",
					"bot-b 작업 레인",
					"working",
					"/home/user/work/wt/bot-b-work",
					NOW - MIN,
				);
				addInbound(
					db,
					peerHome,
					"p1",
					`discord/ch/${CH_PEER}`,
					"bot-b 채널 최신",
					"answered",
					NOW - 2 * MIN,
					`${CH_PEER}:1005`,
				);
			});

			const snap: DashboardSnapshot = await buildSnapshot(makeDeps());
			const client = new Function(
				"document",
				"setInterval",
				`${SCRIPT}\nreturn { renderDashboardMain, renderItemDetail, renderTaskDetail };`,
			)({ getElementById: () => ({}) }, () => 0) as {
				renderDashboardMain: typeof renderDashboardMain;
				renderItemDetail: typeof renderItemDetail;
				renderTaskDetail: typeof renderTaskDetail;
			};

			for (const ui of [
				{ view: "inbox" },
				{ view: "turns" },
				{ view: "turns", layout: "list" },
				{ view: "turns", bot: "bot-b" },
				{ view: "lanes" },
				{ view: "flow" },
			]) {
				expect(client.renderDashboardMain(snap, undefined, NOW, ui)).toBe(
					renderDashboardMain(snap, undefined, NOW, ui),
				);
			}
			expect(renderDashboardMain(snap, undefined, NOW, { view: "turns", bot: "bot-b" })).toContain(
				'data-turn-bot="bot-b" aria-pressed="true"',
			);
			expect(client.renderItemDetail(snap, "lanes", "bot-b:L-20261128-11")).toBe(
				renderItemDetail(snap, "lanes", "bot-b:L-20261128-11"),
			);
			const peerTask = snap.tasks.ok ? snap.tasks.items.find((t) => t.install === "bot-b") : undefined;
			expect(client.renderTaskDetail(`bot-b:${pt.taskId}`, peerTask)).toBe(
				renderTaskDetail(`bot-b:${pt.taskId}`, peerTask),
			);
		});
	});
});
