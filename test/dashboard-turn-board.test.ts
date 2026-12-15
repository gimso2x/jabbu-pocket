import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { snowflakeAt } from "../src/channel/discord-ids";
import { BOOT_CLIENT } from "../src/dashboard/boot-client";
import { buildUrlState, parseUrlState } from "../src/dashboard/client-ui-helpers";
import { renderConversation, renderItemDetail } from "../src/dashboard/detail";
import { renderDashboardPage, SCRIPT } from "../src/dashboard/html";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { renderMarkdown } from "../src/dashboard/markdown";
import { resolvePeers } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import { startDashboardServer } from "../src/dashboard/server";
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import { readThreadConversation } from "../src/dashboard/thread-conversation";
import { buildTurnsSection, type TurnsSectionDeps } from "../src/dashboard/turn-board";
import { openStore } from "../src/store/db";
import { localIso } from "../src/time";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** Dashboard reads keep a read-only handle per database; release them so no temporary home keeps a file open. */
afterEach(closeReadDbs);

describe("dashboard-turn-board", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-05T10:00:00Z");
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;

	let home: string;
	beforeEach(() => {
		home = tempDir("jabbu-turn-board-");
	});
	/** A home with only a database: the turns section is under test, the other sections may fail. */
	function deps(): SnapshotDeps {
		return stubSnapshotDeps({
			homeDir: home,
			now: () => NOW,
		});
	}

	interface Row {
		origin: string;
		text: string;
		state: string;
		createdAt: number;
		dispatchedAt?: number | null;
		lastEventAt?: number | null;
		opRef?: string;
		/** Platform message id; a Discord snowflake id dates the row by its send time. */
		id?: string;
	}

	/** Origins and their inbound rows, written through raw SQL after the schema exists. */
	function seed(rows: Row[], dir = home): void {
		const dbPath = join(dir, "jabbu.db");
		openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
		const db = new Database(dbPath, { strict: true });
		for (const origin of new Set(rows.map((row) => row.origin))) {
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
				origin,
				join(dir, "sessions", encodeURIComponent(origin)),
				NOW,
			]);
		}
		for (const [index, row] of rows.entries()) {
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, last_event_at, thread_ref, op_ref)
			 VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
				[
					row.id ?? `m${index}`,
					row.origin,
					row.text,
					row.state,
					row.createdAt,
					row.dispatchedAt ?? null,
					row.lastEventAt ?? null,
					`${row.origin.split("/")[2]}:1000000000000000${index}`,
					row.opRef ?? null,
				],
			);
		}
		db.close();
	}

	/** The short names (`CA`…) of the test channels `300000000000000001`… used in the conversations below. */
	const CHANNEL_CODES = ["", "CA", "CB", "CC", "CD", "CE", "CF", "CS", "CX"];
	const codeOf = (originKey: string): string | undefined => CHANNEL_CODES[Number(originKey.split("/")[2]?.slice(-1))];

	/** AC-1's six conversations A–F. */
	const SIX: Row[] = [
		{
			origin: "discord/ch/300000000000000001/t/100000000000000001",
			text: "A 요청",
			state: "dispatched",
			createdAt: NOW - 5 * MINUTE,
			dispatchedAt: NOW - 5 * MINUTE,
			lastEventAt: NOW - MINUTE,
		},
		{
			origin: "discord/ch/300000000000000002/t/100000000000000001",
			text: "B 첫 요청",
			state: "answered",
			createdAt: NOW - 3 * HOUR,
			dispatchedAt: NOW - 3 * HOUR,
		},
		{
			origin: "discord/ch/300000000000000002/t/100000000000000001",
			text: "B 실패",
			state: "failed_notified",
			createdAt: NOW - HOUR,
			dispatchedAt: NOW - HOUR,
		},
		{
			origin: "discord/ch/300000000000000003/t/100000000000000001",
			text: "C 오래됨",
			state: "answered",
			createdAt: NOW - 31 * HOUR,
			dispatchedAt: NOW - 31 * HOUR,
			lastEventAt: NOW - 30 * HOUR,
		},
		{
			origin: "discord/ch/300000000000000004/t/100000000000000001",
			text: "D 끝남",
			state: "answered",
			createdAt: NOW - 3 * HOUR,
			dispatchedAt: NOW - 3 * HOUR,
			lastEventAt: NOW - 2 * HOUR,
		},
		{
			origin: "discord/ch/300000000000000005/t/100000000000000001",
			text: "E 긴 턴",
			state: "answered",
			createdAt: NOW - 25 * HOUR,
			dispatchedAt: NOW - 25 * HOUR,
			lastEventAt: NOW - HOUR,
		},
		{
			origin: "discord/ch/300000000000000006/t/100000000000000001",
			text: "F 멈춤",
			state: "dispatched",
			createdAt: NOW - 21 * MINUTE,
			dispatchedAt: NOW - 20 * MINUTE,
		},
		{
			origin: "discord/ch/300000000000000006/t/100000000000000001",
			text: "F 새 요청",
			state: "pending",
			createdAt: NOW - MINUTE,
		},
	];

	const threadsOf = (snapshot: DashboardSnapshot) => {
		if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
		return snapshot.turns.threads;
	};

	/** The detail tab bar of a page: whether it is hidden, its button words and the selected one. */
	function tabsOf(html: string): { hidden: boolean; words: string[]; selected: string[] } {
		const match = /<div id="detail-tabs"([^>]*)>([\s\S]*?)<\/div>/.exec(html);
		if (match === null) throw new Error("no detail tabs");
		const buttons = [...(match[2] ?? "").matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].filter(
			(button) => !/\shidden\b/.test(button[1] ?? ""),
		);
		return {
			hidden: /\shidden\b/.test(match[1] ?? ""),
			words: buttons.map((button) => button[2] ?? ""),
			selected: buttons
				.filter((button) => (button[1] ?? "").includes('aria-selected="true"'))
				.map((button) => button[2] ?? ""),
		};
	}

	describe("turn board snapshot", () => {
		test("AC-1: threads sort into attention·working·done by their turns; one past 24 hours is gone", async () => {
			seed(SIX);
			const threads = threadsOf(await buildSnapshot(deps()));
			const column = Object.fromEntries(threads.map((thread) => [codeOf(thread.originKey), thread.column]));
			expect(column).toEqual({ CA: "working", CB: "attention", CD: "done", CE: "done", CF: "attention" });
			const f = threads.find((thread) => codeOf(thread.originKey) === "CF");
			expect([f?.openCount, f?.stalledCount, f?.turnCount, f?.latest.state, f?.title]).toEqual([
				2,
				1,
				2,
				"pending",
				"F 멈춤",
			]);
		});

		test("a sending row (mid prompt or steer) shows as a running turn: dispatched, its thread working", async () => {
			const chat = "discord/ch/300000000000000001/t/100000000000000001";
			seed([{ origin: chat, text: "보내는 중인 요청", state: "sending", createdAt: NOW - MINUTE }]);
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
			expect(snapshot.turns.items.map((turn) => [turn.state, turn.waitReason])).toEqual([["dispatched", null]]);
			const thread = snapshot.turns.threads.find((item) => item.originKey === chat);
			expect([thread?.column, thread?.openCount, thread?.latest.state]).toEqual(["working", 1, "dispatched"]);
		});

		test("r63 F5: a backfilled turn shows its send time, not its ingest time", async () => {
			const chat = "discord/ch/300000000000000001/t/100000000000000001";
			seed([
				{
					origin: chat,
					text: "늦게 읽힌 요청",
					state: "dispatched",
					createdAt: NOW,
					dispatchedAt: NOW,
					id: `300000000000000001:${snowflakeAt(NOW - 3 * HOUR)}`,
				},
			]);
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
			const [turn] = snapshot.turns.items;
			expect(turn?.createdAt).toBe(localIso(NOW - 3 * HOUR, "Asia/Seoul"));
			expect(turn?.ageMs).toBe(3 * HOUR);
		});

		test("an uncertain row keeps its thread open and in attention, shows as 전달 불확실 and counts on a lane", async () => {
			const LANE = "jabbu/work/fix-login";
			const chat = "discord/ch/300000000000000001/t/100000000000000001";
			seed([
				{ origin: chat, text: "읽었는지 모르는 요청", state: "uncertain", createdAt: NOW - 5 * MINUTE },
				{ origin: LANE, text: "레인 입력", state: "uncertain", createdAt: NOW - 4 * MINUTE },
				{ origin: LANE, text: "레인 입력 2", state: "uncertain", createdAt: NOW - 3 * MINUTE },
			]);
			const db = new Database(join(home, "jabbu.db"), { strict: true });
			db.run(
				`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
			 VALUES ('fix-login', '로그인 고치기', '300000000000000001:100000000000000009', ?, '/srv/repo-l-1', '/srv/s', 'working', '[]', '{}', ?, ?)`,
				[LANE, NOW, NOW],
			);
			db.close();
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
			expect(snapshot.turns.items.map((turn) => turn.state)).toEqual(["uncertain", "uncertain", "uncertain"]);
			const thread = snapshot.turns.threads.find((item) => item.originKey === chat);
			expect([thread?.column, thread?.openCount, thread?.latest.state]).toEqual(["attention", 1, "uncertain"]);
			if (!snapshot.lanes.ok) throw new Error(`lanes section failed: ${snapshot.lanes.error}`);
			expect(snapshot.lanes.items.map((lane) => [lane.name, lane.uncertainCount])).toEqual([["fix-login", 2]]);
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			expect(html).toContain("전달 불확실");
			expect(renderDashboardMain(snapshot, undefined, NOW, { view: "lanes" })).toContain("보류 2건");
		});

		test("a closed lane's last failure leaves 확인 필요; a done-claimed lane's silent turn is not stalled", async () => {
			const [closed, claimed, open] = ["jabbu/work/old", "jabbu/work/claimed", "jabbu/work/live"];
			seed([
				{
					origin: closed,
					text: "폐기된 레인",
					state: "failed_notified",
					createdAt: NOW - HOUR,
					dispatchedAt: NOW - HOUR,
				},
				{ origin: open, text: "열린 레인", state: "failed_notified", createdAt: NOW - HOUR, dispatchedAt: NOW - HOUR },
				{
					origin: claimed,
					text: "판정 대기",
					state: "dispatched",
					createdAt: NOW - 40 * MINUTE,
					dispatchedAt: NOW - 40 * MINUTE,
				},
			]);
			const db = new Database(join(home, "jabbu.db"), { strict: true });
			const lanes: Array<[string, string, string]> = [
				["old", closed, "closed"],
				["claimed", claimed, "done-claimed"],
				["live", open, "working"],
			];
			for (const [name, origin, status] of lanes)
				db.run(
					`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
				 VALUES (?, ?, ?, ?, '/srv/repo', '/srv/s', ?, '[]', '{}', ?, ?)`,
					[name, name, `300000000000000009:${name}`, origin, status, NOW, NOW],
				);
			db.close();
			const threads = threadsOf(await buildSnapshot(deps()));
			const shown = [closed, open, claimed].map((key) => threads.find((t) => t.originKey === key));
			expect(shown.map((thread) => [thread?.column, thread?.stalledCount])).toEqual([
				["done", 0],
				["attention", 0],
				["working", 0],
			]);
		});

		test("a lane's progress evidence shows as the row tooltip; a lane without it has none", async () => {
			const LANE = "jabbu/work/proof";
			seed([]);
			const db = new Database(join(home, "jabbu.db"), { strict: true });
			const insert = `INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
			 VALUES (?, ?, ?, ?, '/srv/repo-l-1', '/srv/s', 'working', '[]', ?, ?, ?)`;
			db.run(insert, [
				"with-proof",
				"증거 있는 레인",
				"300000000000000001:100000000000000011",
				`${LANE}-a`,
				JSON.stringify({ milestoneEvidence: { file: "logs/run.txt", sha256: "ab".repeat(32) } }),
				NOW,
				NOW,
			]);
			db.run(insert, [
				"no-proof",
				"증거 없는 레인",
				"300000000000000001:100000000000000012",
				`${LANE}-b`,
				"{}",
				NOW,
				NOW - 1,
			]);
			db.close();
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.lanes.ok) throw new Error(`lanes section failed: ${snapshot.lanes.error}`);
			expect(snapshot.lanes.items.map((lane) => [lane.name, lane.evidence?.file])).toEqual([
				["with-proof", "logs/run.txt"],
				["no-proof", undefined],
			]);
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "lanes" });
			expect(html).toContain(`<span title="진행 증거: logs/run.txt sha256 ${"ab".repeat(32)}">with-proof`);
			expect(html.match(/진행 증거/g)).toHaveLength(1);
		});

		test("messages steered into one running turn read as one run with merged messages, not a queue", async () => {
			const origin = "discord/ch/300000000000000007/t/100000000000000001";
			const sent = (text: string, ago: number, opRef: string): Row => ({
				origin,
				text,
				state: "dispatched",
				createdAt: NOW - ago,
				dispatchedAt: NOW - ago,
				lastEventAt: NOW - MINUTE,
				opRef,
			});
			seed([
				sent("추천대로", 40 * MINUTE, "op-a"),
				sent("카톡방로그 상관없음", 39 * MINUTE, "op-a"),
				sent("엥 왜멈첫대너", 2 * MINUTE, "op-a"),
				{ origin, text: "그 다음 것", state: "pending", createdAt: NOW - MINUTE },
			]);
			const snapshot = await buildSnapshot(deps());
			const [thread] = threadsOf(snapshot);
			expect([thread?.openCount, thread?.runCount, thread?.pendingCount]).toEqual([4, 1, 1]);
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			expect(html).toContain("<span>실행 1 · 합쳐진 메시지 3 · 대기 1</span>");
			expect(renderItemDetail(snapshot, "turns", origin)).toContain(
				"<dt>턴</dt><dd>4 · 실행 1 · 합쳐진 메시지 3 · 대기 1</dd>",
			);
		});

		test("AC-2: past the masked 80-char line no inbound body reaches the snapshot JSON, open or finished", async () => {
			const body = (n: number): string => `${"가".repeat(80)} BODY-TAIL-${n}-must-not-leak 그 뒤 본문`;
			seed([
				{
					origin: "discord/ch/300000000000000008/t/100000000000000001",
					text: body(1),
					state: "answered",
					createdAt: NOW - 3 * HOUR,
					dispatchedAt: NOW - 3 * HOUR,
				},
				{
					origin: "discord/ch/300000000000000008/t/100000000000000001",
					text: body(2),
					state: "failed_notified",
					createdAt: NOW - 2 * HOUR,
					dispatchedAt: NOW - 2 * HOUR,
				},
				{
					origin: "discord/ch/300000000000000008/t/100000000000000001",
					text: body(3),
					state: "dispatched",
					createdAt: NOW - HOUR,
					dispatchedAt: NOW - HOUR,
					lastEventAt: NOW - MINUTE,
				},
				{
					origin: "discord/ch/300000000000000008/t/100000000000000001",
					text: body(4),
					state: "pending",
					createdAt: NOW - MINUTE,
				},
				{
					origin: "discord/dm/200000000000000001",
					text: body(5),
					state: "answered",
					createdAt: NOW - HOUR,
					dispatchedAt: NOW - HOUR,
				},
			]);
			const snapshot = await buildSnapshot(deps());
			expect(threadsOf(snapshot)).toHaveLength(2);
			const json = JSON.stringify(snapshot);
			for (const n of [1, 2, 3, 4, 5]) {
				const tail = Array.from(body(n)).slice(80).join("");
				expect(json).not.toContain(tail);
				expect(json).not.toContain(`BODY-TAIL-${n}`);
			}
			expect(json).toContain(`${"가".repeat(79)}…`);
		});

		test("Discord origins: a DM card reads DM, a server thread card names Discord and its channel", async () => {
			const dm = "discord/dm/123456789012345678";
			const thread = "discord/ch/111111111111111111/t/222222222222222222";
			const main = "discord/ch/111111111111111111";
			seed([
				{ origin: dm, text: "디스코드 DM", state: "answered", createdAt: NOW - HOUR, dispatchedAt: NOW - HOUR },
				{ origin: thread, text: "디스코드 스레드", state: "answered", createdAt: NOW - HOUR, dispatchedAt: NOW - HOUR },
				{
					origin: main,
					text: "디스코드 채널 메인",
					state: "answered",
					createdAt: NOW - HOUR,
					dispatchedAt: NOW - HOUR,
				},
				{ origin: "slack/dm/UY", text: "슬랙 DM", state: "answered", createdAt: NOW - HOUR, dispatchedAt: NOW - HOUR },
			]);
			const snapshot = await buildSnapshot(deps());
			expect(
				threadsOf(snapshot)
					.map((t) => t.originKey)
					.sort(),
			).toEqual([dm, main, thread, "slack/dm/UY"].sort());
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			const eyebrow = (key: string): string => {
				const at = html.indexOf(`data-row="${key}"`);
				if (at < 0) throw new Error(`no card ${key}`);
				const start = html.indexOf('<p class="card-eyebrow">', at);
				return html.slice(start, html.indexOf("</p>", start)).replace(/<[^>]*>/g, "");
			};
			expect(eyebrow(dm)).toEndWith(" · DM");
			expect(eyebrow("slack/dm/UY")).toEndWith(" · DM");
			expect(eyebrow(thread)).toEndWith(" · Discord 111111111111111111");
			expect(eyebrow(main)).toEndWith(" · Discord 111111111111111111 채널 메인");
		});
	});

	describe("turn board model chip", () => {
		test("threads carry the session model; the card and the detail draw its chip, a fallback with 폴백, none without", async () => {
			seed([
				{
					origin: "discord/ch/300000000000000001/t/100000000000000001",
					text: "A",
					state: "answered",
					createdAt: NOW - MINUTE,
				},
				{
					origin: "discord/ch/300000000000000002/t/100000000000000001",
					text: "B",
					state: "answered",
					createdAt: NOW - MINUTE,
				},
				{
					origin: "discord/ch/300000000000000003/t/100000000000000001",
					text: "C",
					state: "answered",
					createdAt: NOW - MINUTE,
				},
			]);
			const write = (origin: string, lines: unknown[]): void => {
				const dir = join(home, "sessions", encodeURIComponent(origin));
				mkdirSync(dir, { recursive: true });
				appendFileSync(join(dir, "s.jsonl"), lines.map((value) => `${JSON.stringify(value)}\n`).join(""));
			};
			const opus = [
				{ type: "model_change", model: "anthropic/claude-opus-5-5", resolvedModelIsFallback: false },
				{ type: "thinking_level_change", thinkingLevel: "high", configured: null },
				{ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5" } },
			];
			write("discord/ch/300000000000000001/t/100000000000000001", opus);
			write("discord/ch/300000000000000002/t/100000000000000001", [
				...opus,
				{ type: "model_change", role: "fallback", model: "zai/glm-5.3", resolvedModelIsFallback: true },
			]);
			const snapshot = await buildSnapshot(deps());
			const model = Object.fromEntries(threadsOf(snapshot).map((thread) => [codeOf(thread.originKey), thread.model]));
			expect(model).toEqual({
				CA: { model: "anthropic/claude-opus-5-5", thinking: "high", fallback: false },
				CB: { model: "anthropic/claude-opus-5-5", thinking: "high", fallback: true },
				CC: undefined,
			});
			const cardOf = (html: string, key: string): string =>
				new RegExp(`<article class="card[^"]*"[^>]*data-row="${key}"[\\s\\S]*?</article>`).exec(html)?.[0] ?? "";
			const board = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			expect(cardOf(board, "discord/ch/300000000000000001/t/100000000000000001")).toContain(
				'<span class="badge model-chip" title="anthropic/claude-opus-5-5">claude-opus-5-5 · high</span>',
			);
			expect(cardOf(board, "discord/ch/300000000000000002/t/100000000000000001")).toContain(
				'<span class="badge model-chip is-warning" title="anthropic/claude-opus-5-5">폴백 · claude-opus-5-5 · high</span>',
			);
			expect(cardOf(board, "discord/ch/300000000000000003/t/100000000000000001")).not.toContain("model-chip");
			expect(renderItemDetail(snapshot, "turns", "discord/ch/300000000000000002/t/100000000000000001")).toContain(
				"폴백 · claude-opus-5-5 · high",
			);
			expect(renderItemDetail(snapshot, "turns", "discord/ch/300000000000000003/t/100000000000000001")).not.toContain(
				"model-chip",
			);
		});
	});

	describe("turn board page", () => {
		let stop: (() => void) | undefined;
		afterEach(() => stop?.());

		test("AC-8: ?view=turns draws three columns of cards; the thread detail has 개요·대화·트레이스 tabs, 대화 chosen", async () => {
			seed(SIX);
			const snapshot = await buildSnapshot(deps());
			const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: async () => snapshot });
			stop = () => server.stop(true);
			const base = `http://127.0.0.1:${server.port}`;
			const page = async (query: string): Promise<string> => await (await fetch(`${base}/${query}`)).text();

			const board = await page("?view=turns");
			for (const label of ["확인 필요", "진행 중", "완료"]) {
				expect(board).toMatch(new RegExp(`<section class="col" [^>]*><h2 class="col-head"><span>${label}</span>`));
			}
			expect(board).toMatch(
				/<article class="card[^"]*"[^>]*data-row="discord\/ch\/300000000000000001\/t\/100000000000000001"/,
			);

			const thread = await page(
				`?view=turns&item=${encodeURIComponent("discord/ch/300000000000000001/t/100000000000000001")}`,
			);
			expect(thread).toContain('<aside id="detail" class="detail is-open"');
			expect(tabsOf(thread)).toEqual({ hidden: false, words: ["개요", "대화", "트레이스"], selected: ["대화"] });
			expect(thread).not.toMatch(/<body class="[^"]*detail-trace/);

			const card = await page("?card=w1%3Ap1");
			expect(tabsOf(card)).toEqual({ hidden: false, words: ["개요", "대화", "plan"], selected: ["개요"] });

			// The old address of one turn: that turn's conversation, on the trace tab, with the wide panel.
			const old = await page("?view=turns&item=1");
			expect(old).toContain('<aside id="detail" class="detail is-open"');
			expect(old).toContain("discord/ch/300000000000000001/t/100000000000000001");
			expect(tabsOf(old)).toEqual({ hidden: false, words: ["개요", "대화", "트레이스"], selected: ["트레이스"] });
			expect(old).toMatch(/<body class="[^"]*detail-trace/);
		});

		test("AC-9: ?q=/?sort=/?desc= filter and sort the first paint; an unknown sort falls back (r67 F3)", async () => {
			seed(SIX);
			const snapshot = await buildSnapshot(deps());
			const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: async () => snapshot });
			stop = () => server.stop(true);
			const base = `http://127.0.0.1:${server.port}`;
			const page = async (query: string): Promise<string> => await (await fetch(`${base}/${query}`)).text();

			// q filters the first paint: only the A thread matches, before any client refresh.
			const filtered = await page("?view=turns&q=A%20%EC%9A%94%EC%B2%AD");
			expect(filtered).toContain('<span class="view-sum">검색 결과 <b>1</b>건</span>');
			expect(filtered).not.toContain("B 첫 요청");
			// list + sort=age: the freshest thread first; desc=1 turns it around.
			const rowsOf = (html: string): string[] =>
				[...html.matchAll(/<tr data-row="([^"]+)"/g)].map((match) => match[1] as string);
			const asc = rowsOf(await page("?view=turns&layout=list&sort=age"));
			const desc = rowsOf(await page("?view=turns&layout=list&sort=age&desc=1"));
			expect(asc.length).toBeGreaterThan(1);
			expect(asc).toEqual([...desc].reverse());
			expect(asc[0]).toContain("300000000000000006");
			expect(desc[0]).not.toContain("300000000000000006");
			// An unknown sort key falls back to state instead of breaking the page.
			const bogus = await page("?view=turns&layout=list&sort=bogus");
			expect(bogus).toContain('<table class="list">');
			expect(rowsOf(bogus).length).toBe(asc.length);
		});
	});

	/** A herdr conversation (no \`running\` fields) drawn before the running badge existed. */
	const HERDR_BODY = {
		turns: [
			{ role: "user", ts: 1793872680000, parts: [{ kind: "text", text: "고쳐 줘" }] },
			{
				role: "assistant",
				ts: 1793872740000,
				parts: [
					{ kind: "thinking", text: "생각 중" },
					{ kind: "tool", name: "bash", summary: "ls", output: "a\nb", error: false },
					{ kind: "tool", name: "read", summary: "x", output: "", error: true },
					{ kind: "text", text: "**끝**" },
				],
			},
		],
		cursor: "c1",
	};
	const HERDR_HTML =
		'<h3 class="h2">대화</h3><button class="more" type="button" data-before="c1">이전 대화 더 보기</button><article class="turn is-user"><p class="turn-head"><b>나</b><span>2분 전</span></p><div class="md"><p>고쳐 줘</p></div></article><article class="turn"><p class="turn-head"><b>omp</b><span>1분 전</span></p><details class="fold"><summary>생각</summary><div class="md"><p>생각 중</p></div></details><details class="fold tool-call"><summary><code class="mono"><b>bash</b></code> <span>ls</span> <span class="badge is-success">완료</span></summary><pre class="md-code"><code>a\nb</code></pre></details><details class="fold tool-call"><summary><code class="mono"><b>read</b></code> <span>x</span> <span class="badge is-danger">실패</span></summary><p class="turn-note">출력 없음</p></details><div class="md"><p><strong>끝</strong></p></div></article>';

	describe("conversation renderer", () => {
		test("a tool output cut at 4000 units inside an emoji drops only the orphaned half and keeps the omitted count", () => {
			const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
			const render = (output: string): string =>
				renderConversation(
					{ turns: [{ role: "assistant", ts: NOW, parts: [{ kind: "tool", name: "bash", summary: "ls", output }] }] },
					"omp",
					renderMarkdown,
					NOW,
				);
			const split = render(`${"x".repeat(3_999)}😀 끝`);
			expect(lone.test(split)).toBe(false);
			expect(split).toContain(`<code>${"x".repeat(3_999)}</code>`);
			expect(split).toContain("… 4자 생략");
			expect(render(`${"x".repeat(3_998)}😀 끝`)).toContain(`<code>${"x".repeat(3_998)}😀</code>`);
		});

		test("AC-9: a tool part without its result reads 진행 중; herdr conversations draw exactly as before", () => {
			const running = renderConversation(
				{
					turns: [
						{
							role: "assistant",
							ts: NOW,
							parts: [{ kind: "tool", name: "bash", summary: "ls", output: "", running: true }],
						},
					],
				},
				"omp",
				renderMarkdown,
				NOW,
			);
			expect(running).toContain('<span class="badge is-info">진행 중</span>');
			expect(running).not.toContain(">완료<");
			expect(renderConversation(HERDR_BODY, "omp", renderMarkdown, NOW)).toBe(HERDR_HTML);
		});

		test("a failed older-page read keeps the read turns: only the first read wipes, the retry stays (r67 F2)", () => {
			// The renderer puts the retry affordance on the page (the button the client disables while it reads).
			expect(HERDR_HTML).toContain('<button class="more" type="button" data-before="c1">이전 대화 더 보기</button>');
			// boot() has no DOM harness in-repo (it needs a real browser), so the shipped failure path is pinned by
			// its shape, the same way the fetch-timeout test pins its call sites: an older-page failure must not
			// replace the read turns with one line — it re-enables the button and toasts, and only the first read
			// wipes the conversation.
			expect(BOOT_CLIENT).toContain('if (mode === "first") note(conv, failed);');
			expect(BOOT_CLIENT).toContain('const more = conv.querySelector("[data-before]");');
			expect(BOOT_CLIENT).toContain("if (more) more.disabled = false;");
			expect(BOOT_CLIENT).toContain("showToast(failed);");
			expect(BOOT_CLIENT).not.toContain('if (mode !== "refresh") note(conv, failed);');
		});
	});

	const iso = (ms: number): string => new Date(ms).toISOString();
	const put = (file: string, entry: unknown): void => appendFileSync(file, `${JSON.stringify(entry)}\n`);
	const user = (id: string, at: number, text: string) => ({
		type: "message",
		id,
		timestamp: iso(at),
		message: { role: "user", content: [{ type: "text", text }] },
	});
	const assistant = (id: string, at: number, content: unknown[]) => ({
		type: "message",
		id,
		timestamp: iso(at),
		message: { role: "assistant", content },
	});
	const toolResult = (callId: string, at: number, text: string, isError = false) => ({
		type: "message",
		id: `r-${callId}`,
		timestamp: iso(at),
		message: { role: "toolResult", toolCallId: callId, toolName: "x", isError, content: [{ type: "text", text }] },
	});
	const ORIGIN = "discord/ch/300000000000000007/t/100000000000000009";

	/** A conversation whose session file (in its `session_dir`) is returned, empty. */
	function session(): string {
		seed([{ origin: ORIGIN, text: "요청", state: "dispatched", createdAt: NOW - HOUR, dispatchedAt: NOW - HOUR }]);
		const dir = join(home, "sessions", encodeURIComponent(ORIGIN));
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "s.jsonl");
		put(file, { type: "session", timestamp: iso(NOW - HOUR) });
		return file;
	}

	type Body = { turns: Array<{ role: string; parts: Array<Record<string, unknown>> }>; cursor?: string };

	describe("api/thread/conversation", () => {
		let stop: (() => void) | undefined;
		afterEach(() => stop?.());

		function serve(withReader = true): string {
			const snapshot = async (): Promise<DashboardSnapshot> => {
				throw new Error("not asked");
			};
			const server = startDashboardServer({
				port: 0,
				hostname: "127.0.0.1",
				snapshot,
				...(withReader
					? { conversation: (origin: string, before?: string) => readThreadConversation(home, origin, before) }
					: {}),
			});
			stop = () => server.stop(true);
			return `http://127.0.0.1:${server.port}`;
		}
		const ask = async (base: string, query: string): Promise<[number, unknown]> => {
			const response = await fetch(`${base}/x/api/thread/conversation?${query}`);
			return [response.status, await response.json()];
		};

		test("AC-3: user text, model text, thinking and tool calls with their results become the renderer's parts", async () => {
			const file = session();
			put(file, user("u1", NOW - 50 * MINUTE, "질문"));
			put(
				file,
				assistant("a1", NOW - 49 * MINUTE, [
					{ type: "text", text: "답 글" },
					{ type: "thinking", thinking: "생각 글" },
					{ type: "toolCall", id: "c1", name: "read", arguments: { i: "Reading the log", path: "/x" } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "ls   -la" } },
					{ type: "toolCall", id: "c3", name: "bash", arguments: { i: "Breaking" } },
					{ type: "toolCall", id: "c4", name: "bash", arguments: { i: "Still going" } },
					{ type: "toolCall", id: "c5", name: "grep", arguments: { pattern: "x" }, intent: "Finding x" },
				]),
			);
			put(file, toolResult("c5", NOW - 48 * MINUTE, "hit"));
			put(file, toolResult("c1", NOW - 48 * MINUTE, "file body"));
			put(file, toolResult("c2", NOW - 48 * MINUTE, "total 0"));
			put(file, toolResult("c3", NOW - 48 * MINUTE, "boom", true));
			const [status, body] = await ask(serve(), `origin=${encodeURIComponent(ORIGIN)}`);
			expect(status).toBe(200);
			const { turns, cursor } = body as Body;
			expect(cursor).toBeUndefined();
			expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant"]);
			expect(turns[0]?.parts).toEqual([{ kind: "text", text: "질문" }]);
			expect(turns[1]?.parts).toEqual([
				{ kind: "text", text: "답 글" },
				{ kind: "thinking", text: "생각 글" },
				{ kind: "tool", name: "read", summary: "Reading the log", output: "file body", error: false },
				{ kind: "tool", name: "bash", summary: '{"command":"ls -la"}', output: "total 0", error: false },
				{ kind: "tool", name: "bash", summary: "Breaking", output: "boom", error: true },
				{ kind: "tool", name: "bash", summary: "Still going", output: "", error: false, running: true },
				{ kind: "tool", name: "grep", summary: "Finding x", output: "hit", error: false },
			]);
		});

		test("AC-4: a token in any text of the session never reaches the answer", async () => {
			const file = session();
			const token = "xoxb-TEST-0";
			put(file, user("u1", NOW - 50 * MINUTE, `토큰 ${token}`));
			put(
				file,
				assistant("a1", NOW - 49 * MINUTE, [
					{ type: "text", text: `글 ${token}` },
					{ type: "thinking", thinking: `생각 ${token}` },
					{ type: "toolCall", id: "c1", name: "bash", arguments: { i: `Using ${token}` } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: `echo ${token}` } },
				]),
			);
			put(file, toolResult("c1", NOW - 48 * MINUTE, `out ${token}`));
			put(file, toolResult("c2", NOW - 48 * MINUTE, `out ${token}`));
			const [status, body] = await ask(serve(), `origin=${encodeURIComponent(ORIGIN)}`);
			expect(status).toBe(200);
			const json = JSON.stringify(body);
			expect(json).not.toContain(token);
			expect(json).toContain("[REDACTED]");
		});

		test("AC-5: 25 dialog turns page as the last 20 with a cursor, then the first 5 without one", async () => {
			const file = session();
			for (let n = 1; n <= 25; n += 1) {
				put(file, user(`u${n}`, NOW - (60 - n) * MINUTE, `질문 ${n}`));
				put(file, assistant(`a${n}`, NOW - (60 - n) * MINUTE + 1000, [{ type: "text", text: `답 ${n}` }]));
			}
			const base = serve();
			const asked = (body: unknown): string[] =>
				(body as Body).turns.filter((turn) => turn.role === "user").map((turn) => String(turn.parts[0]?.text));
			const [, first] = await ask(base, `origin=${encodeURIComponent(ORIGIN)}`);
			expect(asked(first)).toEqual(Array.from({ length: 20 }, (_, i) => `질문 ${i + 6}`));
			const cursor = (first as Body).cursor;
			expect(cursor).toBe("u6");
			const [, rest] = await ask(base, `origin=${encodeURIComponent(ORIGIN)}&before=${cursor}`);
			expect(asked(rest)).toEqual(["질문 1", "질문 2", "질문 3", "질문 4", "질문 5"]);
			expect((rest as Body).cursor).toBeUndefined();
			expect((rest as Body).turns).toHaveLength(10);
		});

		test("AC-6: unknown origin, no session file and no reader answer 404 with their error", async () => {
			seed([{ origin: ORIGIN, text: "요청", state: "answered", createdAt: NOW - HOUR }]);
			const base = serve();
			expect(await ask(base, "origin=discord%2Fch%2F300000000000000099")).toEqual([404, { error: "unknown_origin" }]);
			expect(await ask(base, `origin=${encodeURIComponent(ORIGIN)}`)).toEqual([404, { error: "no_session" }]);
			stop?.();
			expect(await ask(serve(false), `origin=${encodeURIComponent(ORIGIN)}`)).toEqual([
				404,
				{ error: "conversation_disabled" },
			]);
		});

		test("AC-7: a task call carries only the last answer of each sub-agent it started, in tasks order", async () => {
			const file = session();
			const [t1, t2, t3, t4] = [NOW - 40 * MINUTE, NOW - 30 * MINUTE, NOW - 20 * MINUTE, NOW - 10 * MINUTE];
			const task = (id: string, names: string[]) => ({
				type: "toolCall",
				id,
				name: "task",
				arguments: { i: "Spawning", tasks: names.map((name) => ({ name, task: "x" })) },
			});
			put(file, user("u1", t1 - MINUTE, "나눠서 해 줘"));
			put(file, assistant("a1", t1, [task("k1", ["Alpha", "Beta"])]));
			put(file, toolResult("k1", t2 + MINUTE, "k1 결과"));
			put(file, assistant("a3", t3, [task("k3", ["Alpha", "Gamma"])]));
			put(file, toolResult("k3", t4 + MINUTE, "k3 결과"));
			const stem = file.replace(/\.jsonl$/, "");
			mkdirSync(stem);
			for (const [name, at] of [
				["Beta", t2],
				["Alpha", t4],
				["Gamma", t4],
				["Orphan", t2],
			] as const) {
				const sub = join(stem, `${name}.jsonl`);
				put(sub, { type: "title" });
				put(sub, { type: "session", timestamp: iso(at) });
				put(sub, assistant(`${name}-1`, at + 1000, [{ type: "text", text: `${name} 앞 글` }]));
				put(sub, user(`${name}-u`, at + 2000, `${name} 사용자 글`));
				put(sub, assistant(`${name}-2`, at + 3000, [{ type: "text", text: `${name} 마지막 글` }]));
			}
			const [status, body] = await ask(serve(), `origin=${encodeURIComponent(ORIGIN)}`);
			expect(status).toBe(200);
			const tools = (body as Body).turns.flatMap((turn) => turn.parts).filter((part) => part.kind === "tool");
			expect(tools.map((part) => part.output)).toEqual([
				"k1 결과\n\n— Beta\nBeta 마지막 글",
				"k3 결과\n\n— Alpha\nAlpha 마지막 글\n\n— Gamma\nGamma 마지막 글",
			]);
			const json = JSON.stringify(body);
			for (const gone of ["Orphan", "앞 글", "사용자 글"]) expect(json).not.toContain(gone);
		});

		test("AC-10: a script tag and a markdown image in the model's text draw as text, never as elements", () => {
			const file = session();
			put(file, user("u1", NOW - 50 * MINUTE, "<img src=x onerror=alert(1)>"));
			put(
				file,
				assistant("a1", NOW - 49 * MINUTE, [
					{ type: "text", text: "<script>alert(1)</script> 그리고 ![x](https://evil/x.png)" },
					{ type: "toolCall", id: "c1", name: "<b>bash</b>", arguments: { i: "<script>alert(2)</script>" } },
				]),
			);
			put(file, toolResult("c1", NOW - 48 * MINUTE, "<script>alert(3)</script>"));
			const answer = readThreadConversation(home, ORIGIN);
			const html = renderConversation(answer, "omp", renderMarkdown, NOW);
			expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
			expect(html).not.toMatch(/<script/i);
			expect(html).not.toMatch(/<img/i);
			expect(html).not.toContain("<b>bash</b>");
		});
	});

	describe("터미널에서 보기: watch / attach commands to paste (lane-attach 3단계)", () => {
		const LANE_ORIGIN = "jabbu/work/fix-login";

		function seedLane(): void {
			seed([
				{
					origin: "discord/ch/300000000000000001/t/100000000000000001",
					text: "대화 요청",
					state: "answered",
					createdAt: NOW - 5 * MINUTE,
				},
				{ origin: LANE_ORIGIN, text: "레인 작업", state: "dispatched", createdAt: NOW - 4 * MINUTE },
			]);
			const db = new Database(join(home, "jabbu.db"), { strict: true });
			db.run(
				`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
			 VALUES ('fix-login', '로그인 고치기', '300000000000000001:100000000000000009', ?, '/srv/repo-l-1', '/srv/s', 'working', '[]', '{}', ?, ?)`,
				[LANE_ORIGIN, NOW, NOW],
			);
			db.close();
		}

		test("AC-5: a lane shows watch and attach, a conversation watch only — no quotes or backticks — and nothing runs", async () => {
			seedLane();
			const ran: string[][] = [];
			const snapshot = await buildSnapshot({
				...deps(),
				run: async (argv) => {
					ran.push(argv);
					return { code: 1, stdout: "", timedOut: false };
				},
			});
			expect(snapshot.jabbuCli).toEqual(["bun", "/srv/jabbu/src/main.ts"]);
			const cli = "bun /srv/jabbu/src/main.ts";
			const commandsIn = (html: string): string[] =>
				[...html.matchAll(/data-copy="([^"]*)" data-copy-label="명령"/g)].map((match) => match[1] ?? "");

			const lane = renderItemDetail(snapshot, "lanes", "fix-login");
			expect(lane).toContain("터미널에서 보기");
			expect(commandsIn(lane)).toEqual([`${cli} lanes watch fix-login`, `${cli} lanes attach fix-login`]);

			// The lane's own conversation on the turn board offers the lane commands; any other conversation watch only.
			expect(commandsIn(renderItemDetail(snapshot, "turns", LANE_ORIGIN))).toEqual([
				`${cli} lanes watch fix-login`,
				`${cli} lanes attach fix-login`,
			]);
			const chat = renderItemDetail(snapshot, "turns", "discord/ch/300000000000000001/t/100000000000000001");
			expect(commandsIn(chat)).toEqual([`${cli} lanes watch discord/ch/300000000000000001/t/100000000000000001`]);
			for (const command of [...commandsIn(lane), ...commandsIn(chat)]) {
				expect(command).not.toMatch(/["'`]/);
			}
			// An argument that would need quoting drops the command instead of showing one that breaks when pasted.
			expect(
				commandsIn(
					renderItemDetail({ ...snapshot, jabbuCli: ["bun", "/srv/my jabbu/src/main.ts"] }, "lanes", "fix-login"),
				),
			).toEqual([]);
			// The page only shows the commands: building and rendering it ran no jabbu command.
			expect(ran.some((argv) => argv.some((word) => word === "lanes" || word.endsWith("main.ts")))).toBe(false);

			// The shipped client renderer draws the same panels.
			const script = SCRIPT;
			const client = new Function("document", "setInterval", `${script}\nreturn { renderItemDetail };`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as { renderItemDetail: typeof renderItemDetail };
			expect(client.renderItemDetail(snapshot, "lanes", "fix-login")).toBe(lane);
			expect(client.renderItemDetail(snapshot, "turns", "discord/ch/300000000000000001/t/100000000000000001")).toBe(
				chat,
			);
		});
	});

	describe("turn board peer installs", () => {
		const THREAD = "discord/ch/300000000000000001/t/100000000000000001";

		test("a peer's open and 24h recent turns join the board under its install; older turns and a missing peer db do not", async () => {
			seed([{ origin: THREAD, text: "bot-main 요청", state: "answered", createdAt: NOW - 10 * MINUTE }]);
			const peer = tempDir("jabbu-turn-board-peer-");
			const gone = join(peer, "missing");
			seed(
				[
					{
						origin: THREAD,
						text: "bot-a WSL 작업",
						state: "dispatched",
						createdAt: NOW - 3 * MINUTE,
						dispatchedAt: NOW - 3 * MINUTE,
					},
					{
						origin: "discord/ch/300000000000000002/t/100000000000000002",
						text: "끝난 일",
						state: "answered",
						createdAt: NOW - HOUR,
					},
					{
						origin: "discord/ch/300000000000000003/t/100000000000000003",
						text: "오래된 끝난 일",
						state: "answered",
						createdAt: NOW - 30 * HOUR,
					},
				],
				peer,
			);
			const peers = resolvePeers(
				{
					port: 1,
					peerHomes: [
						{ name: "bot-a", home: peer },
						{ name: "bot-b", home: gone },
					],
				},
				"Asia/Seoul",
			);
			const snapshot = await buildSnapshot({ ...deps(), peers });
			if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
			const peerThreads = snapshot.turns.threads.filter((thread) => thread.install === "bot-a");
			expect(peerThreads.map((thread) => [thread.originKey, thread.column, thread.latest.preview])).toEqual([
				[`bot-a:${THREAD}`, "working", "bot-a WSL 작업"],
				["bot-a:discord/ch/300000000000000002/t/100000000000000002", "done", "끝난 일"],
			]);
			expect(snapshot.turns.items.filter((turn) => turn.install === "bot-a").map((turn) => turn.blocksRestart)).toEqual(
				[false],
			);
			// The own thread with the same Discord thread stays its own card.
			expect(snapshot.turns.threads.some((thread) => thread.install === undefined && thread.originKey === THREAD)).toBe(
				true,
			);
			expect(snapshot.turns.peerErrors?.map((error) => error.install)).toEqual(["bot-b"]);

			const page = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			expect(page).toContain("bot-a · bot-a WSL 작업");
			expect(page).toContain("Discord 300000000000000001");
			// r67 F1: a peer whose turns could not be read is named on the turns view, not silently dropped.
			expect(page).toContain("읽기 실패");
			expect(page).toContain("bot-b 턴을 읽지 못함(jabbu.db가 없음)");

			// UX-002: opening a peer thread shows 개요 + 대화 tabs (no 트레이스), while own thread keeps all three.
			const peerHtml = renderDashboardPage(snapshot, { view: "turns", item: `bot-a:${THREAD}` });
			expect(tabsOf(peerHtml)).toEqual({ hidden: false, words: ["개요", "대화"], selected: ["대화"] });
			expect(peerHtml).not.toMatch(/id="detail-conv"[^>]*hidden/);
			expect(peerHtml).not.toContain("피어 설치본 대화는 개요와 최근 턴 목록만 표시됩니다.");
			expect(renderItemDetail(snapshot, "turns", `bot-a:${THREAD}`)).toContain('class="turn-recent-item" disabled>');
			const ownHtml = renderDashboardPage(snapshot, { view: "turns", item: THREAD });
			expect(tabsOf(ownHtml)).toEqual({ hidden: false, words: ["개요", "대화", "트레이스"], selected: ["대화"] });

			// UX-007: search updates view-sum count and URL helpers round-trip q, sort, and desc.
			const missed = renderDashboardMain(snapshot, undefined, NOW, { view: "turns", q: "없는검색어" });
			expect(missed).toContain('<span class="view-sum">검색 결과 <b>0</b>건</span>');
			const built = buildUrlState(
				"http://127.0.0.1:7331/",
				{ view: "turns", layout: "list", stale: false, q: "bot-a", sort: "turns", desc: true, bot: "bot-a" },
				null,
			);
			expect(parseUrlState(built.search)).toMatchObject({
				view: "turns",
				layout: "list",
				q: "bot-a",
				sort: "turns",
				desc: true,
				bot: "bot-a",
			});
			// r67 F3: the bot filter rides in the URL on the turns view and is dropped elsewhere.
			expect(
				buildUrlState(
					"http://127.0.0.1:7331/",
					{ view: "inbox", layout: "", stale: false, q: "", sort: "", desc: false, bot: "bot-a" },
					null,
				).search,
			).not.toContain("bot=");
		});
	});

	describe("turn board batched queries", () => {
		const keyOf = (n: number): string => `discord/ch/30000000000000${String(n).padStart(4, "0")}/t/100000000000000001`;
		const sectionDeps = (sessionModel: TurnsSectionDeps["sessionModel"] = () => undefined): TurnsSectionDeps => ({
			now: NOW,
			iso: (ms) => localIso(ms, "Asia/Seoul"),
			draining: false,
			frozen: false,
			activeJobs: [],
			sessionModel,
		});
		/** A read-only handle that records the SQL of every query it prepares. */
		function counted(path: string) {
			const db = new Database(path, { readonly: true, strict: true });
			const sqls: string[] = [];
			const query = db.query.bind(db);
			Object.defineProperty(db, "query", {
				value: (sql: string) => {
					sqls.push(sql);
					return query(sql);
				},
			});
			return { db, sqls };
		}
		/** `count` answered rows within an hour, the oldest one `pending`. */
		const spread = (origin: string, count: number, label: string): Row[] =>
			Array.from({ length: count }, (_, i) => ({
				origin,
				text: i === 0 ? `${label} oldest` : `${label} ${i}`,
				state: i === 0 ? "pending" : "answered",
				createdAt: NOW - 50 * MINUTE + i * MINUTE,
			}));

		test("a board with no thread returns before any batch query, with or without tables", () => {
			seed([]);
			const { db, sqls } = counted(join(home, "jabbu.db"));
			expect(buildTurnsSection(db, sectionDeps())).toEqual({ items: [], threads: [] });
			db.close();
			expect(sqls.filter((sql) => /origin_key IN \(|json_each\(|inbound_id IN \(/.test(sql))).toHaveLength(0);

			const bare = new Database(join(tempDir("jabbu-turn-board-bare-"), "jabbu.db"), { strict: true });
			expect(buildTurnsSection(bare, sectionDeps())).toEqual({ items: [], threads: [] });
			bare.close();
		});

		test("threads of 19, 20 and 21 rows agree on recent, title, counts and column across the recent cap", async () => {
			seed([19, 20, 21].flatMap((n) => spread(keyOf(n), n, `n${n}`)));
			const snapshot = await buildSnapshot(deps());
			const threads = threadsOf(snapshot);
			expect(threads).toHaveLength(3);
			for (const n of [19, 20, 21]) {
				const thread = threads.find((t) => t.originKey === keyOf(n));
				if (thread === undefined) throw new Error(`thread ${n} missing`);
				expect(thread.recent).toHaveLength(Math.min(n, 20));
				expect(thread.title).toBe(`n${n} oldest`);
				expect([thread.turnCount, thread.runCount, thread.openCount, thread.column]).toEqual([n, 0, 1, "working"]);
			}
		});

		test("rows created in the same millisecond keep inbound_id order: newest first in recent, lowest id as the title", async () => {
			seed(
				Array.from({ length: 25 }, (_, i) => ({
					origin: keyOf(1),
					text: `tie ${i}`,
					state: "answered",
					createdAt: NOW - MINUTE,
				})),
			);
			const [thread] = threadsOf(await buildSnapshot(deps()));
			expect(thread?.recent.map((turn) => turn.preview)).toEqual(Array.from({ length: 20 }, (_, i) => `tie ${24 - i}`));
			expect([thread?.title, thread?.turnCount]).toEqual(["tie 0", 25]);
		});

		test("a peer thread past the recent cap keeps its oldest title and open count", async () => {
			seed([]);
			const peer = tempDir("jabbu-turn-board-peer-");
			seed(spread(keyOf(1), 22, "peer"), peer);
			const peers = resolvePeers({ port: 1, peerHomes: [{ name: "bot-a", home: peer }] }, "Asia/Seoul");
			const snapshot = await buildSnapshot({ ...deps(), peers });
			const thread = threadsOf(snapshot).find((t) => t.install === "bot-a");
			expect(thread?.originKey).toBe(`bot-a:${keyOf(1)}`);
			expect(thread?.recent).toHaveLength(20);
			expect(thread?.title).toBe("bot-a · peer oldest");
			expect(thread?.openCount).toBe(1);
		});

		test("a ledger without the origins model columns still lists the thread, with no model", () => {
			const path = join(home, "old.db");
			const db = new Database(path, { strict: true });
			db.run("CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER, session_dir TEXT, updated_at INTEGER)");
			db.run(`CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT, origin_key TEXT,
				text_ref TEXT, thread_ref TEXT, state TEXT, created_at INTEGER, dispatched_at INTEGER, last_event_at INTEGER, op_ref TEXT)`);
			db.run("INSERT INTO origins VALUES (?, 1, '/sessions/x', ?)", [keyOf(1), NOW]);
			db.run(
				"INSERT INTO inbound (platform_message_id, origin_key, text_ref, state, created_at) VALUES ('m0', ?, 'old', 'answered', ?)",
				[keyOf(1), NOW - MINUTE],
			);
			const { threads } = buildTurnsSection(
				db,
				sectionDeps(() => ({ model: "m", thinking: null, fallback: false })),
			);
			db.close();
			expect(threads).toHaveLength(1);
			expect(threads[0]?.model).toBeUndefined();
		});

		test("a session model that throws for one origin leaves only that thread without a model", async () => {
			seed(
				["answered", "answered"].map((state, i) => ({
					origin: keyOf(i + 1),
					text: `t${i}`,
					state,
					createdAt: NOW - MINUTE,
				})),
			);
			const { db } = counted(join(home, "jabbu.db"));
			const { threads } = buildTurnsSection(
				db,
				sectionDeps((origin) => {
					if (origin.sessionDir.includes(encodeURIComponent(keyOf(1)))) throw new Error("unreadable session");
					return { model: "m", thinking: null, fallback: false };
				}),
			);
			db.close();
			expect(threads.map((t) => [t.originKey, t.model?.model])).toEqual(
				expect.arrayContaining([
					[keyOf(1), undefined],
					[keyOf(2), "m"],
				]),
			);
			expect(threads).toHaveLength(2);
		});

		test("the query count does not grow with the number of threads", () => {
			seed(spread(keyOf(1), 25, "solo"));
			const other = tempDir("jabbu-turn-board-many-");
			seed(Array.from({ length: 30 }, (_, t) => spread(keyOf(t + 1), t < 15 ? 25 : 10, `thread${t}`)).flat(), other);
			const a = counted(join(home, "jabbu.db"));
			buildTurnsSection(a.db, sectionDeps());
			a.db.close();
			const b = counted(join(other, "jabbu.db"));
			const board = buildTurnsSection(b.db, sectionDeps());
			b.db.close();
			for (const { sqls } of [a, b]) {
				expect(sqls.filter((sql) => sql.includes("origin_key = ?"))).toHaveLength(0);
				const batches = sqls.filter((sql) => /origin_key IN \(|json_each\(|inbound_id IN \(/.test(sql));
				expect(batches.length).toBeGreaterThan(0);
				expect(batches.length).toBeLessThanOrEqual(5);
			}
			expect(b.sqls).toHaveLength(a.sqls.length);
			expect(board.threads).toHaveLength(30);
		});
	});
});

describe("dashboard-turn-rows", () => {
	const tempDir = useTempDirs();

	// The turn board reads a thread's first row and its open rows from its recent rows when those are the whole thread,
	// and from the ledger when the thread is longer: both ways must show the same card.

	const NOW = Date.parse("2026-11-05T10:00:00Z");
	const MINUTE = 60_000;

	let home: string;
	beforeEach(() => {
		home = tempDir("jabbu-turn-rows-");
	});
	/** One origin per distinct key and its inbound rows, written through raw SQL after the schema exists. */
	function seed(rows: Array<{ origin: string; text: string; state: string; createdAt: number }>): void {
		const dbPath = join(home, "jabbu.db");
		openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
		const db = new Database(dbPath, { strict: true });
		for (const origin of new Set(rows.map((row) => row.origin))) {
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
				origin,
				join(home, "sessions", encodeURIComponent(origin)),
				NOW,
			]);
		}
		for (const [index, row] of rows.entries()) {
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref)
			 VALUES (?, ?, 1, ?, ?, ?, ?)`,
				[`m${index}`, row.origin, row.text, row.state, row.createdAt, `${row.origin.split("/")[2]}:${index}`],
			);
		}
		db.close();
	}

	test("a thread longer than its recent rows and one within them both show their first row and their open rows", async () => {
		const long = "discord/ch/300000000000000001/t/100000000000000001";
		const short = "discord/ch/300000000000000002/t/100000000000000001";
		seed([
			{ origin: long, text: "긴 대화의 첫 요청", state: "answered", createdAt: NOW - 60 * MINUTE },
			{ origin: long, text: "오래 걸려 있는 요청", state: "uncertain", createdAt: NOW - 59 * MINUTE },
			...Array.from({ length: 23 }, (_, n) => ({
				origin: long,
				text: `뒤따른 요청 ${n + 1}`,
				state: "answered",
				createdAt: NOW - (50 - n) * MINUTE,
			})),
			{ origin: short, text: "짧은 대화의 첫 요청", state: "answered", createdAt: NOW - 9 * MINUTE },
			{ origin: short, text: "기다리는 요청", state: "pending", createdAt: NOW - 8 * MINUTE },
			{ origin: short, text: "보내는 중인 요청", state: "sending", createdAt: NOW - 7 * MINUTE },
		]);
		const snapshot = await buildSnapshot(
			stubSnapshotDeps({
				homeDir: home,
				now: () => NOW,
			}),
		);
		if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
		const a = snapshot.turns.threads.find((item) => item.originKey === long);
		const b = snapshot.turns.threads.find((item) => item.originKey === short);
		if (a === undefined || b === undefined) throw new Error("both threads must be on the board");
		// 25 rows: the first row and the open one are older than the 20 recent rows.
		expect([a.title, a.recent.length, a.openCount, a.column]).toEqual(["긴 대화의 첫 요청", 20, 1, "attention"]);
		expect(a.recent.map((turn) => turn.preview)).not.toContain("오래 걸려 있는 요청");
		// 3 rows: all of them are the recent rows; `sending` counts as open.
		expect([b.title, b.recent.length, b.openCount, b.pendingCount]).toEqual(["짧은 대화의 첫 요청", 3, 2, 1]);
	});
});
