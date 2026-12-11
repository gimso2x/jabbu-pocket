import { describe, expect, test } from "bun:test";
import { renderItemDetail } from "../src/dashboard/detail";
import { SCRIPT } from "../src/dashboard/html";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { matchMultiWord } from "../src/dashboard/openboard-client";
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
import type { DashboardSnapshot, TaskInfo } from "../src/dashboard/snapshot";
import type { LaneInfo } from "../src/dashboard/work-types";
import { emptySnapshot } from "./helpers/dashboard-snapshot";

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

	test("renderSpaceRail: one button per space with its Alt key, accent theme, count and pressed state", () => {
		const html = renderSpaceRail(collectSpaces(snapshot([task({ taskId: "T-1" })])), "self");
		expect(labels(html)).toEqual(["전체", "본체"]);
		expect(counts(html)).toEqual(["1", "1"]);
		expect(html).toContain('data-ob-space="all" data-space-accent="all" aria-pressed="false"');
		expect(html).toContain('data-ob-space="self" data-space-accent="self" aria-pressed="true" aria-current="true"');
		expect(html).toContain('title="본체 · Alt+1"');
		expect(html).toContain('<span class="ob-space-key">1</span>');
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
				progress: { status: "blocked", updated: "2026-12-11T07:00:00+09:00", current: "S3", blockedReason: "CI 빨강" },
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

describe("palette search", () => {
	test("matchMultiWord: every whitespace-separated token must match, in any order", () => {
		expect(matchMultiWord("고정 열기: T-20261211-106", "")).toBe(true);
		expect(matchMultiWord("고정 열기: T-20261211-106", "   ")).toBe(true);
		expect(matchMultiWord("고정 열기: T-20261211-106", "열기 고정")).toBe(true);
		expect(matchMultiWord("고정 열기: T-20261211-106", "t-20261211 고정")).toBe(true);
		expect(matchMultiWord("고정 열기: T-20261211-106", "고정 없는말")).toBe(false);
		expect(matchMultiWord("고정 열기", "고정")).toBe(true);
	});
});

describe("shipped script", () => {
	test("the page script carries the OpenBoard renderers and the client, with no module references left in", () => {
		expect(SCRIPT).toContain("function openboardClient(ctx)");
		expect(SCRIPT).toContain("function matchMultiWord(haystack, query)");
		expect(SCRIPT).toContain("function renderOpenboardNav(");
		expect(SCRIPT).toContain("function scopeSnapshot(");
		expect(SCRIPT).toContain("function renderHistory(");
		expect(SCRIPT).toContain('document.addEventListener("keydown"');
		expect(SCRIPT).not.toContain("ob.render");
		expect(SCRIPT).not.toContain("obh.render");
		expect(SCRIPT).not.toContain("ctx.view(");
	});

	test("the shipped client compiles and its search answers the same way as the module", () => {
		const factory = new Function("document", "setInterval", `${SCRIPT}\nreturn { matchMultiWord, openboardClient };`);
		const shipped = factory({}, () => 0) as {
			matchMultiWord: (haystack: string, query: string) => boolean;
			openboardClient: unknown;
		};
		expect(shipped.matchMultiWord("고정 열기: T-1", "열기 고정")).toBe(true);
		expect(shipped.matchMultiWord("고정 열기: T-1", "없는말")).toBe(false);
		expect(typeof shipped.openboardClient).toBe("function");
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
		const s = snapshot([task({ taskId: "T-1" }), task({ taskId: "T-2", install: "서팍" })], [lane({ name: "lane-a" })]);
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
