import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { renderItemDetail } from "../src/dashboard/detail";
import { SCRIPT } from "../src/dashboard/html";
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
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import type { LaneInfo } from "../src/dashboard/work-types";
import { openStore } from "../src/store/db";
import { shipped } from "./helpers/dashboard-fixtures";
import { emptySnapshot } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** Dashboard reads keep a read-only handle per database; release them so no temporary home keeps a file open. */
afterEach(closeReadDbs);

describe("dashboard-openboard", () => {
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

	const snapshot = (lanes: LaneInfo[]): DashboardSnapshot => emptySnapshot({ lanes: { ok: true, items: lanes } });

	const labels = (html: string): string[] =>
		Array.from(html.matchAll(/<span class="ob-space-name">([^<]*)<\/span>/g), (match) => match[1] ?? "");

	const counts = (html: string): string[] =>
		Array.from(html.matchAll(/<span class="ob-space-n[^"]*">(\d+)<\/span>/g), (match) => match[1] ?? "");

	describe("space rail", () => {
		test("collectSpaces: 전체, 본체, then every peer install once — the 본체 count excludes peers", () => {
			const spaces = collectSpaces(
				snapshot([
					lane({ name: "s1" }),
					lane({ name: "s2", uncertainCount: 1 }),
					lane({ name: "p1", install: "서팍" }),
					lane({ name: "p2", install: "서팍", uncertainCount: 2 }),
					lane({ name: "p3", install: "서팍", status: "done", landState: "merged" }),
				]),
			);
			expect(spaces.map((space) => [space.id, space.label, space.theme, space.count, space.warn])).toEqual([
				["all", "전체", "all", 5, 2],
				["self", "본체", "self", 2, 1],
				["서팍", "서팍", "indigo", 3, 1],
			]);
		});

		test("renderSpaceRail: one button per space with its accent theme, count and pressed state (no key badge)", () => {
			const html = renderSpaceRail(collectSpaces(snapshot([lane({ name: "a" })])), "self");
			expect(labels(html)).toEqual(["전체", "본체"]);
			expect(counts(html)).toEqual(["1", "1"]);
			expect(html).toContain('data-ob-space="all" data-space-accent="all" aria-pressed="false"');
			expect(html).toContain('data-ob-space="self" data-space-accent="self" aria-pressed="true" aria-current="true"');
			expect(html).toContain('title="본체"');
			expect(html).not.toContain("ob-space-key");
		});

		test("matchesSpace: 전체/self/install, and an entry's own install wins over the thread it carries", () => {
			expect(matchesSpace(lane({ name: "a" }), "")).toBe(true);
			expect(matchesSpace(lane({ name: "a", install: "서팍" }), "all")).toBe(true);
			expect(matchesSpace(lane({ name: "a" }), "self")).toBe(true);
			expect(matchesSpace(lane({ name: "a", install: "서팍" }), "self")).toBe(false);
			expect(matchesSpace(lane({ name: "a", install: "서팍" }), "서팍")).toBe(true);
			expect(matchesSpace({ install: "뚱기", thread: { install: "서팍" } }, "service")).toBe(false);
			expect(matchesSpace({ thread: { install: "서팍" } }, "서팍")).toBe(true);
			expect(matchesSpace({ install: "서팍" }, "뚱기")).toBe(false);
		});

		test("collectSpaces: attention lanes (not-done, paused, blocked landState) raise space warn", () => {
			const spaces = collectSpaces(
				snapshot([
					lane({ name: "ok-work", status: "working" }),
					lane({ name: "ok-done", status: "done" }),
					lane({ name: "need-fix", status: "not-done" }),
					lane({ name: "blocked-land", status: "closed", landState: "blocked", install: "서팍" }),
				]),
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
			const det = renderItemDetail(snapshot([closed]), "lanes", "lane-closed");
			expect(det).toContain("<dt>상태</dt><dd>닫힘</dd>");
			expect(det).toContain("<dt>머지 상태</dt><dd>머지 막힘</dd>");
		});

		test("collectSpaces: uses botName for self space when present", () => {
			const s = emptySnapshot({ botName: "송박", lanes: { ok: true, items: [lane({ name: "a" })] } });
			expect(collectSpaces(s).map((space) => [space.id, space.label])).toEqual([
				["all", "전체"],
				["self", "송박"],
			]);
		});

		test("scopeSnapshot: turns and lanes drop the other spaces, and 전체 keeps the same object", () => {
			const s = snapshot([lane({ name: "a" }), lane({ name: "b", install: "서팍" })]);
			expect(scopeSnapshot(s, "")).toBe(s);
			expect(scopeSnapshot(s, "all")).toBe(s);
			const self = scopeSnapshot(s, "self");
			expect(self.lanes.ok && self.lanes.items.map((row) => row.name)).toEqual(["a"]);
			const peer = scopeSnapshot(s, "서팍");
			expect(peer.lanes.ok && peer.lanes.items.map((row) => row.name)).toEqual(["b"]);
		});

		test("renderDashboardMain: space filters the lanes, a closed lane shows 닫힘, nav items carry title", () => {
			const s = emptySnapshot({
				botName: "송박",
				lanes: {
					ok: true,
					items: [
						lane({ name: "self-lane", status: "closed", title: "송박 완료" }),
						lane({ name: "peer-lane", status: "closed", title: "서팍 완료", install: "서팍" }),
					],
				},
			});
			const peerLanes = renderDashboardMain(s, undefined, { view: "lanes", space: "서팍" });
			expect(peerLanes).toContain("서팍 완료");
			expect(peerLanes).not.toContain("송박 완료");
			expect(peerLanes).toContain("닫힘");
			expect(peerLanes).toContain('title="인박스" aria-label="인박스"');
			expect(peerLanes).toContain('<path d="M2 3h12v10H2zM6 3v10"/>');
		});
	});

	describe("pins, toolbar and kanban", () => {
		test("renderPinnedList: nothing without pins, at most eight, each with its open link and unpin key", () => {
			expect(renderPinnedList([])).toBe("");
			expect(renderPinnedList([{ kind: "item", id: "", label: "빈 id" }])).toBe("");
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
			const spaces = collectSpaces(snapshot([lane({ name: "a", install: "서팍" })]));
			const html = renderBoardToolbar({ density: "compact", obLayout: "kanban" }, spaces, "서팍");
			expect(html).toContain('data-ob-density="full" aria-pressed="false"');
			expect(html).toContain('data-ob-density="compact" aria-pressed="true"');
			expect(html).toContain('data-ob-layout="list" aria-pressed="false"');
			expect(html).toContain('data-ob-layout="kanban" aria-pressed="true"');
			expect(html).toContain('서팍<button type="button" class="ob-chip-x" data-space-reset');
			expect(renderBoardToolbar({}, spaces, "")).not.toContain("ob-space-chip");
		});

		test("renderOpenboardNav: the rail, the pins and the toolbar in one call", () => {
			const nav = renderOpenboardNav(snapshot([lane({ name: "a", install: "서팍" })]), {
				space: "서팍",
				pins: [{ kind: "item", id: "a", label: "고정한 레인", view: "lanes" }],
				density: "compact",
				obLayout: "kanban",
			});
			expect(nav.rail).toContain('data-ob-space="서팍" data-space-accent="indigo" aria-pressed="true"');
			expect(nav.pins).toContain("고정한 레인");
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
			const client = shipped<{
				openboardClient: (ctx: Record<string, unknown>) => Record<string, unknown>;
			}>("openboardClient", fakeDoc);
			const instance = client.openboardClient({
				ui: {},
				target: () => null,
				go: () => {},
				reveal: () => {},
				toast: () => {},
				redraw: () => {},
			});
			expect(Object.keys(instance).sort()).toEqual(["click", "paint", "sync"]);
		});

		test("the shipped page script renders the inbox, the kanban and the lane detail panel without a missing global", () => {
			const page = shipped<{
				renderDashboardMain: (s: DashboardSnapshot, now?: number, ui?: object) => string;
				renderItemDetail: (s: DashboardSnapshot, view: string, id: string) => string;
			}>("renderDashboardMain, renderItemDetail", {});
			const s = snapshot([lane({ name: "lane-a" })]);
			expect(page.renderDashboardMain(s, 0, { space: "self", density: "compact" })).toContain('class="ob-spaces"');
			expect(page.renderDashboardMain(s, 0, { view: "lanes", obLayout: "kanban" })).toContain('class="ob-lane-kanban"');
			expect(page.renderItemDetail(s, "lanes", "lane-a")).toContain('class="ob-history"');
		});
	});

	describe("page wiring", () => {
		test("the rail, the toolbar and the pins render into the sidebar, and 칸반 turns the lanes view into a board", () => {
			const s = snapshot([lane({ name: "lane-a" }), lane({ name: "lane-p", install: "서팍" })]);
			const html = renderDashboardMain(s, undefined, {
				space: "self",
				density: "compact",
				obLayout: "kanban",
				pins: [{ kind: "item", id: "lane-a", label: "고정한 레인", view: "lanes" }],
			});
			expect(html).toContain('class="ob-spaces" role="group" aria-label="작업 공간"');
			expect(html).toContain("고정한 레인");
			expect(html).toContain('data-ob-density="compact" aria-pressed="true"');
			expect(html).toContain("data-sidebar-toggle");
			const lanes = renderDashboardMain(s, undefined, { view: "lanes", obLayout: "kanban" });
			expect(lanes).toContain('class="ob-lane-kanban"');
			expect(lanes).toContain('data-row="lane-a"');
			const list = renderDashboardMain(s, undefined, { view: "lanes", obLayout: "list" });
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
					{ repo: "/home/user/work/jabbu-pocket" },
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
			const turnsHtml = renderDashboardMain(snap, NOW, { view: "turns" });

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

			const inboxHtml = renderDashboardMain(snap, NOW, { view: "inbox" });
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
					{ land: { state: "merged" } },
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

			const turnsHtml = renderDashboardMain(snap, NOW, { view: "turns" });
			const colAttention = turnsHtml.split('id="col-attention"')[1]?.split('id="col-working"')[0] ?? "";
			const colWorking = turnsHtml.split('id="col-working"')[1]?.split('id="col-done"')[0] ?? "";
			expect(colAttention).toContain('data-row="lane:L-20261125-01"');
			expect(colAttention).toContain("머지 대기");
			expect(colAttention).toContain("https://github.com/acme/widgets/pull/42");
			expect(colWorking).toContain('data-row="lane:bot-b:L-20261128-09"');
			expect(colWorking).toContain("PR 열림");

			const lanesHtml = renderDashboardMain(snap, NOW, { view: "lanes" });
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
			const turnsHtml = renderDashboardMain(snap, NOW, { view: "turns" });
			expect(turnsHtml).toContain('data-turn-bot="own" aria-pressed="false">송박 <b>1</b></button>');
			expect(turnsHtml).toContain("레인 · 송박 · jabbu-pocket");
			expect(turnsHtml).not.toContain("레인 · 본체");
		});

		test("keeps SSR and shipped client SCRIPT identical across views and ui.bot filter", async () => {
			withDb(ownHome, () => {});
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
				addInbound(
					db,
					peerHome,
					"p2",
					`discord/ch/${CH_PEER}/t/300000000000000002`,
					"bot-b 스레드 요청",
					"dispatched",
					NOW - MIN,
					`${CH_PEER}:300000000000000002`,
				);
			});

			const snap: DashboardSnapshot = await buildSnapshot(makeDeps());
			const client = shipped<{
				renderDashboardMain: typeof renderDashboardMain;
				renderItemDetail: typeof renderItemDetail;
			}>("renderDashboardMain, renderItemDetail");

			for (const ui of [
				{ view: "inbox" },
				{ view: "turns" },
				{ view: "turns", layout: "list" },
				{ view: "turns", bot: "bot-b" },
				{ view: "lanes" },
			]) {
				expect(client.renderDashboardMain(snap, NOW, ui)).toBe(renderDashboardMain(snap, NOW, ui));
			}
			expect(renderDashboardMain(snap, NOW, { view: "turns", bot: "bot-b" })).toContain(
				'data-turn-bot="bot-b" aria-pressed="true"',
			);
			expect(client.renderItemDetail(snap, "lanes", "bot-b:L-20261128-11")).toBe(
				renderItemDetail(snap, "lanes", "bot-b:L-20261128-11"),
			);
		});
	});
});
