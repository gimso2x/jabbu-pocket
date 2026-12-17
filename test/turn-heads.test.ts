import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { type CommittedTurn, flushDeadTurnHeads, type GitOutcome } from "../src/turn/turn-heads";

describe("flushDeadTurnHeads cursor order (r55 recovery F2)", () => {
	const clock = { now: () => 1_000_000 };
	const log = () => {
		const lines: string[] = [];
		return { log: createLogger({ sink: (line) => lines.push(line), clock, redact }), lines };
	};
	const cursors = (seed: Record<string, string>) => {
		const map = new Map(Object.entries(seed));
		return {
			map,
			getCursor: (key: string) => map.get(key),
			setCursor: (key: string, value: string) => {
				map.set(key, value);
			},
			deleteCursor: (key: string) => {
				map.delete(key);
			},
		};
	};
	/** A git runner reporting `after` as every repository's HEAD. */
	const heads = (after: string) => async (): Promise<GitOutcome> => ({ code: 0, stdout: `${after}\n`, stderr: "" });
	const cursorKey = "wiki-turn-heads:op-1";
	const seed = JSON.stringify([["/repo", "aaa"]]);

	test("a failing recorder keeps the cursor; the retry records the turn and drops it", async () => {
		const store = cursors({ [cursorKey]: seed });
		const { log: logger, lines } = log();
		const recorded: CommittedTurn[] = [];
		const failing = async (): Promise<void> => {
			throw new Error("wiki down");
		};
		await flushDeadTurnHeads(
			{ store, headRunner: heads("bbb"), log: logger, now: clock.now, recordDeadTurnHeads: failing },
			"discord/dm/1",
			"op-1",
			"thread:1",
		);
		expect(store.map.has(cursorKey)).toBe(true);
		expect(lines.some((line) => line.includes("turn_head_failed"))).toBe(true);
		await flushDeadTurnHeads(
			{
				store,
				headRunner: heads("bbb"),
				log: logger,
				now: clock.now,
				recordDeadTurnHeads: async (turn) => {
					recorded.push(turn);
				},
			},
			"discord/dm/1",
			"op-1",
			"thread:1",
		);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({
			originKey: "discord/dm/1",
			opRef: "op-1",
			rows: [{ repo: "/repo", headBefore: "aaa", headAfter: "bbb", endedAt: 1_000_000 }],
		});
		expect(store.map.has(cursorKey)).toBe(false);
	});

	test("no HEAD change -> no turn row, but the cursor is still dropped", async () => {
		const store = cursors({ [cursorKey]: seed });
		const { log: logger } = log();
		let recorded = 0;
		await flushDeadTurnHeads(
			{
				store,
				headRunner: heads("aaa"),
				log: logger,
				now: clock.now,
				recordDeadTurnHeads: async () => {
					recorded += 1;
				},
			},
			"discord/dm/1",
			"op-1",
			"thread:1",
		);
		expect(recorded).toBe(0);
		expect(store.map.has(cursorKey)).toBe(false);
	});

	test("an unreadable cursor is dropped with a warning and no turn row", async () => {
		const store = cursors({ [cursorKey]: "not-json" });
		const { log: logger, lines } = log();
		let recorded = 0;
		await flushDeadTurnHeads(
			{
				store,
				headRunner: heads("bbb"),
				log: logger,
				now: clock.now,
				recordDeadTurnHeads: async () => {
					recorded += 1;
				},
			},
			"discord/dm/1",
			"op-1",
			"thread:1",
		);
		expect(recorded).toBe(0);
		expect(store.map.has(cursorKey)).toBe(false);
		expect(lines.some((line) => line.includes("turn_head_cursor_bad"))).toBe(true);
	});

	test("a partly failed re-capture records the readable repo, keeps only the failed one, and the retry records just that one", async () => {
		const store = cursors({
			[cursorKey]: JSON.stringify([
				["/r/a", "a1"],
				["/r/b", "b1"],
			]),
		});
		const { log: logger, lines } = log();
		const failing = new Set(["/r/b"]);
		const headRunner = async (repo: string): Promise<GitOutcome> =>
			failing.has(repo)
				? { code: 128, stdout: "", stderr: "fatal: not a git repository" }
				: { code: 0, stdout: `${repo === "/r/a" ? "a2" : "b2"}\n`, stderr: "" };
		const recorded: CommittedTurn[] = [];
		const deps = {
			store,
			headRunner,
			log: logger,
			now: clock.now,
			recordDeadTurnHeads: async (turn: CommittedTurn) => {
				recorded.push(turn);
			},
		};
		await flushDeadTurnHeads(deps, "discord/dm/1", "op-1", "t1", { endedAt: 5 });
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.rows).toEqual([{ repo: "/r/a", headBefore: "a1", headAfter: "a2", endedAt: 5 }]);
		expect(JSON.parse(store.map.get(cursorKey) ?? "null")).toEqual([["/r/b", "b1"]]);
		expect(lines.some((line) => line.includes("turn_head_capture_partial"))).toBe(true);

		failing.clear();
		await flushDeadTurnHeads(deps, "discord/dm/1", "op-1", "t1", { endedAt: 6 });
		expect(recorded).toHaveLength(2);
		expect(recorded[1]?.rows).toEqual([{ repo: "/r/b", headBefore: "b1", headAfter: "b2", endedAt: 6 }]);
		expect(store.map.has(cursorKey)).toBe(false);
	});

	test("no recorder -> the cursor is untouched", async () => {
		const store = cursors({ [cursorKey]: seed });
		const { log: logger } = log();
		await flushDeadTurnHeads(
			{ store, headRunner: heads("bbb"), log: logger, now: clock.now },
			"discord/dm/1",
			"op-1",
			"thread:1",
		);
		expect(store.map.has(cursorKey)).toBe(true);
	});
});
