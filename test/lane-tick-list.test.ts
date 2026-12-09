import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { laneOriginKey } from "../src/core/origin-prefixes";
import { closedTexts } from "../src/lanes/sync";
import { closedSettled, tickLanes } from "../src/lanes/tick-lanes";
import type { Store } from "../src/store/db";
import type { LaneMeta } from "../src/store/lane-meta";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { laneHarness } from "./helpers/lane-harness";

// `tickLanes` is what the lane tick reads every 15 s: every open lane, and a closed lane until the tick has found it
// settled (nothing to take back, land or follow, everything drawn) and its row has not changed since.

const NOW = 1_800_000_000_000;
const UNROUTED = "C0UNROUTED1"; // a Slack-style id: no Slack adapter is registered
interface Close {
	meta?: Partial<LaneMeta>;
	title?: string;
	/** Which of the lane's messages the chat shows as `syncLane` would draw them. */
	drawn?: "all" | "no-word" | "stale-status" | "stale-root";
}
interface Shape {
	name: string;
	open?: "paused" | "done-claimed" | "not-done";
	close?: Close;
	/** The tick still has work for the lane (it is not settled). */
	listed: boolean;
	/** The lane's thread is in a channel the bot has no adapter for (the sweep logs once that it skips drawing). */
	unrouted?: true;
}

const land = (state: "pending" | "pr-open" | "landed" | "merged-not-pushed" | "blocked" | "discarded") => ({
	land: { state, attempts: 0 },
});
const ATTACH = { pid: 1, at: NOW, sessionFile: "s.jsonl", size: 0, wasPaused: false, keepPaused: false };

const SHAPES: Shape[] = [
	{ name: "open-working", listed: true },
	{ name: "open-paused", open: "paused", listed: true },
	{ name: "open-done-claimed", open: "done-claimed", listed: true },
	{ name: "open-not-done", open: "not-done", listed: true },
	{ name: "landed-drawn", close: { drawn: "all" }, listed: false },
	{ name: "landed-explicit-drawn", close: { meta: land("landed"), drawn: "all" }, listed: false },
	{ name: "landed-never-drawn", close: {}, listed: true },
	{ name: "landed-word-missing", close: { drawn: "no-word" }, listed: true },
	{ name: "landed-status-stale", close: { drawn: "stale-status" }, listed: true },
	{ name: "landed-root-stale", close: { drawn: "stale-root" }, listed: true },
	{ name: "discarded-drawn", close: { meta: land("discarded"), drawn: "all" }, listed: false },
	{ name: "discarded-status-stale", close: { meta: land("discarded"), drawn: "stale-status" }, listed: true },
	{ name: "escaped-title-drawn", close: { title: 'a & <b> "c"', drawn: "all" }, listed: false },
	{
		name: "launch-failed-drawn",
		close: { meta: { launchFailed: "x", ...land("discarded") }, drawn: "all" },
		listed: false,
	},
	{ name: "borrowed-drawn", close: { meta: { borrowedThread: true }, drawn: "all" }, listed: false },
	{ name: "forum-drawn", close: { meta: { forumPost: true }, drawn: "all" }, listed: false },
	{ name: "pending-drawn", close: { meta: land("pending"), drawn: "all" }, listed: true },
	{ name: "blocked-drawn", close: { meta: land("blocked"), drawn: "all" }, listed: true },
	{ name: "pr-open-drawn", close: { meta: land("pr-open"), drawn: "all" }, listed: true },
	{ name: "merged-not-pushed-drawn", close: { meta: land("merged-not-pushed"), drawn: "all" }, listed: true },
	{ name: "attached-drawn", close: { meta: { attach: ATTACH }, drawn: "all" }, listed: true },
	{
		name: "pr-published-drawn",
		close: { meta: { pr: { state: "published", url: "https://example.test/pr/1" } }, drawn: "all" },
		listed: true,
	},
	{ name: "pr-asking-drawn", close: { meta: { pr: { state: "asking" } }, drawn: "all" }, listed: true },
	{ name: "pr-failed-drawn", close: { meta: { pr: { state: "failed" } }, drawn: "all" }, listed: false },
	{ name: "unrouted-drawn", close: { drawn: "all" }, listed: false, unrouted: true },
];

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-lane-tick-list-");
});
afterEach(() => home.remove());

function seed(store: Store): void {
	SHAPES.forEach((shape, index) => {
		const meta: LaneMeta = { startedAt: NOW, lastProgressAt: NOW, steerSeq: 0, statusTs: String(900 + index) };
		store.insertLane({
			name: shape.name,
			title: shape.close?.title ?? `${shape.name} title`,
			threadRef: `${shape.unrouted === true ? UNROUTED : CHANNEL}:${100 + index}`,
			originKey: laneOriginKey(shape.name),
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", shape.name),
			meta,
		});
		if (shape.open === "paused") store.transitionLane(shape.name, "paused", { event: "pause" });
		if (shape.open !== undefined && shape.open !== "paused") {
			store.transitionLane(shape.name, "done-claimed", { event: "claim" });
			if (shape.open === "not-done") store.transitionLane(shape.name, "not-done", { event: "not-done" });
		}
		if (shape.close === undefined) return;
		store.transitionLane(shape.name, "done-claimed", { event: "claim" });
		const closed = store.transitionLane(shape.name, "closed", { event: "closed" }, shape.close.meta ?? {});
		const { root, status } = closedTexts(closed);
		const drawn = shape.close.drawn;
		if (drawn === undefined) return;
		store.patchLane(shape.name, undefined, {
			renderedRoot: drawn === "stale-root" ? `${root} (stale)` : root,
			renderedStatus: drawn === "stale-status" ? `${status} (stale)` : status,
			...(drawn === "no-word" ? {} : { renderedThreadWord: "done" as const }),
		});
	});
}

const SETTLED = SHAPES.filter((shape) => shape.close !== undefined && !shape.listed);
/**
 * What the first tick brings to rest: the stale status or root is drawn, an `asking` PR is held. (A lane without its
 * thread-name word stays read: the fake Discord has no thread to rename, the same as a rename that keeps failing.)
 */
const REDRAWN = ["landed-status-stale", "landed-root-stale", "discarded-status-stale", "pr-asking-drawn"];
const MINUTE = 60_000;

describe("closedSettled", () => {
	test("is true exactly for a closed lane with nothing to follow and everything drawn", () => {
		const h = laneHarness(home.dir);
		try {
			seed(h.store);
			const settled = h.store
				.listLanes()
				.filter(closedSettled)
				.map((lane) => lane.name);
			expect(settled).toEqual(SETTLED.map((shape) => shape.name).sort());
		} finally {
			h.close();
		}
	});
});

describe("tickLanes", () => {
	test("a settled closed lane is read until it is 60 s old, then skipped until its row is written", () => {
		const h = laneHarness(home.dir);
		try {
			seed(h.store);
			const all = SHAPES.length;
			expect(tickLanes(h.store, NOW + MINUTE - 1)).toHaveLength(all);
			expect(h.store.settledLanes.size).toBe(0);
			expect(tickLanes(h.store, NOW + MINUTE)).toHaveLength(all);
			expect(h.store.settledLanes.size).toBe(SETTLED.length);
			const reads = tickLanes(h.store, NOW + 2 * MINUTE);
			expect(reads).toHaveLength(all - SETTLED.length);
			expect(reads.map((lane) => lane.name)).toEqual(
				SHAPES.filter((shape) => !SETTLED.includes(shape))
					.map((shape) => shape.name)
					.sort(),
			);
		} finally {
			h.close();
		}
	});

	test("a write to a closed lane forgets it although its updated_at does not move", () => {
		const h = laneHarness(home.dir);
		try {
			seed(h.store);
			tickLanes(h.store, NOW + MINUTE);
			const before = h.store.getLane("landed-drawn")?.updatedAt;
			h.advance(5 * MINUTE);
			h.store.patchLane("landed-drawn", undefined, { renderedThreadWord: undefined });
			expect(h.store.getLane("landed-drawn")?.updatedAt).toBe(before);
			expect(h.store.settledLanes.has("landed-drawn")).toBe(false);
			expect(tickLanes(h.store, NOW + 6 * MINUTE).map((lane) => lane.name)).toContain("landed-drawn");
		} finally {
			h.close();
		}
	});

	test("a row whose updated_at differs from the remembered one is read again", () => {
		const h = laneHarness(home.dir);
		try {
			seed(h.store);
			tickLanes(h.store, NOW + MINUTE);
			h.store.settledLanes.set("landed-drawn", NOW - 1);
			expect(tickLanes(h.store, NOW + 2 * MINUTE).map((lane) => lane.name)).toContain("landed-drawn");
		} finally {
			h.close();
		}
	});
});

describe("lane tick over a store with closed lanes", () => {
	/** Seeds, ticks three times (the owner's message state of two settled lanes is erased in between) and returns what the chat received, the rows, the log and the lanes each read returned. */
	async function run(readAll: boolean): Promise<{ calls: string; rows: string; logs: string[]; reads: number[] }> {
		const h = laneHarness(home.dir, { pidAlive: () => true, attachStartedAt: () => ATTACH.at });
		const reads: number[] = [];
		try {
			const list = h.store.listLanes.bind(h.store);
			h.store.listLanes = (filter) => {
				const lanes = list(readAll ? { ...filter, settled: undefined } : filter);
				if (filter?.settled !== undefined) reads.push(lanes.length);
				return lanes;
			};
			seed(h.store);
			const tick = async (): Promise<void> => {
				await h.manager.tick();
				await h.settle();
			};
			h.advance(2 * MINUTE);
			await tick();
			h.advance(14 * MINUTE);
			await tick();
			h.store.patchLane("landed-drawn", undefined, { renderedRoot: undefined });
			h.store.patchLane("borrowed-drawn", undefined, { renderedStatus: undefined });
			h.advance(MINUTE);
			await tick();
			return {
				calls: JSON.stringify(h.transport.calls).replaceAll(home.dir, "<home>"),
				rows: JSON.stringify(h.store.listLanes()).replaceAll(home.dir, "<home>"),
				logs: h.logs.map((line) => line.replaceAll(home.dir, "<home>")),
				reads,
			};
		} finally {
			h.close();
		}
	}

	test("three ticks send the same messages and leave the same rows and log as reading every lane", async () => {
		const all = await run(true);
		home.remove();
		home = makeHome("jabbu-lane-tick-list-");
		const skipping = await run(false);
		expect(skipping.calls).toBe(all.calls);
		expect(skipping.rows).toBe(all.rows);
		expect(skipping.logs).toEqual(all.logs);
		expect(JSON.parse(skipping.calls).length).toBeGreaterThan(0);
		expect(skipping.logs.filter((line) => line.includes("lane_render_skipped"))).toHaveLength(1);
		// Each tick reads twice (orphan take-back, then the sweep) and only the sweep remembers. The first tick reads every
		// lane twice; the second skips the settled ones; the third also skips the lanes the first tick drew, and reads
		// the two lanes written since the second tick again.
		const first = SHAPES.length;
		const afterFirst = first - SETTLED.length;
		const afterSecond = afterFirst - REDRAWN.length;
		expect(skipping.reads).toEqual([first, first, afterFirst, afterFirst, afterSecond + 2, afterSecond + 2]);
		expect(all.reads).toEqual(Array(6).fill(first));
	});
});
