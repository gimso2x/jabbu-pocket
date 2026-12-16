import { expect, test } from "bun:test";
import { type StatusEntry, type StatusPlatform, type StatusTarget, StatusTracker } from "../src/channel/status";
import type { TurnProgress } from "../src/core/mailbox";

/** A platform that records every reaction call; none is rate limited. */
function harness(): { tracker: StatusTracker; calls: string[] } {
	const calls: string[] = [];
	const platform: StatusPlatform = {
		create: async () => {},
		edit: async () => false,
		remove: async () => false,
		removeEyes: async (target: StatusTarget) => {
			calls.push(`-eyes ${target.channelId}/${target.messageId}`);
			return false;
		},
		addMark: async (target: StatusTarget, mark: string) => {
			calls.push(`+${mark} ${target.channelId}/${target.messageId}`);
			return false;
		},
	};
	return { tracker: new StatusTracker({ platform, clock: { now: () => 0 }, intervalMs: 15_000 }), calls };
}

test("an untracked top-level turn (a channel slash command) finishes without a reaction on the `-` placeholder", async () => {
	const { tracker, calls } = harness();
	await tracker.finish("C1:-", "discord/ch/C1", "done");
	expect(calls).toEqual([]);
	expect(tracker.tracks("C1:-", "discord/ch/C1")).toBe(false);
});

test("an untracked thread turn (after a restart) still swaps the reaction on the thread root", async () => {
	const { tracker, calls } = harness();
	await tracker.finish("C1:111", "discord/ch/C1/t/111", "done");
	expect(calls).toEqual(["-eyes C1/111", "+white_check_mark C1/111"]);
});

const THREAD = "C1/P1";
const ORIGIN = "discord/ch/C1";
const INTERVAL = 15_000;

interface ManualEdit {
	text: string;
	final: boolean;
	resolve: (limited: boolean) => void;
	reject: (err: unknown) => void;
}

const progress = (tools: number, steers = 0): TurnProgress => ({ tools, recentTools: [], steers, retries: 0 });

/** Fake clock and a platform whose edits stay in flight until the test settles them. */
function manualHarness(intervalMs = INTERVAL) {
	const clock = { at: 0 };
	const created: string[] = [];
	const edits: ManualEdit[] = [];
	const removed: string[] = [];
	const reactions: string[] = [];
	const platform: StatusPlatform = {
		create: async (entry: StatusEntry, text: string) => {
			created.push(text);
			entry.statusChannel = "c1";
			entry.statusId = "s1";
		},
		edit: (_entry: StatusEntry, text: string, final: boolean) => {
			const { promise, resolve, reject } = Promise.withResolvers<boolean>();
			edits.push({ text, final, resolve, reject });
			return promise;
		},
		remove: async (entry: StatusEntry) => {
			removed.push(entry.statusId ?? "");
			return false;
		},
		removeEyes: async (target: StatusTarget) => {
			reactions.push(`-eyes ${target.messageId}`);
			return false;
		},
		addMark: async (target: StatusTarget, mark: string) => {
			reactions.push(`+${mark} ${target.messageId}`);
			return false;
		},
	};
	const tracker = new StatusTracker({ platform, clock: { now: () => clock.at }, intervalMs });
	const beginTurn = () =>
		tracker.begin(THREAD, ORIGIN, {
			channel: "c1",
			root: "r1",
			reaction: { channelId: "c1", messageId: "m1" },
			showStatus: true,
			setup: Promise.resolve(),
		});
	return { tracker, clock, created, edits, removed, reactions, beginTurn };
}

async function microtasks(): Promise<void> {
	for (let i = 0; i < 32; i++) await Promise.resolve();
}

test("AC-A1: begin records the initial text and identical running text is never re-edited", async () => {
	const { tracker, clock, created, edits, beginTurn } = manualHarness(500);
	await beginTurn();
	expect(created).toEqual(["⏳ 작업 중 · 00:00"]);

	// Same text as create (stalled false, elapsed 0) skips the edit.
	await tracker.setStalled(THREAD, ORIGIN, false);
	await tracker.setProgress(THREAD, ORIGIN, progress(0));
	expect(edits).toEqual([]);

	// First real edit goes out and becomes the last accepted text.
	clock.at = 15_000;
	const first = tracker.setStalled(THREAD, ORIGIN, true);
	await microtasks();
	expect(edits).toHaveLength(1);
	expect(edits[0]?.text).toContain("응답 없음");
	expect(edits[0]?.text).toContain("00:15");
	edits[0]?.resolve(false);
	await first;

	// setProgress/setStalled with the same text at the same second skips again.
	const stalledStill = tracker.setStalled(THREAD, ORIGIN, true);
	await microtasks();
	expect(edits).toHaveLength(1);
	edits[0]?.resolve(false);
	await stalledStill;
});

test("AC-A1: tick within the same elapsed second skips an identical text", async () => {
	const { tracker, clock, edits, beginTurn } = manualHarness(500);
	await beginTurn();

	clock.at = 15_000;
	const first = tracker.setStalled(THREAD, ORIGIN, true);
	await microtasks();
	expect(edits).toHaveLength(1);
	edits[0]?.resolve(false);
	await first;

	// 15.5s floors to 00:15 (same text) while the cadence has elapsed.
	clock.at = 15_500;
	await tracker.tick();
	expect(edits).toHaveLength(1);
});

test("AC-A2: concurrent setProgress/setStalled serialize and coalesce, stalled is immediate", async () => {
	const { tracker, clock, edits, beginTurn } = manualHarness();
	await beginTurn();

	clock.at = 15_001;
	const p1 = tracker.setProgress(THREAD, ORIGIN, progress(1));
	await microtasks();
	expect(edits).toHaveLength(1);
	expect(edits[0]?.text).toContain("도구 1회");
	expect(edits[0]?.final).toBe(false);

	// Calls during the flight do not start a parallel edit.
	const p2 = tracker.setProgress(THREAD, ORIGIN, progress(2));
	const p3 = tracker.setProgress(THREAD, ORIGIN, progress(3));
	const p4 = tracker.setStalled(THREAD, ORIGIN, true);
	const p5 = tracker.setProgress(THREAD, ORIGIN, progress(4, 1));
	await microtasks();
	expect(edits).toHaveLength(1);

	edits[0]?.resolve(false);
	await microtasks();
	// Stalled is immediate: one follow-up edit with the latest state.
	expect(edits).toHaveLength(2);
	expect(edits[1]?.text).toContain("응답 없음");
	expect(edits[1]?.text).toContain("추가 메시지 1건");
	edits[1]?.resolve(false);
	await Promise.all([p1, p2, p3, p4, p5]);
	await microtasks();
	expect(edits).toHaveLength(2);
});

test("AC-A2: progress-only updates during a flight are coalesced to at most one per cadence", async () => {
	const { tracker, clock, edits, beginTurn } = manualHarness();
	await beginTurn();

	clock.at = 15_001;
	const p1 = tracker.setProgress(THREAD, ORIGIN, progress(1));
	await microtasks();
	const p2 = tracker.setProgress(THREAD, ORIGIN, progress(2));
	const p3 = tracker.setProgress(THREAD, ORIGIN, progress(3));
	edits[0]?.resolve(false);
	await Promise.all([p1, p2, p3]);
	await microtasks();
	// Cadence has not elapsed again: the pending progress waits for the next update.
	expect(edits).toHaveLength(1);

	clock.at = 15_001 + INTERVAL;
	const tick = tracker.tick();
	await microtasks();
	expect(edits).toHaveLength(2);
	expect(edits[1]?.text).toContain("도구 3회");
	edits[1]?.resolve(false);
	await tick;
	await microtasks();

	// If the cadence elapses while the edit is in flight, pending progress sends once after it finishes.
	clock.at += INTERVAL;
	const p4 = tracker.setProgress(THREAD, ORIGIN, progress(4));
	await microtasks();
	expect(edits).toHaveLength(3);
	const p5 = tracker.setProgress(THREAD, ORIGIN, progress(5));
	const p6 = tracker.setProgress(THREAD, ORIGIN, progress(6));
	clock.at += INTERVAL;
	edits[2]?.resolve(false);
	await microtasks();
	expect(edits).toHaveLength(4);
	expect(edits[3]?.text).toContain("도구 6회");
	edits[3]?.resolve(false);
	await Promise.all([p4, p5, p6]);
	await microtasks();
});

test("AC-A2: a rate-limited edit does not immediately re-flood and is retried by the next tick", async () => {
	const { tracker, clock, edits, beginTurn } = manualHarness();
	await beginTurn();

	clock.at = 15_001;
	const p1 = tracker.setProgress(THREAD, ORIGIN, progress(1));
	await microtasks();
	const p2 = tracker.setProgress(THREAD, ORIGIN, progress(2));
	const p3 = tracker.setStalled(THREAD, ORIGIN, true);
	const p4 = tracker.setProgress(THREAD, ORIGIN, progress(2, 1));
	edits[0]?.resolve(true);
	await Promise.all([p1, p2, p3, p4]);
	await microtasks();
	// Pending work is dropped on rate limit; no immediate loop.
	expect(edits).toHaveLength(1);

	const tick = tracker.tick();
	await microtasks();
	expect(edits).toHaveLength(2);
	expect(edits[1]?.text).toContain("응답 없음");
	expect(edits[1]?.text).toContain("추가 메시지 1건");
	edits[1]?.resolve(false);
	await tick;
	await microtasks();
});

test("AC-A3: finish waits for the in-flight running edit via finalInFlight and discards live pending edits", async () => {
	const { tracker, clock, edits, reactions, beginTurn } = manualHarness();
	await beginTurn();

	clock.at = 15_001;
	const running = tracker.setProgress(THREAD, ORIGIN, progress(1));
	await microtasks();
	expect(edits).toHaveLength(1);
	expect(edits[0]?.final).toBe(false);

	// Live pending edits arrive while finish() and tick() race the running edit.
	const pending = tracker.setProgress(THREAD, ORIGIN, progress(2));
	const f1 = tracker.finish(THREAD, ORIGIN, "done", "update");
	const f2 = tracker.finish(THREAD, ORIGIN, "done", "update");
	const t = tracker.tick();
	await microtasks();
	expect(edits).toHaveLength(1);
	expect(edits.filter((e) => e.final)).toHaveLength(0);
	expect(reactions).toEqual([]);

	edits[0]?.resolve(false);
	await microtasks();
	// One final edit shared by concurrent finish/tick; pending running progress never overwrites it.
	expect(edits).toHaveLength(2);
	expect(edits[1]?.final).toBe(true);
	expect(edits[1]?.text.startsWith("✅")).toBe(true);
	edits[1]?.resolve(false);
	await Promise.all([running, pending, f1, f2, t]);
	expect(reactions).toEqual(["-eyes m1", "+white_check_mark m1"]);
	expect(tracker.tracks(THREAD, ORIGIN)).toBe(false);
});

test("AC-A3: a rejected running edit is absorbed and finish still completes", async () => {
	const { tracker, clock, edits, reactions, beginTurn } = manualHarness();
	await beginTurn();

	clock.at = 15_001;
	const running = tracker.setProgress(THREAD, ORIGIN, progress(1));
	await microtasks();
	edits[0]?.reject(new Error("platform boom"));
	const f1 = tracker.finish(THREAD, ORIGIN, "done", "update");
	const f2 = tracker.finish(THREAD, ORIGIN, "done", "update");
	await microtasks();
	expect(edits).toHaveLength(2);
	expect(edits[1]?.final).toBe(true);
	edits[1]?.resolve(false);
	await Promise.all([running, f1, f2]);
	expect(reactions).toEqual(["-eyes m1", "+white_check_mark m1"]);
});
