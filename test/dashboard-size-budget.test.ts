import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAGE_CSS } from "../src/dashboard/assets";
import type { BoardView } from "../src/dashboard/board";
import { updateCostLedger } from "../src/dashboard/cost-ledger";
import { renderDetailHead, renderDiffDetail, renderItemDetail } from "../src/dashboard/detail";
import { renderDashboardPage, SCRIPT } from "../src/dashboard/html";
import { costCardBody } from "../src/dashboard/load-view";
import { renderDashboardMain } from "../src/dashboard/main-view";
import {
	expireStack,
	freshCards,
	freshSteps,
	pillMotion,
	pushStack,
	rollDiff,
	rollEffects,
	rollLabel,
	type StackCard,
	stackHtml,
} from "../src/dashboard/motion";
import { closeReadDbs } from "../src/dashboard/read-db";
import type { DashboardSnapshot, FlowChainInfo } from "../src/dashboard/snapshot";
import { STYLE } from "../src/dashboard/style";
import { readTranscript } from "../src/dashboard/trace-transcript";
import { renderTrace, type TraceViewState } from "../src/dashboard/trace-view";
import { SCRIPT_GZIP_BUDGET, STYLE_GZIP_BUDGET } from "./helpers/dashboard-budget";

afterEach(closeReadDbs);

describe("dashboard size budget", () => {
	// The page's script and style ship as cached assets, but a first load still pays for them, so they carry the budget.
	test("the page style stays within its gzip budget", () => {
		expect(Bun.gzipSync(PAGE_CSS).length).toBeLessThanOrEqual(STYLE_GZIP_BUDGET);
	});

	test("the page script stays within its gzip budget", () => {
		expect(Bun.gzipSync(SCRIPT).length).toBeLessThanOrEqual(SCRIPT_GZIP_BUDGET);
	});
});

describe("dashboard-ux-benchmark", () => {
	const NOW = Date.parse("2026-11-26T12:00:00+09:00");
	const DAY = 86_400_000;
	const off = { ok: false as const, error: "off" };

	const baseSnap = (extra: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
		generatedAt: "2026-11-26T12:00:00+09:00",
		timezone: "Asia/Seoul",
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
			hostSessions: { count: 1, ceiling: 4 },
		},
		turns: off,
		tasks: { ok: true, items: [] },
		lanes: off,
		herdr: { ok: true, hosts: [] },
		approvals: off,
		monitors: off,
		alerts: off,
		gates: { ok: true, items: [{ name: "daemon", state: "closed", detail: "ok" }] },
		backup: { ok: true, local: { at: "2026-11-26T11:30:00+09:00", ageMs: 1_800_000 }, offsite: null },
		jobs: off,
		...extra,
	});

	const boardOf = (cards: BoardView["cards"] = []): BoardView => ({
		ok: true,
		generatedAt: NOW,
		machines: [{ id: "local", name: "oci", connected: true }],
		cards,
	});

	const flowChain = (ref: string, here: string | null, taskId: string): FlowChainInfo => ({
		threadRef: ref,
		originKey: `discord/ch/1/t/${ref}`,
		place: "Discord",
		title: `흐름 ${ref}`,
		requestedAt: "2026-11-26T10:00:00+09:00",
		updatedAt: "2026-11-26T11:00:00+09:00",
		done: here === null ? 1 : 0,
		total: 1,
		here,
		now: here === null ? "끝" : "진행 중",
		discordHref: "",
		tasks: [
			{
				taskId,
				title: `작업 ${taskId}`,
				status: here === null ? "done" : "working",
				risk: "L1",
				host: "local",
				branch: `task/${taskId}`,
				createdAt: "2026-11-26T10:01:00+09:00",
				...(here === null ? { closedAt: "2026-11-26T10:30:00+09:00" } : {}),
				acTotal: 2,
				stage: here === null ? { label: "끝남", msg: "", tone: "done" } : { label: "구현", msg: "", tone: "run" },
			},
		],
	});

	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "jabbu-ux-bench-"));
	});
	afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

	describe("P0 & P1 dashboard UX improvements", () => {
		test("P0: topbar uses status-pop, mobile nav uses .nav-sheet, and the next line stays for a single item", () => {
			const snap = baseSnap({
				tasks: {
					ok: true,
					items: [
						{
							taskId: "T-1",
							title: "단일 확인",
							risk: "L1",
							status: "review",
							host: "local",
							agent: "a1",
							runtime: "herdr",
							branch: "task/T-1",
							open: true,
							updatedAt: "2026-11-26T11:50:00+09:00",
							acTotal: 1,
						},
					],
				},
			});
			const html = renderDashboardMain(snap, boardOf(), NOW, { view: "inbox" });
			expect(html).toContain('<details class="status-pop"><summary class="status-summary">');
			expect(html).toContain("data-nav-more");
			expect(html).not.toContain('class="nav-count is-warn">!<');
			expect(html).toContain('<div class="nav-sheet">');
			expect(html).not.toContain('<span class="view-tools">');
			expect(html).toContain('<div class="next-line">');
			expect(html).not.toContain("is-single");
			expect(PAGE_CSS).not.toContain("is-single");
			expect(PAGE_CSS).not.toContain(".hint-bar");
		});

		test("P2 polish: clamped titles, two-line quota rows, 28px tap targets, and unfolded flow cards at full opacity", () => {
			// Long titles wrap to two lines instead of clipping at one, and a code span never hides the tail.
			expect(PAGE_CSS).toMatch(/\.card-title\s*\{[^}]*white-space:\s*normal[^}]*line-clamp:\s*2/);
			expect(PAGE_CSS).toMatch(/\.ch-recent\s*\{[^}]*white-space:\s*normal[^}]*line-clamp:\s*2/);
			// The quota label gets the whole first row; the meter moves to its own row so `Claude·GPT 5시간` fits.
			expect(PAGE_CSS).toMatch(/\.quota-row \.quota-name\s*\{[^}]*grid-area:\s*1 \/ 1/);
			expect(PAGE_CSS).toMatch(/\.quota-row \.meter\s*\{[^}]*grid-area:\s*2 \/ 1 \/ 3 \/ -1/);
			// Small controls reach 28px on desktop and 36px on coarse pointers.
			expect(PAGE_CSS).toMatch(/\.rail-link\{[^}]*min-height:\s*28px/);
			expect(PAGE_CSS).toMatch(/\.closed summary,[^{]*\{[^}]*min-height:\s*28px/);
			expect(PAGE_CSS).toMatch(/@media \(pointer:coarse\)\{\.rail-link[^{]*\{min-height:36px/);
			// A folded chain that the reader opened is no longer dimmed, and its summary row shows hover feedback.
			expect(PAGE_CSS).toContain(".flow-card.is-closed:has(> .flow-fold[open]){opacity:1}");
			expect(PAGE_CSS).toMatch(/\.flow-fold-sum:hover\s*\{\s*background:/);
		});

		test("P1 flow: removes 2-line legend, folds closed chains into 1-line details, auto-opens selected closed task", () => {
			const chains = [
				flowChain("open-1", "T-OPEN", "T-OPEN"),
				flowChain("closed-1", null, "T-C1"),
				flowChain("closed-2", null, "T-C2"),
			];
			const snap = baseSnap({ flows: { ok: true, items: chains } });
			const html = renderDashboardMain(snap, undefined, NOW, { view: "flow" });
			expect(html).not.toContain("flow-lead");
			expect(html).toContain('class="flow-bar"');
			expect(html).toContain("진행 중 <b>1</b> · 완료 <b>2</b>");
			expect(html).toContain("data-flow-closed-toggle");
			expect(html).toContain('<details class="flow-fold" id="flow-closed-1">');
			expect(html).toContain('<details class="flow-fold" id="flow-closed-2">');
			// A folded chain names what it did: its TASK titles, not only the request title every chain repeats.
			expect(html).toContain('<span class="flow-tasks" title="작업 T-C1">작업 T-C1</span>');
			expect(html).not.toContain('<span class="flow-tasks" title="작업 T-OPEN">');
			const withSel = renderDashboardMain(snap, undefined, NOW, { view: "flow", selected: "T-C2" });
			expect(withSel).toContain('<details class="flow-fold" id="flow-closed-2" open>');
			expect(withSel).toContain('<details class="flow-fold" id="flow-closed-1">');
		});

		test("P1 approvals & questions: 4-quadrant appr-grid and clickable question chips", () => {
			const snap = baseSnap({
				approvals: {
					ok: true,
					stats: { days: 7, approved: 0, denied: 0, expired: 0, replied: 0, medianAnswerMs: null },
					recent: [],
					items: [
						{
							approvalId: "A-1",
							title: "배포 승인",
							summary: "배포 승인",
							createdAt: "2026-11-26T11:50:00+09:00",
							expiresAt: "2026-11-26T12:20:00+09:00",
							remainingMs: 1_200_000,
							originKey: "discord/dm/1",
							originThreadRef: null,
							originLabel: "DM",
							originUrl: null,
							cardUrl: null,
							detail: { action: "git push", why: "릴리스", impact: "main 변경", rollback: "원격 반영" },
						},
					],
				},
			});
			const appr = renderItemDetail(snap, "approvals", "A-1");
			expect(appr).toContain('<dl class="appr-grid">');
			for (const cls of ["is-action", "is-why", "is-impact", "is-rollback"]) {
				expect(appr).toContain(`class="appr-cell ${cls}"`);
			}
			const nullAppr = renderItemDetail(
				baseSnap({
					approvals: {
						ok: true,
						stats: { days: 7, approved: 0, denied: 0, expired: 0, replied: 0, medianAnswerMs: null },
						recent: [],
						items: [
							{
								approvalId: "A-NULL",
								title: "요약만",
								summary: "요약만",
								createdAt: "2026-11-26T11:50:00+09:00",
								expiresAt: "2026-11-26T12:20:00+09:00",
								remainingMs: 1_200_000,
								originKey: "discord/dm/1",
								originThreadRef: null,
								originLabel: "DM",
								originUrl: null,
								cardUrl: null,
								detail: null,
							},
						],
					},
				}),
				"approvals",
				"A-NULL",
			);
			expect(nullAppr.split("세부 내용 없음(요약만 받은 요청)").length - 1).toBe(1);
			const head = renderDetailHead(
				"p1",
				{
					key: "p1",
					local: true,
					machineId: "local",
					machineName: "oci",
					paneId: "p1",
					workspaceId: "w",
					workspaceLabel: "main",
					tabLabel: "tab",
					paneLabel: "pane",
					name: "agent",
					agent: "omp",
					status: "blocked",
					column: "attention",
					unknown: false,
					since: NOW,
					cwd: "/w",
					asks: [{ question: "어떤 안?", options: ["1안", "2안"] }],
					replyUrl: "https://herdr.test/r/1",
				},
				undefined,
				NOW,
			);
			expect(head).toContain('data-reply-url="https://herdr.test/r/1"');
			expect(head).toContain(
				'<li><button type="button" title="눌러서 답변 복사">1안</button></li><li><button type="button" title="눌러서 답변 복사">2안</button></li>',
			);
			expect(head).toContain("say-hint");
		});

		test("P1 client helpers: restoreUxOpenState stays shipped while removed shortcut helpers are omitted", () => {
			for (const removed of ["unmarkSeen", "restoreMarkSeen", "triageRow", "uxPeekLink", "uxHandleKeydown"]) {
				expect(SCRIPT).not.toContain(removed);
			}
			const env = new Function(
				"document",
				"setInterval",
				`${SCRIPT}
return { restoreUxOpenState };`,
			)({ getElementById: () => ({}) }, () => 0) as {
				restoreUxOpenState: (doc: unknown, saved: unknown) => void;
			};
			const attrs: Record<string, string> = {};
			const gridAttrs: Record<string, string> = {};
			const classes = new Set<string>();
			const fakeBtn = {
				textContent: "정상 카드 접기",
				setAttribute: (k: string, v: string) => {
					attrs[k] = v;
				},
			};
			const fakeGrid = {
				classList: {
					toggle: (c: string, on: boolean) => {
						if (on) classes.add(c);
						else classes.delete(c);
						return on;
					},
				},
				setAttribute: (k: string, v: string) => {
					gridAttrs[k] = v;
				},
				querySelectorAll: (sel: string) => (sel === ".sys-card.is-ok" ? [{}, {}, {}] : []),
			};
			const uxDoc = {
				querySelectorAll: () => [],
				querySelector: (sel: string) =>
					sel === ".sys-grid" ? fakeGrid : sel === "[data-sys-ok-toggle]" ? fakeBtn : null,
			};
			env.restoreUxOpenState(uxDoc, { statusOpen: false, moreOpen: false, sysCompact: true, costDay: null });
			expect(classes.has("is-compact-ok")).toBe(true);
			expect(gridAttrs["data-ux-toggled"]).toBe("1");
			expect(attrs["aria-pressed"]).toBe("true");
			expect(fakeBtn.textContent).toBe("정상 카드 펼치기 (3)");
			env.restoreUxOpenState(uxDoc, { statusOpen: false, moreOpen: false, sysCompact: false, costDay: null });
			expect(classes.has("is-compact-ok")).toBe(false);
			expect(attrs["aria-pressed"]).toBe("false");
			expect(fakeBtn.textContent).toBe("정상 카드 접기");
		});
	});

	describe("P2 dashboard trace, diff, system & cost improvements", () => {
		test("P2 trace-transcript: records cache tokens and masks argsPreview/resultPreview", () => {
			const file = join(tempDir, "s.jsonl");
			const lines = [
				{ type: "session", timestamp: "2026-11-26T02:00:00Z" },
				{
					type: "message",
					id: "u1",
					timestamp: "2026-11-26T02:00:01Z",
					message: { role: "user", content: [{ type: "text", text: "점검" }] },
				},
				{
					type: "message",
					id: "m1",
					timestamp: "2026-11-26T02:00:03Z",
					message: {
						role: "assistant",
						model: "opus",
						timestamp: Date.parse("2026-11-26T02:00:01Z"),
						completedAt: Date.parse("2026-11-26T02:00:03Z"),
						stopReason: "toolUse",
						usage: { input: 100, cacheRead: 800, cacheWrite: 100, output: 50, cost: { total: 0.4 } },
						content: [
							{ type: "toolCall", id: "c1", name: "bash", arguments: { i: "run probe", cmd: "echo sk-TESTKEY123" } },
						],
					},
				},
				{
					type: "message",
					id: "r1",
					timestamp: "2026-11-26T02:00:05Z",
					message: {
						role: "toolResult",
						toolCallId: "c1",
						isError: false,
						content: [{ type: "text", text: "ok xoxb-TEST-0 done" }],
					},
				},
			];
			writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
			const tr = readTranscript(file, {
				from: Date.parse("2026-11-26T02:00:00Z"),
				to: Number.POSITIVE_INFINITY,
				live: false,
				origin: Date.parse("2026-11-26T02:00:00Z"),
			});
			const llm = tr.spans[0];
			const tool = tr.spans[1];
			expect(llm).toMatchObject({ tokensIn: 1000, tokensInput: 100, cacheRead: 800, cacheWrite: 100, tokensOut: 50 });
			expect(tool?.argsPreview).toBe("cmd: echo [REDACTED]");
			expect(tool?.resultPreview).toBe("ok [REDACTED] done");
			expect(`${tool?.argsPreview} ${tool?.resultPreview}`).not.toContain("sk-TESTKEY123");
			expect(`${tool?.argsPreview} ${tool?.resultPreview}`).not.toContain("xoxb-TEST-0");
		});

		test("P2 trace-view: filters (llm/tool/error/slow), cache bar, payload fold, and data-sig invariance", () => {
			const trace = {
				ok: true as const,
				inboundId: 1,
				startedAt: NOW - 10_000,
				now: NOW,
				live: false,
				truncated: false,
				root: {
					id: "turn",
					name: "턴",
					kind: "agent" as const,
					status: "done" as const,
					start: 0,
					end: 8000,
					children: [
						{
							id: "m1",
							name: "opus",
							kind: "llm" as const,
							status: "done" as const,
							start: 0,
							end: 1500,
							tokensIn: 1000,
							tokensInput: 100,
							cacheRead: 800,
							cacheWrite: 100,
							tokensOut: 50,
							cost: 0.4,
						},
						{
							id: "t1",
							name: "bash",
							kind: "tool" as const,
							status: "failed" as const,
							start: 1500,
							end: 7500,
							argsPreview: "cmd: ls",
							resultPreview: "boom",
							error: "exit 1",
						},
					],
				},
			};
			const baseState: TraceViewState = { now: NOW, fold: {}, focus: null, open: null, title: "테스트" };
			const spanIds = (html: string) => [...html.matchAll(/data-span="([^"]+)"/g)].map((m) => m[1]);
			expect(spanIds(renderTrace(trace, { ...baseState, filter: "llm" }))).toEqual(["turn", "m1"]);
			expect(spanIds(renderTrace(trace, { ...baseState, filter: "tool" }))).toEqual(["turn", "t1"]);
			expect(spanIds(renderTrace(trace, { ...baseState, filter: "error" }))).toEqual(["turn", "t1"]);
			expect(spanIds(renderTrace(trace, { ...baseState, filter: "slow" }))).toEqual(["turn", "t1", "m1"]);

			const sig = (html: string) => /data-sig="([^"]+)"/.exec(html)?.[1];
			expect(sig(renderTrace(trace, baseState))).toBe(sig(renderTrace(trace, { ...baseState, now: NOW + 5000 })));
			expect(sig(renderTrace(trace, { ...baseState, filter: "llm" }))).not.toBe(sig(renderTrace(trace, baseState)));

			const llmOpen = renderTrace(trace, { ...baseState, open: "m1" });
			expect(llmOpen).toContain("tw-tok-bar");
			expect(llmOpen).toContain('class="tk-dot tk-in"');
			expect(llmOpen).toContain('class="tk-dot tk-out"');
			expect(llmOpen.replace(/<[^>]+>/g, "")).toContain(
				"입력 100 · 캐시 읽기 800 · 캐시 쓰기 100 · 출력 50 · 캐시 적중 80%",
			);
			const toolOpen = renderTrace(trace, { ...baseState, open: "t1" });
			expect(toolOpen).toContain("tw-payload");
			expect(toolOpen).toContain('<pre class="tw-pre">cmd: ls</pre>');
		});

		test("P2 diff: renders file navigator jump links and toggle-all control", () => {
			const html = renderDiffDetail("task:T-1", {
				base: "aaaa",
				sha: "bbbb",
				truncated: false,
				files: [
					{ path: "src/a.ts", added: 3, deleted: 1, binary: false, hunks: "@@ -1 +1 @@\n-a\n+b" },
					{ path: "src/b.ts", added: 2, deleted: 0, binary: false, hunks: "@@ -1 +1 @@\n+c" },
				],
			});
			expect(html).toContain('class="diff-nav"');
			expect(html).toContain("파일 목록 (2)");
			expect(html).toContain("data-diff-toggle-all");
			expect(html).toContain('data-diff-jump="diff-f-0"');
			expect(html).toContain('<details class="diff-file" id="diff-f-1">');
		});

		test("P2 system & cost: summary strip, compact-ok on issue, per-day top drilldown & avg baseline", async () => {
			const sDir = join(tempDir, "sessions", encodeURIComponent("discord/ch/1/t/2"), "e1");
			mkdirSync(sDir, { recursive: true });
			const msg = (at: number, total: number) =>
				`${JSON.stringify({
					type: "message",
					timestamp: new Date(at).toISOString(),
					message: { role: "assistant", usage: { input: 1, output: 1, cost: { total, cacheWrite: 0 } } },
				})}\n`;
			writeFileSync(
				join(sDir, "s.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "비용 작업" }] } })}\n${msg(NOW - DAY, 4)}${msg(NOW, 3)}`,
			);
			const { info } = await updateCostLedger(tempDir, NOW, "Asia/Seoul");
			expect(info.dayTop?.["11-25"]?.[0]).toMatchObject({ title: "비용 작업", kind: "대화", cost: 4 });
			expect(info.dayTop?.["11-26"]?.[0]).toMatchObject({ title: "비용 작업", kind: "대화", cost: 3 });

			const body = costCardBody({ ok: true, ...info });
			expect(body).toContain('class="cost-avg"');
			expect(body).toContain("일평균 $1.00 · 날짜 클릭 시 상세");
			expect(body).toContain('data-cost-day="11-25"');
			expect(body).toContain("data-cost-day-reset");

			const baseDaemon = baseSnap().daemon;
			if (!baseDaemon.ok) throw new Error("expected ok daemon");
			const okDaemon = {
				...baseDaemon,
				heartbeat: { at: "2026-11-26T11:59:30+09:00", ageMs: 30_000, draining: false },
			};
			const calm = renderDashboardMain(
				baseSnap({ daemon: okDaemon, monitors: { ok: true, items: [] }, costLedger: { ok: true, ...info } }),
				undefined,
				NOW,
				{ view: "system" },
			);
			expect(calm).toContain("모두 정상 (7/7)");
			expect(calm).not.toContain("is-compact-ok");

			const warnSnap = baseSnap({
				daemon: { ...okDaemon, openGates: [{ name: "backup_age", detail: "old" }] },
				gates: { ok: true, items: [{ name: "backup_age", state: "open", detail: "old" }] },
				monitors: { ok: true, items: [] },
				costLedger: { ok: true, ...info },
			});
			const warn = renderDashboardMain(warnSnap, undefined, NOW, { view: "system" });
			expect(warn).toContain("확인 필요 1건 · 정상 6/7");
			expect(warn).toContain("has-issue is-compact-ok");
			expect(warn).toContain('class="sys-card is-wide is-warn" data-card="gates"');

			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(client(warnSnap, undefined, NOW, { view: "system" })).toBe(warn);
		});

		test("Remorswarm UX QA regressions: contrast, labels, detail focus fallback, coarse targets, and reflow", () => {
			expect(PAGE_CSS).toContain(
				".card.is-dim,.card.trow.is-dim{opacity:1;background:var(--c-bg);color:var(--c-text-3)}",
			);
			expect(PAGE_CSS).toContain(".grp[data-empty] .col-head{color:var(--c-text-3)}");
			expect(PAGE_CSS).toContain(".search input{border-color:#767A70}");
			expect(PAGE_CSS).toContain(".card-sum{display:block;-webkit-line-clamp:unset;overflow:visible}");
			expect(PAGE_CSS).toMatch(/@media \(pointer:coarse\)\{\.detail-close,[^{]*\{min-height:40px\}/);
			expect(SCRIPT).toContain("(title && !head.hidden ? title : closer).focus({ preventScroll: true })");
			const html = renderDashboardMain(baseSnap(), undefined, NOW, { view: "inbox" });
			expect(html).not.toContain("data-cmd-open");
			expect(html).not.toContain('aria-label="모델 한도 자세히"');
		});
	});
});

describe("dashboard-motion", () => {
	const off = { ok: false as const, error: "not in this test" };
	const EMPTY: DashboardSnapshot = {
		generatedAt: "2026-11-16T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: {
			ok: true,
			running: true,
			ompVersion: "1",
			origins: 1,
			busy: 0,
			ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
			inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
			monitors: { count: 0, next: null },
			openGates: [{ name: "g", since: "2026-11-16T09:00:00+09:00" } as never],
		},
		turns: off,
		tasks: { ok: true, items: [] },
		lanes: off,
		herdr: { ok: true, hosts: [] },
		approvals: off,
		monitors: off,
		alerts: off,
		gates: off,
		backup: off,
		jobs: off,
	};

	describe("header number roll", () => {
		test("AC-2: the first draw changes nothing, later draws name the changed keys with their step", () => {
			const first = rollDiff(new Map(), [{ key: "gate", value: 1 }]);
			expect(first.changes).toEqual([]);
			expect([...first.next]).toEqual([["gate", 1]]);
			const next = rollDiff(first.next, [
				{ key: "gate", value: 3 },
				{ key: "lim:x:5h", value: 40 },
			]);
			expect(next.changes).toEqual([{ key: "gate", from: 1, to: 3, delta: 2 }]);
			expect(rollDiff(next.next, [{ key: "gate", value: 3 }]).changes).toEqual([]);
		});

		test("AC-2: the step reads +n or −n and is bad in the direction the key names", () => {
			const up = { key: "gate", from: 1, to: 3, delta: 2 };
			const down = { key: "lim", from: 50, to: 40, delta: -10 };
			expect(rollLabel(up, "up")).toEqual({ text: "+2", tone: "bad" });
			expect(rollLabel(down, "down")).toEqual({ text: "−10", tone: "bad" });
			expect(rollLabel(down, "up")).toEqual({ text: "−10", tone: "good" });
			expect(rollLabel(up, undefined).tone).toBe("good");
		});

		test("AC-3: with reduced motion no effect is played, so the final numbers stay", () => {
			const changes = [{ key: "gate", from: 1, to: 3, delta: 2 }];
			expect(rollEffects(changes, true)).toEqual([]);
			expect(rollEffects(changes, false)).toEqual(changes);
		});
	});

	describe("event stack", () => {
		const row = (id: string, col: string) => ({ id, kind: "card" as const, col, title: `제목 ${id}` });

		test("AC-2: the first draw and the read marks' first visit give no card; later draws give rows that came into 내 차례", () => {
			expect(freshCards(new Map(), [row("a", "mine")], false).cards).toEqual([]);
			const prev = new Map([["a", "working"]]);
			expect(freshCards(prev, [row("a", "mine"), row("b", "mine")], true).cards).toEqual([]);
			const got = freshCards(prev, [row("a", "mine"), row("b", "mine"), row("c", "done")], false);
			// A new row or a moved one alike, but only into 내 차례; a row new in 확인함 rings nothing.
			expect(got.cards.map((card) => card.id)).toEqual(["a", "b"]);
			expect([...got.next]).toEqual([
				["a", "mine"],
				["b", "mine"],
				["c", "done"],
			]);
			expect(freshCards(got.next, [row("a", "mine"), row("b", "mine")], false).cards).toEqual([]);
		});

		test("AC-5: a row staying in 내 차례 while its reason changes is one stack card; out and back in is two", () => {
			const turnRow = (word: string, col: string) => ({ ...row("T-1", col), title: `질문 · ${word}` });
			let memory = new Map([["other", "working"]]);
			let list: StackCard[] = [];
			const draw = (col: string, word: string, at: number): void => {
				const got = freshCards(memory, [row("other", "working"), turnRow(word, col)], false);
				memory = got.next;
				list = pushStack(list, got.cards, at);
			};
			draw("mine", "판정 막힘", 1);
			draw("mine", "질문", 2);
			draw("mine", "막힘", 3);
			expect(list.map((card) => card.id)).toEqual(["T-1"]);
			draw("working", "진행 중", 4);
			draw("mine", "결정 대기", 5);
			expect(list.map((card) => [card.id, card.at])).toEqual([
				["T-1", 5],
				["T-1", 1],
			]);
		});

		test("AC-2: newest first, six kept, three drawn", () => {
			let list: StackCard[] = [];
			for (let i = 0; i < 8; i++) list = pushStack(list, [row(`c${i}`, "mine")], 1000 + i);
			expect(list.map((card) => card.id)).toEqual(["c7", "c6", "c5", "c4", "c3", "c2"]);
			const out = stackHtml(list);
			expect(out.html.match(/class="es-card/g)?.length).toBe(3);
			expect(out.say).toContain("내 차례: 제목 c7 외 5건");
		});

		test("AC-2: a card title is escaped and links to its detail", () => {
			const out = stackHtml([{ id: "k/1", kind: "card", title: "<img src=x>", at: 1 }]);
			expect(out.html).not.toContain("<img");
			expect(out.html).toContain('href="?card=k%2F1"');
			expect(out.html).toContain('data-card="k/1"');
			expect(stackHtml([]).html).toBe("");
		});

		test("AC-2: the oldest card goes after 6 s untouched, one at a time; touch delays it", () => {
			const list: StackCard[] = [
				{ id: "new", kind: "card", title: "n", at: 10_000 },
				{ id: "old", kind: "card", title: "o", at: 1_000 },
			];
			expect(expireStack(list, 6_999, 0, 6_000, false)).toBe(list);
			expect(expireStack(list, 7_000, 0, 6_000, false).map((card) => card.id)).toEqual(["new"]);
			expect(expireStack(list, 7_000, 5_000, 6_000, false)).toBe(list);
		});

		test("AC-3: with reduced motion the cards stay until they are closed", () => {
			const list: StackCard[] = [{ id: "a", kind: "card", title: "a", at: 0 }];
			expect(expireStack(list, 999_999, 0, 6_000, true)).toBe(list);
		});

		test("AC-2: #event-stack is a direct child of body, outside #main, beside the toast", () => {
			const page = renderDashboardPage(EMPTY);
			const stackAt = page.indexOf('id="event-stack"');
			expect(stackAt).toBeGreaterThan(0);
			const mainOpen = page.indexOf('id="main"');
			const search = page.indexOf('<div class="search">');
			expect(stackAt).toBeGreaterThan(mainOpen);
			expect(search).toBeGreaterThan(0);
			expect(search).toBeLessThan(mainOpen);
			expect(page.indexOf('id="toast"')).toBeLessThan(stackAt);
			expect(page.slice(stackAt - 5, stackAt)).toBe("<div ");
			expect(page).toContain('aria-live="polite"');
		});
	});

	describe("state pill and live steps", () => {
		test("AC-2: a pill checks when the new status is done, shakes when failed, and is plain otherwise", () => {
			expect(pillMotion(undefined, "wait:done:")).toBe("");
			expect(pillMotion("wait:done:", "wait:done:")).toBe("");
			expect(pillMotion("working:working:", "wait:done:")).toBe("ok");
			expect(pillMotion("working::working", "wait::done-claimed")).toBe("ok");
			expect(pillMotion("working:working:", "attention:failed:")).toBe("bad");
			expect(pillMotion("working:working:", "attention:blocked:")).toBe("");
		});

		test("AC-2: the first look at a block pops nothing; a step seen before never pops again", () => {
			const a = { name: "read", summary: "x", ms: 10, failed: false };
			const b = { name: "read", summary: "x", ms: 10, failed: false };
			const first = freshSteps(null, [a]);
			expect(first.fresh).toEqual([]);
			const next = freshSteps(new Set(first.keys), [a, b]);
			expect(next.fresh).toEqual([1]);
			expect(new Set(next.keys).size).toBe(2);
			expect(freshSteps(new Set(next.keys), [a, b]).fresh).toEqual([]);
		});
	});

	describe("reduced motion", () => {
		const script = SCRIPT;

		test("AC-3: the global reduced-motion rule stops animations and transitions, and the new keyframes sit outside it", () => {
			const block = STYLE.slice(STYLE.indexOf("@media (prefers-reduced-motion: reduce)"));
			expect(block).toContain("animation-duration: 0s !important");
			expect(block).toContain("transition-duration: 0s !important");
			for (const name of ["pill-draw", "pill-pop", "pill-shake", "step-pop", "step-shimmer", "roll-delta", "es-in"]) {
				expect(STYLE).toContain(`@keyframes ${name}`);
				expect(block).not.toContain(`@keyframes ${name}`);
			}
			expect(STYLE).toContain("--ease-spring: cubic-bezier(0.34, 1.4, 0.64, 1)");
		});

		test("AC-3: the page script asks matchMedia before rolling, popping or timing the stack", () => {
			expect(script).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
			expect(script).toContain("rollEffects(result.changes, reducedMotion())");
			expect(script).toContain("expireStack(stack, now, Math.max(stackTouched, stackDropped), 6000, reducedMotion())");
			expect(script).toContain("if (!reducedMotion()) for (const i of result.fresh)");
		});
	});

	describe("header numbers carry roll keys", () => {
		test("AC-2: the gate count is a data-roll cell with its value and bad direction", () => {
			const page = renderDashboardPage(EMPTY);
			expect(page).toContain('data-roll="gate" data-roll-v="1" data-roll-bad="up"');
		});
	});
});
