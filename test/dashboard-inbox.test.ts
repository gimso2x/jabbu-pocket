import { afterEach, describe, expect, test } from "bun:test";
import { renderItemDetail, renderTaskDetail } from "../src/dashboard/detail";
import { renderDashboardPage, SCRIPT } from "../src/dashboard/html";
import {
	byAttention,
	entrySig,
	type InboxEntry,
	inboxAttention,
	inboxEntries,
	markSeen,
	pruneStore,
	readUnread,
	seedStore,
	tabSignal,
	UNREAD_KEEP_MS,
	UNREAD_MAX,
	UNREAD_SNOOZE_MS,
	type UnreadState,
	type UnreadStorage,
	unreadIds,
} from "../src/dashboard/inbox";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { renderMarkdown } from "../src/dashboard/markdown";
import { startDashboardServer } from "../src/dashboard/server";
import type { DashboardSnapshot, TaskInfo } from "../src/dashboard/snapshot";
import { STYLE } from "../src/dashboard/style";
import type { turnOf } from "../src/dashboard/turn";

describe("dashboard-inbox", () => {
	const NOW = Date.parse("2026-11-04T01:00:00Z");
	/** The dashboard's own public address: `herdrBoard.url` points here, so TASK card links carry this origin. */
	const SELF = "https://dash.example.test";

	const task = (taskId: string, extra: Partial<TaskInfo>): TaskInfo => ({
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
		acTotal: 13,
		...extra,
	});

	const SNAPSHOT: DashboardSnapshot = {
		generatedAt: "2026-11-04T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: { ok: false, error: "no daemon" },
		turns: {
			ok: true,
			items: [
				{
					inboundId: 7,
					originKey: "discord/dm/200000000000000001",
					threadRef: "200000000000000001:300000000000000001",
					state: "dispatched",
					createdAt: "2026-11-04T09:50:00+09:00",
					ageMs: 600_000,
					silentMs: 30_000,
					stalled: false,
					kind: "message",
					preview: "인박스 셸 손봐 줘",
					waitReason: null,
					blocksRestart: false,
					topLevel: false,
					slash: false,
				},
			],
			threads: [
				{
					originKey: "discord/dm/200000000000000001",
					threadRef: "200000000000000001:300000000000000001",
					kind: "message",
					title: "인박스 셸 손봐 줘",
					column: "working",
					latest: {
						inboundId: 7,
						state: "dispatched",
						createdAt: "2026-11-04T09:50:00+09:00",
						preview: "인박스 셸 손봐 줘",
						ageMs: 600_000,
						silentMs: 30_000,
						stalled: false,
						waitReason: null,
					},
					turnCount: 1,
					openCount: 1,
					runCount: 1,
					pendingCount: 0,
					stalledCount: 0,
					updatedAt: "2026-11-04T09:59:30+09:00",
					recent: [
						{ inboundId: 7, state: "dispatched", createdAt: "2026-11-04T09:50:00+09:00", preview: "인박스 셸 손봐 줘" },
					],
				},
			],
		},
		tasks: {
			ok: true,
			items: [
				task("T-20261104-50", {
					title: "인박스 셸",
					acChecked: 3,
					stepsDone: 2,
					stepsTotal: 7,
					progress: {
						status: "working",
						updated: "2026-11-04T09:40:00+09:00",
						current: "S3 셸 구현",
						blockedReason: "",
					},
					worker: { ok: true, status: "working" },
				}),
				task("T-20261104-51", {
					title: "막힌 작업",
					status: "blocked",
					acChecked: 1,
					acTotal: 2,
					stepsDone: 0,
					stepsTotal: 3,
					progress: {
						status: "blocked",
						updated: "2026-11-04T09:10:00+09:00",
						current: "S1",
						blockedReason: "오너 결정",
					},
					acceptance: [
						{ id: "AC-1", text: "첫 <기준>", checked: true },
						{ id: "AC-2", text: "둘째 기준", checked: false },
					],
					steps: [
						{ id: "S1", text: "준비", done: false },
						{ id: "S2", text: "구현", done: false },
						{ id: "S3", text: "검증", done: false },
					],
					worker: { ok: true, status: "gone" },
				}),
				task("T-20261104-52", {
					title: "검토 대기 작업",
					status: "review",
					acChecked: 2,
					acTotal: 2,
					stepsDone: 4,
					stepsTotal: 4,
					worker: { ok: true, status: "idle" },
				}),
				task("T-20261103-09", {
					title: "어제 닫힘",
					status: "done",
					open: false,
					closedAt: "2026-11-03T18:00:00+09:00",
				}),
			],
		},
		lanes: { ok: true, items: [] },
		approvals: {
			ok: true,
			items: [
				{
					approvalId: "ap1",
					summary: "push to main",
					createdAt: "2026-11-04T09:55:00+09:00",
					expiresAt: "2026-11-04T10:55:00+09:00",
					originKey: "discord/dm/200000000000000001",
					originThreadRef: null,
					title: "push to main",
					detail: null,
					cardUrl: null,
					originUrl: null,
					remainingMs: 55 * 60_000,
					originLabel: "DM",
				},
			],
			recent: [],
			stats: { days: 7, approved: 0, denied: 0, expired: 0, replied: 0, medianAnswerMs: null },
		},
		monitors: { ok: true, items: [] },
		alerts: {
			ok: true,
			items: [
				{
					scope: "daemon",
					signature: "turn_failed",
					count: 3,
					lastAt: "2026-11-04T09:58:00+09:00",
					incidentId: 1,
					firstAt: "2026-11-04T09:40:00+09:00",
					status: "alerted",
				},
			],
		},
		gates: { ok: true, items: [] },
		backup: { ok: true, offsite: null },
		jobs: { ok: true, items: [] },
	};

	/** The markup of one inbox group (`col-mine`, `col-working`, `col-read`, `col-done`). */
	const column = (html: string, id: string): string => {
		const start = html.indexOf(`id="col-${id}"`);
		if (start < 0) throw new Error(`no column ${id}`);
		return html.slice(start, html.indexOf("</section>", start));
	};

	/** The `<a …>…</a>` element carrying `attribute`. */
	const anchor = (html: string, attribute: string): string => {
		const at = html.indexOf(attribute);
		if (at < 0) throw new Error(`no ${attribute}`);
		const start = html.lastIndexOf("<a ", at);
		return html.slice(start, html.indexOf("</a>", at) + 4);
	};

	describe("dashboard inbox", () => {
		let stop: (() => void) | undefined;
		afterEach(() => stop?.());

		function serve(): string {
			const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: async () => SNAPSHOT });
			stop = () => server.stop(true);
			return `http://127.0.0.1:${server.port}`;
		}

		test("AC-1: only other-origin links open a new tab; the dashboard's own links open in the page", () => {
			const pages = [renderDashboardPage(SNAPSHOT), renderDashboardPage(SNAPSHOT, { task: "T-20261104-50" })];
			for (const html of pages) {
				for (const [, attributes] of html.matchAll(/<a\b([^>]*)>/g)) {
					if (!attributes?.includes('target="_blank"')) continue;
					const href = /href="([^"]*)"/.exec(attributes)?.[1] ?? "";
					expect(href).toMatch(/^https?:\/\//);
					expect(new URL(href.replace(/&amp;/g, "&")).origin).not.toBe(SELF);
				}
				expect(html).not.toContain(`href="${SELF}`);
			}
			const [bare] = pages as [string, string];
			expect(anchor(bare, 'data-task="T-20261104-50"')).toContain("인박스 셸");
			expect(anchor(bare, 'data-task="T-20261104-51"')).toContain('href="?task=T-20261104-51"');
			expect(anchor(bare, 'data-task="T-20261104-50"')).toContain('href="?task=T-20261104-50"');
		});

		test("AC-2: the desktop first render has the top bar, the side navigation and the three inbox groups", async () => {
			const html = await (await fetch(`${serve()}/`)).text();
			expect(html).toMatch(/<header class="topbar"[^>]*>/);
			expect(html).toMatch(
				/<nav class="crumbs" aria-label="위치"><span>jabbu<\/span>.*<span[^>]*>인박스<\/span><\/nav>/,
			);
			expect(html).toContain('class="status-chips"');
			expect(html).not.toContain('data-layout="board"');
			expect(html).not.toContain('data-layout="list"');
			expect(html).toMatch(/<input[^>]*type="search"/);
			const nav = /<nav class="sidenav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
			for (const [view, label, count] of [
				["inbox", "인박스", 2],
				["turns", "턴", 1],
				["approvals", "승인 대기", 1],
				["system", "시스템", 0],
			] as const) {
				expect(nav).toMatch(
					new RegExp(`data-view="${view}"[^>]*><span>${label}</span><span class="nav-count[^"]*">${count}</span>`),
				);
			}
			expect(nav).not.toContain('data-view="lanes"');
			expect(nav).not.toContain('data-view="monitors"');
			expect(renderDashboardMain(SNAPSHOT, NOW, { view: "lanes" })).toContain('data-view="lanes"');
			expect(renderDashboardMain(SNAPSHOT, NOW, { view: "monitors" })).toContain('data-view="monitors"');
			expect(renderDashboardMain(SNAPSHOT, NOW, { view: "system" })).toContain(
				'href="?view=monitors" data-view="monitors"',
			);
			// The one alert is a record, not an open gate: the alerts item carries no number.
			expect(nav).toMatch(/data-view="alerts"[^>]*><span>알림<\/span><svg/);
			// The blocked TASK and the TASK in review are the owner's; the working one and the working
			// conversation thread of the snapshot are 진행 중.
			for (const [id, label, count] of [
				["mine", "내 차례", 2],
				["working", "진행 중", 2],
				["done", "확인함", 0],
			] as const) {
				expect(column(html, id)).toMatch(
					new RegExp(`<h2 class="col-head"><span>${label}</span><span class="count-chip">${count}</span></h2>`),
				);
			}
		});

		test("r62 F1: shortcut help modal is omitted from the rendered page", () => {
			const page = renderDashboardPage(SNAPSHOT);
			expect(page).not.toContain("에이전트 목록 (List)");
			expect(page).not.toContain("<kbd>g</kbd> <kbd>l</kbd>");
			expect(page).not.toContain("에이전트 인박스 (Board)");
			expect(page).not.toContain('id="kb-help"');
			expect(page).not.toContain('class="help-row"');
		});

		test("r62 F4: a failed lanes/monitors section stays in the nav with its warning; a non-empty lanes section too", () => {
			const navOf = (snapshot: DashboardSnapshot): string => {
				const html = renderDashboardMain(snapshot, NOW, {});
				return /<nav class="sidenav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
			};
			// Empty and healthy: hidden, as before.
			expect(navOf(SNAPSHOT)).not.toContain('data-view="lanes"');
			expect(navOf(SNAPSHOT)).not.toContain('data-view="monitors"');
			// A failed section is visible so the failure can be reached, with the warning count.
			const failed = {
				...SNAPSHOT,
				lanes: { ok: false as const, error: "lane read failed" },
				monitors: { ok: false as const, error: "monitor read failed" },
			};
			const failedNav = navOf(failed);
			expect(failedNav).toContain('data-view="lanes"');
			expect(failedNav).toContain('data-view="monitors"');
			expect(failedNav).toMatch(/data-view="lanes"[^>]*><span>레인<\/span><span class="nav-count is-warn">0<\/span>/);
			expect(failedNav).toMatch(
				/data-view="monitors"[^>]*><span>모니터<\/span><span class="nav-count is-warn">0<\/span>/,
			);
			// A healthy section with lanes is visible too (the pre-#1399 empty-only rule).
			const withLanes = {
				...SNAPSHOT,
				lanes: {
					ok: true as const,
					items: [
						{
							name: "L-1",
							originKey: "jabbu/work/L-1",
							title: "lane one",
							status: "working",
							cwd: "/srv/work",
							updatedAt: "2026-11-04T09:00:00+09:00",
							uncertainCount: 0,
						},
					],
				},
			};
			expect(navOf(withLanes)).toContain('data-view="lanes"');
		});

		test("r62 F3: the sticky bar shows the turn state in Korean, not the raw code", () => {
			const page = renderDashboardPage(SNAPSHOT, { view: "turns", item: "discord/dm/200000000000000001" });
			const bar = /<div class="detail-bar">([\s\S]*?)<\/div>/.exec(page)?.[1] ?? "";
			expect(bar).toContain("진행 중");
			expect(bar).not.toContain("dispatched");
		});

		test("AC-3: each open TASK is one row: the working one under 진행 중, the blocked and the review one under 내 차례", () => {
			const html = renderDashboardMain(SNAPSHOT, NOW);
			const inbox = ["mine", "working", "done"].map((id) => column(html, id)).join("");
			expect(inbox.split('data-row="T-20261104-50"').length - 1).toBe(1);
			expect(column(html, "working")).toContain('data-task="T-20261104-50"');
			const mine = column(html, "mine");
			expect(mine).toContain('data-task="T-20261104-51"');
			expect(mine).toContain('data-task="T-20261104-52"');
			// A closed TASK is no row: only a row of the folded "최근 닫힘" list at the bottom of 확인함.
			expect(anchor(html, 'data-task="T-20261103-09"')).toStartWith('<a class="closed-row"');
			expect(column(html, "done")).toMatch(/최근 닫힌 항목 <span class="count-chip">1<\/span>/);
		});

		test("AC-4: a TASK row shows its title, then TASK ID, one state word and its PROGRESS step as the reason", () => {
			const html = renderDashboardMain(SNAPSHOT, NOW);
			const merged = anchor(html, 'data-task="T-20261104-50"');
			expect(merged).toContain('<span class="t1">인박스 셸</span>');
			expect(merged).toContain('<b class="tw">진행 중</b>');
			expect(merged).toContain("<span>S3 셸 구현</span>");
			expect(merged).toContain("T-20261104-50");
			// One state word: no badge row, no AC/단계 figures on the row (they stay in the detail panel).
			expect(merged).not.toContain('class="badge');
			expect(merged).not.toContain("AC 3/13");
			const lone = anchor(column(html, "mine"), 'data-task="T-20261104-51"');
			expect(lone).toContain('<span class="order-no">1</span>막힌 작업</span>');
			expect(lone).toContain('<b class="tw">확인 필요</b>');
			expect(lone).toContain("<span>워커 사라짐</span>");
		});

		test("a working TASK whose worker finished shows 판정 대기 in 진행 중 (the sweep's turn)", () => {
			const snapshot: DashboardSnapshot = {
				...SNAPSHOT,
				tasks: {
					ok: true,
					items: [task("T-20261104-50", { worker: { ok: true, status: "done" } })],
				},
			};
			const merged = anchor(column(renderDashboardMain(snapshot, NOW), "working"), 'data-task="T-20261104-50"');
			expect(merged).toContain('<b class="tw">판정 대기</b>');
			expect(merged).not.toContain(">진행 중</b>");
		});

		test("AC-5: ?task= and ?view= start the page with that detail or view; unknown values say so", async () => {
			const base = serve();
			const lone = await (await fetch(`${base}/?task=T-20261104-51`)).text();
			expect(lone).toContain('<aside id="detail" class="detail is-open" aria-label="TASK 상세"');
			const detail = lone.slice(lone.indexOf('<aside id="detail"'));
			expect(detail).toContain("task/T-20261104-51");
			expect(detail).toContain("AC 1/2");
			expect(detail).toContain("단계 0/3");
			expect(detail).toContain("오너 결정");
			const checks = /<ol class="checks" aria-label="AC 체크 목록">([\s\S]*?)<\/ol>/.exec(detail)?.[1] ?? "";
			const rows = [
				...checks.matchAll(
					/<li class="([^"]*)"><span class="badge [^"]*">([^<]+)<\/span><span><b>([^<]+)<\/b> ([^<]*)<\/span><\/li>/g,
				),
			];
			expect(rows.map((match) => match.slice(1))).toEqual([
				["is-done", "충족", "AC-1", "첫 &lt;기준&gt;"],
				["", "미충족", "AC-2", "둘째 기준"],
			]);
			const steps = /<ol class="checks" aria-label="단계 목록">([\s\S]*?)<\/ol>/.exec(detail)?.[1] ?? "";
			expect([...steps.matchAll(/<b>(S\d)<\/b> ([^<]*)/g)].map((match) => `${match[1]} ${match[2]}`)).toEqual([
				"S1 준비",
				"S2 구현",
				"S3 검증",
			]);
			const approvals = await (await fetch(`${base}/?view=approvals`)).text();
			expect(approvals).toMatch(/data-view="approvals"[^>]*aria-current="page"/);
			expect(approvals).toContain("push to main");
			expect(approvals).toMatch(/<nav class="crumbs"[^>]*>.*승인 대기<\/span><\/nav>/);

			const bogus = await (await fetch(`${base}/?view=nope`)).text();
			expect(bogus).toContain("알 수 없는 보기");
			expect(bogus).toMatch(/data-view="inbox"[^>]*aria-current="page"/);
			const unknownTask = await (await fetch(`${base}/?task=T-19990101-01`)).text();
			expect(unknownTask).toContain("지금 목록에 없는 TASK");
			expect(unknownTask).toMatch(/data-view="inbox"[^>]*aria-current="page"/);
		});

		test("AC-6: ?view=list falls back to the inbox board in the same priority order", async () => {
			const html = await (await fetch(`${serve()}/?view=list`)).text();
			const order = [...html.matchAll(/<a[^>]*data-row="([^"]+)"/g)].map((match) => match[1]);
			expect(order.slice(0, 4)).toEqual([
				"T-20261104-51",
				"T-20261104-52",
				"discord/dm/200000000000000001",
				"T-20261104-50",
			]);
			const board = renderDashboardMain(SNAPSHOT, NOW, { view: "list" });
			expect(board).toBe(renderDashboardMain(SNAPSHOT, NOW, { view: "inbox" }));
		});

		test("AC-1 순번: failed first, then blocked by longest wait; the column and order-no agree", () => {
			const snapshot: DashboardSnapshot = {
				...SNAPSHOT,
				tasks: {
					ok: true,
					items: [
						task("T-20261104-60", {
							error: "문서 판정 실패: outcome.md 없음",
							progress: { status: "working", updated: "2026-11-04T09:58:00+09:00", current: "S2", blockedReason: "" },
						}),
						task("T-20261104-61", {
							status: "blocked",
							progress: {
								status: "blocked",
								updated: "2026-11-04T09:00:00+09:00",
								current: "S1",
								blockedReason: "오너 결정",
							},
						}),
						task("T-20261104-62", {
							status: "blocked",
							progress: {
								status: "blocked",
								updated: "2026-11-04T09:30:00+09:00",
								current: "S1",
								blockedReason: "오너 결정",
							},
						}),
					],
				},
			};
			const expected = ["T-20261104-60", "T-20261104-61", "T-20261104-62"];
			expect(inboxAttention(snapshot).map((entry) => entry.id)).toEqual(expected);
			const attention = column(renderDashboardMain(snapshot, NOW), "mine");
			expect([...attention.matchAll(/data-row="([^"]+)"/g)].map((match) => match[1])).toEqual(expected);
			expect([...attention.matchAll(/data-row="([^"]+)" data-order="(\d)"/g)].map((m) => `${m[2]}:${m[1]}`)).toEqual(
				expected.map((id, index) => `${index + 1}:${id}`),
			);
			expect([...attention.matchAll(/<span class="order-no">(\d)<\/span>/g)].map((match) => match[1])).toEqual([
				"1",
				"2",
				"3",
			]);
		});
	});

	describe("dashboard: Discord", () => {
		const DISCORD_DM = "discord/dm/123456789012345678";
		const turns = SNAPSHOT.turns.ok ? SNAPSHOT.turns : undefined;
		const thread = turns?.threads[0];
		if (turns === undefined || thread === undefined) throw new Error("no fixture thread");
		const running = (heartbeat: Record<string, unknown>): DashboardSnapshot => ({
			...SNAPSHOT,
			daemon: {
				ok: true,
				running: true,
				ompVersion: "1",
				origins: 1,
				busy: 0,
				ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
				inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
				monitors: { count: 0, next: null },
				openGates: [],
				heartbeat: { at: "2026-11-04T09:59:50+09:00", ageMs: 10_000, ...heartbeat },
			},
		});
		const systemCards = (html: string): string[] =>
			[...html.matchAll(/class="sys-card[^"]*" data-card="([a-z]+)"/g)].map((match) => match[1] ?? "");
		const sysCard = (html: string, id: string): string => {
			const start = html.indexOf(`data-card="${id}"`);
			return html.slice(start, html.indexOf("</section>", start));
		};

		test("a Discord DM conversation is labelled DM on its card", () => {
			const html = renderDashboardMain(
				{ ...SNAPSHOT, turns: { ...turns, threads: [{ ...thread, originKey: DISCORD_DM }] } },
				NOW,
				{ view: "turns" },
			);
			const at = html.indexOf(`data-row="${DISCORD_DM}"`);
			expect(at).toBeGreaterThan(-1);
			const start = html.indexOf('<p class="card-eyebrow">', at);
			expect(html.slice(start, html.indexOf("</p>", start))).toContain("<span>DM</span>");
		});

		test("the system view has a Discord card showing up or down right after the daemon's", () => {
			const up = renderDashboardMain(running({ discord: { state: "up", since: "2026-11-04T09:30:00+09:00" } }), NOW, {
				view: "system",
			});
			expect(systemCards(up).slice(0, 2)).toEqual(["daemon", "discord"]);
			expect(sysCard(up, "discord")).toContain("연결");
			expect(sysCard(up, "discord")).toContain("is-success");

			const down = renderDashboardMain(
				running({ discord: { state: "down", since: "2026-11-04T09:55:00+09:00" } }),
				NOW,
				{ view: "system" },
			);
			expect(sysCard(down, "discord")).toContain("끊김");
			expect(sysCard(down, "discord")).toContain("is-danger");
		});

		test("an install without Discord has no Discord card", () => {
			const html = renderDashboardMain(running({}), NOW, { view: "system" });
			expect(systemCards(html)).not.toContain("discord");
			expect(systemCards(html)).not.toContain("slack");
		});
	});

	describe("dashboard polish", () => {
		const luminance = (hex: string): number => {
			const raw = hex.replace("#", "");
			const [r, g, b] = [0, 2, 4].map((offset) => {
				const c = Number.parseInt(raw.slice(offset, offset + 2), 16) / 255;
				return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
			}) as [number, number, number];
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		const contrast = (fg: string, bg: string): number => {
			const l1 = luminance(fg);
			const l2 = luminance(bg);
			return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
		};
		const varsOf = (block: string): Record<string, string> =>
			Object.fromEntries([...block.matchAll(/(--c-[a-z0-9-]+):\s*(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2]]));

		test("AC-2: light and dark theme body text tokens have >= 4.5:1 contrast on surface and bg", () => {
			const lightBlock = /:root,\s*:root\[data-theme="light"\]\s*\{([^}]*)\}/.exec(STYLE)?.[1] ?? "";
			const darkBlock = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(STYLE)?.[1] ?? "";
			const light = varsOf(lightBlock);
			const dark = varsOf(darkBlock);
			for (const palette of [light, dark]) {
				const surface = palette["--c-surface"] ?? "";
				const bg = palette["--c-bg"] ?? "";
				for (const token of ["--c-text-1", "--c-text-2", "--c-text-3", "--c-brand-text"]) {
					const fg = palette[token] ?? "";
					expect(contrast(fg, surface)).toBeGreaterThanOrEqual(4.5);
					expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
				}
				for (const kind of ["danger", "success", "warning", "info"]) {
					expect(
						contrast(palette[`--c-${kind}-tint-text`] ?? "", palette[`--c-${kind}-tint`] ?? ""),
					).toBeGreaterThanOrEqual(4.5);
				}
			}
		});

		test("SVG icons, theme toggles, copy buttons and empty/error next actions without shortcut chrome", () => {
			const page = renderDashboardPage(SNAPSHOT, { task: "T-20261104-50" });
			expect(page).toContain('<svg class="ico nav-ico"');
			expect(page).toContain('<svg class="ico state-ico"');
			expect(page).toContain('data-theme-set="system" aria-pressed="true"');
			expect(page).toContain('data-theme-set="light" aria-pressed="false"');
			expect(page).toContain('data-theme-set="dark" aria-pressed="false"');
			expect(page).not.toContain('id="cmd-palette"');
			expect(page).not.toContain('id="kb-help"');
			expect(page).not.toContain('class="hint-bar"');
			expect(page).toContain('data-copy="T-20261104-50"');
			expect(page).toContain('data-copy="task/T-20261104-50"');

			const noMatch = renderDashboardMain(SNAPSHOT, NOW, { q: "없는검색어123" });
			expect(noMatch).toContain("'없는검색어123'에 일치하는 항목이 없어요.");
			expect(noMatch).toContain("data-clear-search");
			// A search dims the rows it leaves out instead of dropping them, so the groups keep their place.
			expect(noMatch).toContain('id="col-working"');
			expect(noMatch).toMatch(/class="card trow is-working is-dim"[^>]*data-task="T-20261104-50"/);

			const down = renderDashboardMain(
				{
					...SNAPSHOT,
					daemon: {
						ok: true,
						running: false,
						ompVersion: "1",
						origins: 0,
						busy: 0,
						ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
						inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
						monitors: { count: 0, next: null },
						openGates: [],
					},
				},
				NOW,
			);
			expect(down).toContain("데몬 꺼짐");
			expect(down).toContain("systemctl --user status jabbu");
			expect(STYLE).toContain("@media (prefers-reduced-motion: reduce)");
		});

		test("UX QA fixes: sticky detail tabs/title, contextual Board/List, non-gate alert records, system search, closed task AC and nested markdown ol", () => {
			// UX-001: sticky #detail-tabs and #detail-bar-title shown on non-head tabs (e.g. turns conversation tab).
			const turnPage = renderDashboardPage(SNAPSHOT, { view: "turns", item: "discord/dm/200000000000000001" });
			expect(turnPage).toContain(
				'<span id="detail-bar-title" class="detail-bar-title">인박스 셸 손봐 줘 · 진행 중</span>',
			);
			expect(STYLE).toMatch(/\.tabs\s*\{[^}]*position:\s*sticky/);

			// UX-002: the side nav reaches the flow view (shortcut and command palette removed).
			const fullPage = renderDashboardPage(SNAPSHOT);
			expect(fullPage).toContain('data-view="flow"');

			// UX-003: Board | List segmented control is removed across all views.
			for (const v of ["inbox", "list", "turns", "monitors", "alerts", "system", "lanes", "approvals", "flow"]) {
				expect(renderDashboardMain(SNAPSHOT, NOW, { view: v })).not.toContain('data-layout="board"');
			}

			// UX-004: non-gate alert records (gateState === undefined) read 기록만 남음 without warning tone.
			const alertsHtml = renderDashboardMain(SNAPSHOT, NOW, { view: "alerts" });
			expect(alertsHtml).toContain("기록만 남음");
			expect(alertsHtml).not.toContain(">상태 모름<");
			expect(renderItemDetail(SNAPSHOT, "alerts", "1")).toContain("기록만 남음 · 기록 alerted");

			// UX-005: system view filters by q and shows empty-box when nothing matches; active q shows clear button in head.
			const sysHit = renderDashboardMain(SNAPSHOT, NOW, { view: "system", q: "백업" });
			expect(sysHit).toContain('data-card="backup"');
			expect(sysHit).not.toContain('data-card="ledger"');
			expect(sysHit).toContain("data-clear-search");
			const sysMiss = renderDashboardMain(SNAPSHOT, NOW, { view: "system", q: "없는시스템항목" });
			expect(sysMiss).toContain("'없는시스템항목'에 일치하는 항목이 없어요.");

			// UX-006: closed task detail displays AC count without -/N or 0% meter; nested markdown <ol> preserves top-level numbering.
			const closedDetail = renderTaskDetail(
				"T-20261103-09",
				task("T-20261103-09", { title: "어제 닫힘", status: "done", open: false, acTotal: 7 }),
			);
			expect(closedDetail).toContain('<p class="lead">AC 7개</p>');
			expect(closedDetail).toContain("<dt>AC 충족</dt><dd>7개</dd>");
			expect(closedDetail).not.toContain("-/7");
			const md = renderMarkdown("1. 첫 단계\n   - 하위 A\n   - 하위 B\n2. 둘째 단계");
			expect(md).toContain('<li class="md-d0">첫 단계</li>');
			expect(md).toContain('<li class="md-d1">하위 A</li>');
			expect(md).toContain('<li class="md-d0" value="2">둘째 단계</li>');

			// UX-004: attention > 0 with 0 working shows confirmation count (not 0) on the inbox nav badge.
			const attnOnly: DashboardSnapshot = {
				...SNAPSHOT,
				tasks: { ok: true, items: [task("T-20261104-01", { title: "리뷰만 있음", status: "review", open: true })] },
			};
			const attnNav =
				/<nav class="sidenav"[^>]*>([\s\S]*?)<\/nav>/.exec(
					renderDashboardMain(attnOnly, NOW, { view: "inbox" }),
				)?.[1] ?? "";
			expect(attnNav).toMatch(/data-view="inbox"[^>]*><span>인박스<\/span><span class="nav-count is-warn">1<\/span>/);

			// UX-003: .t2 flex children keep fixed chips non-shrinking and ellipsize the trailing reason span.
			expect(STYLE).toContain(".t2 > * { flex: none; }");
			expect(STYLE).toContain(
				".t2 > span:last-of-type { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; }",
			);
			expect(STYLE).toContain(".tw[data-trace] {");
			expect(STYLE).not.toMatch(/(?:^|\n)\.tw \{/);
		});
	});
});

describe("dashboard-inbox-unread", () => {
	const NOW = Date.parse("2026-11-04T01:00:00Z");
	const DAY = 86_400_000;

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
		worker: { ok: true, status: "working" },
		progress: { status: "working", updated: "2026-11-04T09:40:00+09:00", current: "S1", blockedReason: "" },
		...extra,
	});

	const RUNNING = {
		ok: true as const,
		running: true,
		ompVersion: "1",
		timezone: "Asia/Seoul",
		origins: 1,
		busy: 0,
		ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 0, next: null },
		openGates: [],
	};

	const off = { ok: false as const, error: "not in this test" };

	const snapshotOf = (tasks: TaskInfo[] | null): DashboardSnapshot => ({
		generatedAt: "2026-11-04T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: RUNNING,
		turns: off,
		tasks: tasks === null ? { ok: false, error: "db locked" } : { ok: true, items: tasks },
		lanes: off,
		approvals: off,
		monitors: off,
		alerts: off,
		gates: off,
		backup: off,
		jobs: off,
	});

	/** A fake `localStorage[UNREAD_KEY]` that counts its writes. */
	const storeOf = (initial: string | null = null): UnreadStorage & { value: string | null; writes: number } => {
		const store = {
			value: initial,
			writes: 0,
			get: () => store.value,
			set: (value: string) => {
				store.value = value;
				store.writes += 1;
			},
		};
		return store;
	};

	const stateOf = (seeded: boolean, seen: UnreadState["seen"] = {}): string => JSON.stringify({ v: 1, seeded, seen });

	/** The one entry with `id` of a snapshot. */
	const entryOf = (s: DashboardSnapshot, id: string): InboxEntry => {
		const found = inboxEntries(s).find((entry) => entry.id === id);
		if (found === undefined) throw new Error(`no entry ${id}`);
		return found;
	};

	/** Reads `before` into a seeded store, then asks whether `after` (same id) is unread. */
	const unreadAfter = (before: InboxEntry, after: InboxEntry): boolean => {
		const store = storeOf(stateOf(true));
		markSeen(store, before, NOW);
		return unreadIds([after], store, NOW).includes(after.id);
	};

	const loneTask = (extra: Partial<TaskInfo> = {}): InboxEntry =>
		entryOf(snapshotOf([task("T-20261104-70", extra)]), "T-20261104-70");

	describe("AC-1: entrySig and unreadIds", () => {
		test("a lone TASK whose PROGRESS update moves only stays read", () => {
			const before = loneTask();
			const after = loneTask({
				progress: { status: "working", updated: "2026-11-04T09:55:00+09:00", current: "S2", blockedReason: "" },
				updatedAt: "2026-11-04T09:55:00+09:00",
			});
			expect(after.since).not.toBe(before.since);
			expect(entrySig(after)).toBe(entrySig(before));
			expect(unreadAfter(before, after)).toBe(false);
		});

		test("a lone TASK's status, error, worker check and column each make it unread", () => {
			const before = loneTask();
			expect(unreadAfter(before, loneTask({ status: "review", worker: { ok: true, status: "working" } }))).toBe(true);
			expect(unreadAfter(before, loneTask({ error: "문서 판정 실패" }))).toBe(true);
			expect(unreadAfter(before, loneTask({ worker: { ok: false, error: "ssh down" } }))).toBe(true);
			expect(unreadAfter(before, loneTask({ worker: { ok: true, status: "gone" } }))).toBe(true);
			// A group change: working → 내 차례.
			const blocked = loneTask({ status: "blocked", decision: { question: "어느 쪽?" } });
			expect(before.col).toBe("working");
			expect(blocked.col).toBe("mine");
			expect(unreadAfter(before, blocked)).toBe(true);
		});

		test("a conversation's since of 0 on either side is not compared, two known different values are", () => {
			const known = { ...loneTask(), kind: "conversation" as const };
			const unknown = { ...known, since: 0 };
			const later = { ...known, since: known.since + 10_000 };
			expect(unreadAfter(unknown, known)).toBe(false);
			expect(unreadAfter(known, unknown)).toBe(false);
			expect(unreadAfter(known, { ...known })).toBe(false);
			// working → blocked → working between two looks: the same state, a new since.
			expect(unreadAfter(known, later)).toBe(true);
			// A TASK is judged by its signature alone: only its since moving stays read.
			expect(unreadAfter(loneTask(), { ...loneTask(), since: later.since })).toBe(false);
			// since is no part of the signature.
			expect(entrySig(known)).toBe(entrySig(later));
		});

		test("a 내 차례 entry read UNREAD_SNOOZE_MS ago is unread again; one in another column stays read", () => {
			const store = storeOf(stateOf(true));
			const s = snapshotOf([
				task("T-20261104-70", { status: "blocked", decision: { question: "어느 쪽?" } }),
				task("T-20261104-71"),
			]);
			const entries = inboxEntries(s);
			for (const entry of entries) markSeen(store, entry, NOW);
			expect(unreadIds(entries, store, NOW + UNREAD_SNOOZE_MS - 1)).toEqual([]);
			expect(unreadIds(entries, store, NOW + UNREAD_SNOOZE_MS)).toEqual(["T-20261104-70"]);
		});

		test("an entry never seen is unread only once the store is seeded", () => {
			const entry = loneTask();
			expect(unreadIds([entry], storeOf(stateOf(false)), NOW)).toEqual([]);
			expect(unreadIds([entry], storeOf(null), NOW)).toEqual([]);
			expect(unreadIds([entry], storeOf(stateOf(true)), NOW)).toEqual([entry.id]);
		});

		test("a broken stored value is the empty unseeded state, no throw", () => {
			const entry = loneTask();
			for (const raw of [
				"{not json",
				"null",
				"[]",
				"42",
				'{"v":2,"seeded":true,"seen":{}}',
				'{"v":1,"seeded":"yes","seen":{}}',
				'{"v":1,"seeded":true,"seen":[]}',
			]) {
				const store = storeOf(raw);
				expect(readUnread(store)).toEqual({ v: 1, seeded: false, seen: {} });
				expect(unreadIds([entry], store, NOW)).toEqual([]);
			}
			// A mark of the wrong shape is dropped, the rest kept.
			const mixed = storeOf(
				JSON.stringify({ v: 1, seeded: true, seen: { a: { sig: 1 }, b: { sig: "x", since: 0, at: 5 } } }),
			);
			expect(readUnread(mixed).seen).toEqual({ b: { sig: "x", since: 0, at: 5 } });
			const throwing: UnreadStorage = {
				get: () => {
					throw new Error("SecurityError");
				},
				set: () => {},
			};
			expect(readUnread(throwing).seeded).toBe(false);
		});
	});

	describe("AC-2: seedStore, markSeen and pruneStore", () => {
		const TASKS = [task("T-20261104-72"), task("T-20261104-73", { status: "review" })];

		test("a snapshot without the TASK list writes nothing", () => {
			const s = snapshotOf(null);
			const seed = storeOf();
			expect(seedStore(seed, s, NOW)).toBe(false);
			const old = stateOf(true, { gone: { sig: "x", since: 0, at: NOW - 30 * DAY } });
			const prune = storeOf(old);
			expect(pruneStore(prune, s, NOW)).toBe(false);
			expect([seed.writes, prune.writes]).toEqual([0, 0]);
			expect(prune.value).toBe(old);
		});

		test("every entry is seeded, whatever the search, and the store is seeded", () => {
			const s = snapshotOf(TASKS);
			const store = storeOf();
			expect(seedStore(store, s, NOW)).toBe(true);
			const state = readUnread(store);
			expect(state.seeded).toBe(true);
			expect(Object.keys(state.seen).sort()).toEqual(["T-20261104-72", "T-20261104-73"]);
			const first = entryOf(s, "T-20261104-72");
			expect(state.seen["T-20261104-72"]).toEqual({ sig: entrySig(first), since: first.since, at: NOW });
			// Seeded once: a second look writes nothing and nothing is unread.
			expect(seedStore(store, s, NOW + 1)).toBe(false);
			expect(store.writes).toBe(1);
			expect(unreadIds(inboxEntries(s), store, NOW)).toEqual([]);
			// The seeded store's search is not involved: the rendered page searched for one TASK still has every entry read.
			const unread = unreadIds(inboxEntries(s), store, NOW);
			const html = renderDashboardMain(s, NOW, { q: "T-20261104-72", unread });
			expect(html).not.toContain("unread-dot");
		});

		test("markSeen writes the signature, since and the time read", () => {
			const s = snapshotOf(TASKS);
			const entry = entryOf(s, "T-20261104-73");
			const store = storeOf(stateOf(false));
			markSeen(store, entry, NOW + 7);
			expect(readUnread(store)).toEqual({
				v: 1,
				seeded: false,
				seen: { "T-20261104-73": { sig: entrySig(entry), since: entry.since, at: NOW + 7 } },
			});
		});

		test("prune drops gone marks older than 14 days, keeps present ones however old, caps at 1,000", () => {
			const s = snapshotOf(TASKS);
			const store = storeOf(
				stateOf(true, {
					"T-20261104-72": { sig: "x", since: 0, at: NOW - 90 * DAY },
					"gone-old": { sig: "x", since: 0, at: NOW - UNREAD_KEEP_MS - 1 },
					"gone-new": { sig: "x", since: 0, at: NOW - UNREAD_KEEP_MS },
				}),
			);
			expect(pruneStore(store, s, NOW)).toBe(true);
			expect(Object.keys(readUnread(store).seen).sort()).toEqual(["T-20261104-72", "gone-new"]);
			expect(readUnread(store).seeded).toBe(true);
			// Nothing to drop: no write.
			expect(pruneStore(store, s, NOW)).toBe(false);
			expect(store.writes).toBe(1);

			const seen: UnreadState["seen"] = { "T-20261104-72": { sig: "x", since: 0, at: NOW - 10 * DAY } };
			for (let i = 0; i < UNREAD_MAX + 5; i += 1) seen[`gone-${i}`] = { sig: "x", since: 0, at: NOW - i * 60_000 };
			const full = storeOf(stateOf(true, seen));
			expect(pruneStore(full, s, NOW)).toBe(true);
			const left = Object.keys(readUnread(full).seen);
			expect(left.length).toBe(UNREAD_MAX);
			// The present entry is the oldest read and stays; the longest-read gone ones went.
			expect(left).toContain("T-20261104-72");
			expect(left).toContain("gone-0");
			expect(left).toContain(`gone-${UNREAD_MAX - 2}`);
			expect(left).not.toContain(`gone-${UNREAD_MAX - 1}`);
		});
	});

	describe("AC-3: the unread dot and the column's unread line", () => {
		const blockedTask = (id: string, updated: string) =>
			task(id, {
				status: "blocked",
				progress: { status: "blocked", updated, current: "S1", blockedReason: "오너 결정" },
			});
		const s = snapshotOf([
			task("T-20261104-74", { error: "outcome.md 없음" }),
			task("T-20261104-75"),
			blockedTask("T-20261104-76", "2026-11-04T09:00:00+09:00"),
			blockedTask("T-20261104-79", "2026-11-04T09:30:00+09:00"),
		]);

		const column = (html: string, id: string): string => {
			const start = html.indexOf(`id="col-${id}"`);
			if (start < 0) throw new Error(`no column ${id}`);
			return html.slice(start, html.indexOf("</section>", start));
		};
		const rowOf = (html: string, id: string): string => {
			const at = html.indexOf(`data-row="${id}"`);
			return html.slice(html.lastIndexOf("<a ", at), html.indexOf("</a>", at));
		};

		test("only the unread rows carry the dot; each group counts its own", () => {
			const html = renderDashboardMain(s, NOW, { unread: ["T-20261104-76", "T-20261104-74"] });
			expect(rowOf(html, "T-20261104-76")).toContain('class="unread-dot"');
			expect(rowOf(html, "T-20261104-74")).toContain('class="unread-dot"');
			for (const id of ["T-20261104-79", "T-20261104-75"]) expect(rowOf(html, id)).not.toContain("unread-dot");
			expect(html.split('class="unread-dot"').length - 1).toBe(2);
			expect(column(html, "mine")).toContain(
				'</h2><div class="col-unread"><span>안 읽음 <b>2</b></span><button type="button" class="button is-ghost is-sm" data-mark-read="mine">모두 읽음</button></div>',
			);
			expect(column(html, "working")).not.toContain("col-unread");
			// The head itself is the one the inbox tests pin.
			expect(column(html, "mine")).toMatch(
				/<h2 class="col-head"><span>내 차례<\/span><span class="count-chip">3<\/span><\/h2>/,
			);
		});

		test("a search dims rows but keeps them, their dots and their unread count", () => {
			const html = renderDashboardMain(s, NOW, { q: "T-20261104-79", unread: ["T-20261104-76", "T-20261104-74"] });
			expect(column(html, "mine")).toContain("안 읽음 <b>2</b>");
			expect(rowOf(html, "T-20261104-76")).toMatch(/^<a class="card trow is-mine is-dim"/);
			expect(rowOf(html, "T-20261104-79")).not.toContain("is-dim");
		});

		test("?view=list falls back to inbox and keeps the unread dot", () => {
			const html = renderDashboardMain(s, NOW, { view: "list", unread: ["T-20261104-75"] });
			expect(html).toContain('<span class="unread-dot" title="안 읽음"');
			expect(html.split('class="unread-dot"').length - 1).toBe(1);
		});

		test("내 차례 order and numbers, the next line and the tab title do not depend on read marks", () => {
			const all = inboxEntries(s).map((entry) => entry.id);
			const plain = renderDashboardMain(s, NOW);
			const marked = renderDashboardMain(s, NOW, { unread: all });
			const strip = (html: string): string =>
				html.replace(/<span class="unread-dot"[^>]*><\/span>/g, "").replace(/<div class="col-unread">.*?<\/div>/g, "");
			expect(strip(column(marked, "mine"))).toBe(column(plain, "mine"));
			const next = (html: string): string =>
				html.slice(
					html.indexOf('<div class="next-line">'),
					html.indexOf("</div>", html.indexOf('<div class="next-line">')),
				);
			expect(next(marked)).toBe(next(plain));
			expect(inboxAttention(s).map((entry) => entry.id)).toEqual(["T-20261104-74", "T-20261104-76", "T-20261104-79"]);
			expect(tabSignal(s, false).title).toBe("(3) 확인 필요 · jabbu 현황판");
		});

		test("nothing unread: no dot, no unread line", () => {
			const html = renderDashboardMain(s, NOW, { unread: [] });
			expect(html).not.toContain("unread-dot");
			expect(html).not.toContain("col-unread");
		});
	});

	describe("AC-4: the page ships the read-mark functions and constants", () => {
		test("the page script defines all of them", () => {
			const html = SCRIPT;
			for (const name of [
				"entrySig",
				"unreadIds",
				"seedStore",
				"markSeen",
				"pruneStore",
				"readUnread",
				"unreadReady",
			]) {
				expect(html).toContain(`const ${name} = function ${name}(`);
			}
			expect(html).toContain('const UNREAD_KEY = "jabbu-inbox-seen";');
			expect(html).toContain(`const UNREAD_KEEP_MS = ${14 * DAY};`);
			expect(html).toContain("const UNREAD_MAX = 1000;");
			expect(html).toContain(`const UNREAD_SNOOZE_MS = ${30 * 60_000};`);
		});

		test("the shipped functions run on their own with the page's other helpers", () => {
			const script = SCRIPT;
			// The script boots only with a window; here it just defines its helpers.
			const run = new Function(`${script}\nreturn { seedStore, unreadIds, inboxEntries };`) as () => {
				seedStore: typeof seedStore;
				unreadIds: typeof unreadIds;
				inboxEntries: typeof inboxEntries;
			};
			const shipped = run();
			const s = snapshotOf([task("T-20261104-77")]);
			const store = storeOf();
			expect(shipped.seedStore(store, s, NOW)).toBe(true);
			const fresh = snapshotOf([task("T-20261104-77"), task("T-20261104-78")]);
			expect(shipped.unreadIds(shipped.inboxEntries(fresh), store, NOW)).toEqual(["T-20261104-78"]);
		});

		test("turnOf ships beside inboxEntries: a client redraw groups and draws the rows like the server (no ReferenceError)", () => {
			const run = new Function(`${SCRIPT}\nreturn { turnOf, inboxEntries, renderDashboardMain };`) as () => {
				turnOf: typeof turnOf;
				inboxEntries: typeof inboxEntries;
				renderDashboardMain: typeof renderDashboardMain;
			};
			const shipped = run();
			expect(SCRIPT).toContain("const turnOf = function turnOf(");
			const s = snapshotOf([
				task("T-20261104-80", { status: "blocked", decision: { question: "어느 쪽?" } }),
				task("T-20261104-81", { status: "review", land: "active", repo: "demo", workerModel: "glm/x:high" }),
				task("T-20261104-82", { judge: "diff" }),
			]);
			expect(shipped.inboxEntries(s).map((entry) => [entry.id, entry.col])).toEqual([
				["T-20261104-80", "mine"],
				["T-20261104-81", "working"],
				["T-20261104-82", "mine"],
			]);
			for (const view of ["inbox", "list"]) {
				const ui = { view, unread: ["T-20261104-80"] };
				expect(shipped.renderDashboardMain(s, NOW, ui)).toBe(renderDashboardMain(s, NOW, ui));
			}
		});
	});
});

describe("dashboard-inbox-next", () => {
	const NOW = Date.parse("2026-11-04T01:00:00Z");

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
		worker: { ok: true, status: "working" },
		...extra,
	});

	const RUNNING = {
		ok: true as const,
		running: true,
		ompVersion: "1",
		timezone: "Asia/Seoul",
		origins: 1,
		busy: 0,
		ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 0, next: null },
		openGates: [],
	};

	const off = { ok: false as const, error: "not in this test" };

	const snapshotOf = (tasks: TaskInfo[], daemon: DashboardSnapshot["daemon"] = RUNNING): DashboardSnapshot => ({
		generatedAt: "2026-11-04T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon,
		turns: off,
		tasks: { ok: true, items: tasks },
		lanes: off,
		approvals: off,
		monitors: off,
		alerts: off,
		gates: off,
		backup: off,
		jobs: off,
	});

	/** The AC-1 input: a failed TASK 2 minutes old (with a blocker too), blocked TASKs 30 and 10 minutes old, a working TASK. */
	const blocked = (id: string, updated: string) =>
		task(id, {
			title: `막힘 ${id}`,
			status: "blocked",
			progress: { status: "blocked", updated, current: "S1", blockedReason: "오너 결정" },
		});
	const AC1 = snapshotOf([
		task("T-20261104-60", {
			error: "문서 판정 실패: outcome.md 없음",
			progress: { status: "blocked", updated: "2026-11-04T09:58:00+09:00", current: "S2", blockedReason: "오너 결정" },
		}),
		task("T-20261104-61", {
			progress: { status: "working", updated: "2026-11-04T09:00:00+09:00", current: "S1", blockedReason: "" },
		}),
		blocked("T-20261104-62", "2026-11-04T09:50:00+09:00"),
		blocked("T-20261104-63", "2026-11-04T09:30:00+09:00"),
	]);
	const AC1_ORDER = ["T-20261104-60", "T-20261104-63", "T-20261104-62", "T-20261104-61"];

	/** The next line's `<a class="next-up">…</a>`, or "" without one. */
	const nextUp = (html: string): string => {
		const start = html.indexOf('<a class="next-up"');
		return start < 0 ? "" : html.slice(start, html.indexOf("</a>", start) + 4);
	};
	const column = (html: string, id: string): string => {
		const start = html.indexOf(`id="col-${id}"`);
		if (start < 0) throw new Error(`no column ${id}`);
		return html.slice(start, html.indexOf("</section>", start));
	};
	/** The rows a search leaves lit (the others carry `is-dim`). */
	const litIds = (html: string): string[] =>
		[...html.matchAll(/<a class="card trow (?![^"]*is-dim)[^"]*"[^>]*data-row="([^"]+)"/g)].map(
			(match) => match[1] ?? "",
		);
	const titleOf = (page: string): string => /<title>([^<]*)<\/title>/.exec(page)?.[1] ?? "";
	const faviconOf = (page: string): string => /<link rel="icon" id="favicon" href="([^"]+)">/.exec(page)?.[1] ?? "";

	describe("inbox next line", () => {
		test("AC-2: the next line opens the first 확인 필요 item, with task.error as the reason even beside a blocker", () => {
			const html = renderDashboardMain(AC1, NOW);
			const link = nextUp(html);
			expect(link).toContain('href="?task=T-20261104-60"');
			expect(link).toContain("문서 판정 실패: outcome.md 없음");
			expect(link).not.toContain("오너 결정");
		});

		test("AC-2: no 확인 필요 item, no next-up link", () => {
			const html = renderDashboardMain(snapshotOf([]), NOW);
			expect(html).not.toContain("next-up");
		});

		test("AC-2: a search that matches another item keeps the same next line", () => {
			const searched = renderDashboardMain(AC1, NOW, { q: "T-20261104-62" });
			expect(litIds(column(searched, "mine"))).toEqual(["T-20261104-62"]);
			expect(nextUp(searched)).toBe(nextUp(renderDashboardMain(AC1, NOW)));
			expect(nextUp(searched)).toContain('href="?task=T-20261104-60"');
		});
	});

	describe("inbox tab signal", () => {
		test("AC-3: the title counts 확인 필요, says (!) when the daemon is down, and the tab icon differs for each", () => {
			const two = renderDashboardPage(
				snapshotOf([
					blocked("T-20261104-64", "2026-11-04T09:50:00+09:00"),
					blocked("T-20261104-65", "2026-11-04T09:40:00+09:00"),
				]),
			);
			const none = renderDashboardPage(snapshotOf([task("T-20261104-66")]));
			const down = renderDashboardPage(
				snapshotOf([blocked("T-20261104-64", "2026-11-04T09:50:00+09:00")], { ...RUNNING, running: false }),
			);
			expect(titleOf(two)).toBe("(2) 확인 필요 · jabbu 현황판");
			expect(titleOf(none)).toBe("jabbu 현황판");
			expect(titleOf(down)).toBe("(!) jabbu 현황판");
			const icons = [two, none, down].map(faviconOf);
			expect(icons.every((href) => href.startsWith("data:image/svg+xml,"))).toBe(true);
			expect(new Set(icons).size).toBe(3);
			// A failed refresh is 이상 too.
			expect(tabSignal(snapshotOf([]), true).bad).toBe(true);
		});
	});

	describe("inbox keyboard and numbering", () => {
		test("shipped keydown handler only handles plain Escape and removes command palette shortcuts", () => {
			const start = SCRIPT.indexOf('document.addEventListener("keydown"');
			const block = SCRIPT.slice(start, SCRIPT.indexOf("	search.addEventListener(", start));
			expect(block).toContain('if (event.key !== "Escape" || event.metaKey || event.ctrlKey || event.altKey) return;');
			expect(block).toContain("uxHandleEscape(document)");
			expect(block).toContain("closeLimits()");
			expect(block).toContain("close()");
			expect(SCRIPT).not.toContain("orderKeyTarget");
			expect(SCRIPT).not.toContain("replyKeyTarget");
			expect(SCRIPT).not.toContain("buildCommands");
		});

		test("AC-4: when the search hides item 1 the numbers on screen start again at 1", () => {
			const attention = column(renderDashboardMain(AC1, NOW, { q: "막힘" }), "mine");
			expect([...attention.matchAll(/data-row="([^"]+)" data-order="(\d)"/g)].map((m) => `${m[2]}:${m[1]}`)).toEqual([
				"1:T-20261104-63",
				"2:T-20261104-62",
			]);
			expect([...attention.matchAll(/<span class="order-no">(\d)<\/span>/g)].map((match) => match[1])).toEqual([
				"1",
				"2",
			]);
		});

		test("AC-4: refresh, and the hidden tab's 60-second read all call updateTabSignal", () => {
			const script = SCRIPT;
			const refreshStart = script.indexOf("async function refresh()");
			const refresh = script.slice(refreshStart, script.indexOf("\n\t}\n", refreshStart));
			expect(refresh.match(/updateTabSignal\(/g)?.length).toBe(2);
			const hiddenEnd = script.indexOf("}, 60000);");
			const hidden = script.slice(script.lastIndexOf("setInterval(", hiddenEnd), hiddenEnd);
			expect(hidden).toContain('document.visibilityState === "visible"');
			expect(hidden).toContain("updateTabSignal(");
		});
	});

	describe("inbox list view order", () => {
		test("AC-8: ?view=list falls back to inbox and keeps the AC-1 확인 필요 order", () => {
			const html = renderDashboardMain(AC1, NOW, { view: "list" });
			expect([...html.matchAll(/<a[^>]*data-row="([^"]+)"/g)].map((match) => match[1])).toEqual(AC1_ORDER);
		});
	});

	describe("inbox next line, 7·8절 (AC-9)", () => {
		test("a quiet line with nothing to look at, 상태 모름 when the daemon is down", () => {
			const quiet = renderDashboardMain(snapshotOf([]), NOW);
			expect(quiet).toContain('<p class="next-quiet">다음 · 기다리는 항목 없음</p>');
			const down = renderDashboardMain(snapshotOf([], { ...RUNNING, running: false }), NOW);
			expect(down).toMatch(/<p class="next-quiet">[^<]*상태 모름[^<]*<\/p>/);
		});

		test("only the next line's card is marked is-next; the snapshot read has an 8-second AbortController", () => {
			const html = renderDashboardMain(AC1, NOW);
			const marked = [...html.matchAll(/<a class="card[^"]*\bis-next\b[^"]*"[^>]*data-row="([^"]+)"/g)].map(
				(m) => m[1],
			);
			expect(marked).toEqual(["T-20261104-60"]);
			const script = SCRIPT;
			const read = script.slice(script.indexOf("async function getSnapshot(hidden)"));
			expect(read.slice(0, read.indexOf("\n\t}\n"))).toMatch(/new AbortController\(\)[\s\S]*8000[\s\S]*signal/);
		});
	});

	describe("TASKs whose since is unknown (0)", () => {
		const HOUR = 3_600_000;
		/** A blocked TASK whose update time is unreadable (since 0) or `ago` ms old. */
		const blockedAt = (id: string, ago: number | undefined) =>
			task(id, {
				status: "blocked",
				updatedAt: ago === undefined ? "" : new Date(NOW - ago).toISOString(),
				progress: {
					status: "blocked",
					updated: ago === undefined ? "" : new Date(NOW - ago).toISOString(),
					current: "S1",
					blockedReason: "오너 결정",
				},
			});
		/** The `<a class="card…">` markup of one inbox row. */
		const rowHtml = (html: string, id: string): string => {
			const at = html.indexOf(`data-row="${id}"`);
			return html.slice(html.lastIndexOf("<a ", at), html.indexOf("</a>", at) + 4);
		};

		test("AC-1: byAttention puts an hour-old TASK before a since-0 TASK of the same group", () => {
			const entries = inboxEntries(
				snapshotOf([blockedAt("T-20261104-90", undefined), blockedAt("T-20261104-91", HOUR)]),
			);
			const [unknown, hour] = entries;
			if (unknown === undefined || hour === undefined) throw new Error("no entries");
			expect(unknown.since).toBe(0);
			expect([unknown, hour].sort(byAttention).map((entry) => entry.id)).toEqual(["T-20261104-91", "T-20261104-90"]);
			expect([hour, unknown].sort(byAttention).map((entry) => entry.id)).toEqual(["T-20261104-91", "T-20261104-90"]);
		});

		test("AC-1: a since-0 TASK shows '-' on its row, and is not 다음 beside a known-time TASK", () => {
			const html = renderDashboardMain(
				snapshotOf([blockedAt("T-20261104-90", undefined), blockedAt("T-20261104-91", HOUR)]),
				NOW,
			);
			expect(nextUp(html)).toContain('href="?task=T-20261104-91"');
			const own = rowHtml(html, "T-20261104-90");
			expect(own).toContain('<span class="card-time">-</span>');
			expect(own).not.toContain("next-tag");
			expect(own).not.toContain("is-next");
			expect(rowHtml(html, "T-20261104-91")).toContain('<span class="card-time">1시간 전</span>');

			const alone = renderDashboardMain(snapshotOf([blockedAt("T-20261104-90", undefined)]), NOW);
			expect(nextUp(alone)).toContain('<span class="next-wait"><b>-</b></span>');
		});
	});
});
