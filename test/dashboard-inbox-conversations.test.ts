import { afterEach, describe, expect, test } from "bun:test";
import {
	entrySig,
	inboxEntries,
	markSeen,
	pruneStore,
	seedStore,
	type UnreadStorage,
	unreadIds,
} from "../src/dashboard/inbox";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { stackHtml } from "../src/dashboard/motion";
import { closeReadDbs } from "../src/dashboard/read-db";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";
import type { ThreadInfo } from "../src/dashboard/turn-board";
import { OFF, offSnapshot, runningDaemon, taskMaker, threadMaker } from "./helpers/dashboard-fixtures";

afterEach(closeReadDbs);

describe("dashboard-inbox-conversations", () => {
	const NOW = Date.parse("2026-12-04T02:00:00Z");

	const makeThread = threadMaker({
		threadRef: null,
		updatedAt: "2026-12-04T01:55:00Z",
		latest: { createdAt: "2026-12-04T01:50:00Z", preview: null, ageMs: 0, silentMs: 0 },
	});
	const thread = (originKey: string, column: ThreadInfo["column"], extra: Partial<ThreadInfo> = {}): ThreadInfo =>
		makeThread({ originKey, column, title: `title ${originKey}`, ...extra });

	const task = taskMaker({
		updatedAt: "2026-12-04T10:00:00+09:00",
		acTotal: 1,
		worker: { ok: true, status: "working" },
		progress: { status: "working", updated: "2026-12-04T10:00:00+09:00", current: "S1", blockedReason: "" },
	})("T-20261204-01", { title: "a task", agent: "t", branch: "task/x" });

	const snap = (threads: ThreadInfo[] | null): DashboardSnapshot =>
		offSnapshot({
			generatedAt: "2026-12-04T11:00:00+09:00",
			daemon: runningDaemon(),
			turns: threads === null ? OFF : { ok: true, items: [], threads },
			tasks: { ok: true, items: [task] },
		});

	const storeOf = (initial: string | null = null): UnreadStorage & { value: string | null } => {
		const store = {
			value: initial,
			get: () => store.value,
			set: (v: string) => {
				store.value = v;
			},
		};
		return store;
	};

	const threads = [
		thread("own:work", "working"),
		thread("에이전트:peer:work", "working", { install: "에이전트" }),
		thread("own:attn", "attention"),
		thread("own:done", "done"),
	];

	describe("inbox conversation entries", () => {
		test("working and attention threads become conversation rows; done ones and task rows stay as they were", () => {
			const entries = inboxEntries(snap(threads));
			const convs = entries.filter((entry) => entry.kind === "conversation");
			expect(convs.map((entry) => [entry.id, entry.col])).toEqual([
				["own:work", "working"],
				["에이전트:peer:work", "working"],
				["own:attn", "mine"],
			]);
			expect(entries.find((entry) => entry.id === "own:done")).toBeUndefined();
			const rest = entries.filter((entry) => entry.kind !== "conversation");
			expect(rest.map((entry) => [entry.id, entry.kind, entry.col])).toEqual([["T-20261204-01", "task", "working"]]);
		});

		test("a stalled thread says so in the reason line", () => {
			const stalled = thread("own:s", "working");
			stalled.latest.stalled = true;
			const html = renderDashboardMain(snap([stalled]), NOW, {});
			expect(html).toContain("멈춤 의심");
		});
	});

	describe("conversation rows", () => {
		const html = renderDashboardMain(snap(threads), NOW, {});
		const rowOf = (key: string): string => {
			const start = html.indexOf(`data-row="${key}"`);
			expect(start).toBeGreaterThan(-1);
			return html.slice(html.lastIndexOf("<a ", start), html.indexOf("</a>", start));
		};

		test("a peer row names its install and links to the turn detail", () => {
			const row = rowOf("에이전트:peer:work");
			expect(row).toContain("에이전트");
			expect(row).toContain("?view=turns&amp;item=");
			expect(row).toContain("data-conversation=");
		});

		test("an own row has an empty location cell", () => {
			const row = rowOf("own:work");
			expect(row).toContain('<span class="t2"><b class="tw">');
		});

		test("the event stack links a conversation to the turn detail", () => {
			const out = stackHtml([{ id: "own:attn", kind: "conversation", title: "x", at: 0 }]);
			expect(out.html).toContain('href="?view=turns&item=own%3Aattn"');
			expect(out.html).toContain('data-conversation="own:attn"');
		});
	});

	describe("conversation unread", () => {
		test("the signature changes with the latest inbound id", () => {
			const a = inboxEntries(snap([thread("own:work", "working")]))[1];
			const next = thread("own:work", "working");
			next.latest.inboundId = 2;
			const b = inboxEntries(snap([next]))[1];
			if (a === undefined || b === undefined) throw new Error("no entry");
			expect(entrySig(a)).not.toBe(entrySig(b));
		});

		test("a new turn is unread until the conversation is opened", () => {
			const store = storeOf(JSON.stringify({ v: 1, seeded: true, seen: {} }));
			const before = inboxEntries(snap([thread("own:work", "working")]));
			for (const entry of before) markSeen(store, entry, NOW);
			expect(unreadIds(before, store, NOW)).toEqual([]);
			const next = thread("own:work", "working");
			next.latest.inboundId = 2;
			const after = inboxEntries(snap([next]));
			expect(unreadIds(after, store, NOW)).toEqual(["own:work"]);
		});

		test("without a readable turn list nothing changes: no conversation seeded, none pruned", () => {
			const store = storeOf();
			expect(seedStore(store, snap(null), NOW)).toBe(true);
			expect(Object.keys(JSON.parse(store.value ?? "{}").seen)).toEqual(["T-20261204-01"]);
			const kept = storeOf(
				JSON.stringify({
					v: 1,
					seeded: true,
					seen: { "own:work": { sig: "conversation|1|working", since: 0, at: 0 } },
				}),
			);
			expect(pruneStore(kept, snap(null), NOW + 365 * 86_400_000)).toBe(false);
		});
	});
});
