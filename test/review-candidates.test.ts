import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	compactLedger,
	type LedgerEvent,
	MAX_LEDGER_BYTES,
	normalizeCandidateKey,
	parseLedger,
} from "../src/review/ledger";

describe("candidates", () => {
	const DAY = 86_400_000;
	const NOW = Date.parse("2026-11-12T00:00:00Z");
	/** The window the daemon's sweep compacts with. */
	const S = { windowDays: 14 };

	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-cand-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const iso = (ms: number): string => new Date(ms).toISOString();
	const dayOf = (ms: number): string => iso(ms).slice(0, 10);

	function seen(key: string, day: string, extra: Partial<LedgerEvent> = {}): LedgerEvent {
		return {
			v: 1,
			ts: `${day}T14:30:00Z`,
			key,
			event: "seen",
			day,
			kind: "fix",
			evidence: `reflections/${day}.md#문제1`,
			summary: `${key} 반복`,
			...extra,
		} as LedgerEvent;
	}

	/** `n` distinct recent days (yesterday backwards) of `key`. */
	function seenDays(key: string, n: number): LedgerEvent[] {
		return Array.from({ length: n }, (_, i) => seen(key, dayOf(NOW - (i + 1) * DAY)));
	}

	const silentLog = createLogger({ sink: () => {}, clock: { now: () => NOW }, redact });

	describe("parse", () => {
		test("parse: empty file, broken lines and other versions are skipped without throwing", () => {
			expect(parseLedger("")).toEqual([]);
			const good = seen("backfill-dead-origin", "2026-11-11");
			const text = [
				"",
				"{not json",
				JSON.stringify({ ...good, v: 2 }),
				JSON.stringify({ ...good, key: "Not Kebab" }),
				JSON.stringify({ ...good, event: "exploded" }),
				JSON.stringify({ ...good, kind: "other" }),
				JSON.stringify({ ...good, day: "11/11" }),
				"[1,2]",
				"null",
				JSON.stringify(good),
				'{"v":1,"ts":"2026-11-12T00:00:00Z","key":"backfill-dead-origin","event":"rejected"}',
				"   ",
			].join("\n");
			expect(() => parseLedger(text)).not.toThrow();
			const events = parseLedger(text);
			expect(events.map((e) => e.event)).toEqual(["seen", "rejected"]);
			expect(events[0]).toEqual(good);
		});

		test("normalizeCandidateKey: strips one-off incident tokens and folds to one cause-class key", () => {
			expect(normalizeCandidateKey("backfill-dead-origin")).toBe("backfill-dead-origin");
			expect(normalizeCandidateKey("rate-limit-429")).toBe("rate-limit-429");
			expect(normalizeCandidateKey("backfill-dead-origin-2026-12-07")).toBe("backfill-dead-origin");
			expect(normalizeCandidateKey("backfill-dead-origin-20261207")).toBe("backfill-dead-origin");
			expect(normalizeCandidateKey("t-20261207-01-lane-land-blocked")).toBe("lane-land-blocked");
			expect(normalizeCandidateKey("lane-land-blocked-pr-1354")).toBe("lane-land-blocked");
			expect(normalizeCandidateKey("2026-12-07")).toBeUndefined();
			expect(normalizeCandidateKey("pr-1354")).toBeUndefined();
			expect(normalizeCandidateKey("Not Kebab")).toBeUndefined();
			const lines = [
				JSON.stringify(seen("lane-land-blocked-2026-11-09", "2026-11-09")),
				JSON.stringify(seen("t-20261110-01-lane-land-blocked", "2026-11-10")),
				JSON.stringify(seen("lane-land-blocked-pr-1354", "2026-11-11")),
				JSON.stringify(seen("2026-11-11", "2026-11-11")),
			].join("\n");
			const parsed = parseLedger(lines);
			expect(parsed.map((e) => e.key)).toEqual(["lane-land-blocked", "lane-land-blocked", "lane-land-blocked"]);
		});
	});

	describe("ledger compaction", () => {
		const writeLedger = (events: LedgerEvent[], extra = ""): string => {
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n${extra}`);
			return path;
		};
		const proposed = (key: string, at: number, via: "log" | "card" = "log"): LedgerEvent => ({
			v: 1,
			ts: iso(at),
			key,
			event: "proposed",
			via,
		});
		const rejected = (key: string, at: number): LedgerEvent => ({ v: 1, ts: iso(at), key, event: "rejected" });

		test("compaction drops stale middle seen days and superseded proposals, keeps every other line in order", () => {
			const events: LedgerEvent[] = [
				...seenDays("live", 3),
				proposed("live", NOW - 20 * DAY),
				proposed("live", NOW - DAY),
				seen("ghost", dayOf(NOW - 32 * DAY)),
				seen("ghost", dayOf(NOW - 31 * DAY)),
				seen("ghost", dayOf(NOW - 30 * DAY)),
				...seenDays("done", 3),
				{ v: 1, ts: iso(NOW - DAY), key: "done", event: "approved", experiment: "E-20261111-01" },
				...seenDays("twice", 3),
				rejected("twice", NOW - 30 * DAY),
				proposed("twice", NOW - 20 * DAY, "card"),
				rejected("twice", NOW - 19 * DAY),
			];
			const path = writeLedger(events, "{not json\n\n");
			const kept = compactLedger(path, NOW, S, silentLog);
			const afterText = readFileSync(path, "utf8");
			const after = parseLedger(afterText);
			expect(kept).toEqual(after);
			// Only the superseded proposal of `live` and the stale middle day of `ghost` go; the first and latest stale days
			// stay (a reader takes a key's order from its first line and its kind/summary from the latest `seen`).
			expect(after).toEqual(events.filter((_, index) => index !== 3 && index !== 6));
			expect(afterText).not.toContain("{not json");
		});

		test("compaction keeps a proposed line after two rejections", () => {
			const events: LedgerEvent[] = [
				...seenDays("twice", 3),
				rejected("twice", NOW - 30 * DAY),
				rejected("twice", NOW - 25 * DAY),
				proposed("twice", NOW - 20 * DAY, "card"),
			];
			const path = writeLedger(events);
			compactLedger(path, NOW, S, silentLog);
			expect(parseLedger(readFileSync(path, "utf8"))).toEqual(events);
		});

		test("compaction keeps a failed line after a proposed line", () => {
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 41 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("a", 3),
				proposed("a", NOW - DAY, "card"),
				{ v: 1, ts: iso(NOW - 30 * 60_000), key: "a", event: "failed" },
			];
			const path = writeLedger(events);
			compactLedger(path, NOW, S, silentLog);
			// The dropped stale middle day proves the file was rewritten; everything else stays.
			expect(parseLedger(readFileSync(path, "utf8"))).toEqual(events.filter((_, index) => index !== 1));
		});

		test("compaction skips the rename when the ledger grows mid-compaction, keeping the new line", () => {
			// A key's first line is always kept, so the stale middle day (−42) is the one a compaction would drop.
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 44 * DAY)),
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("a", 3),
			];
			const path = writeLedger(events);
			const captured: string[] = [];
			const capturing = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			const kept = compactLedger(path, NOW, S, capturing, () => {
				appendFileSync(path, `${JSON.stringify(seen("b", dayOf(NOW - DAY)))}\n`);
			});
			const afterText = readFileSync(path, "utf8");
			// The append landed after the read: the file still holds the stale day (no compaction happened) and the new line.
			expect(afterText).toContain(dayOf(NOW - 42 * DAY));
			expect(afterText).toContain('"key":"b"');
			expect(captured.some((line) => line.includes("event=candidate_ledger_compact_skipped"))).toBe(true);
			expect(kept).toHaveLength(5);
		});

		test("compaction skips the rename when the ledger grows after the re-stat, keeping the new line", () => {
			// The append lands after the re-stat but before the rename (via the beforeCommit seam): the old window
			// inside writeFileAtomic would have lost the line silently, with no log at all.
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 44 * DAY)),
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("a", 3),
			];
			const path = writeLedger(events);
			const captured: string[] = [];
			const capturing = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			const kept = compactLedger(path, NOW, S, capturing, undefined, () => {
				appendFileSync(path, `${JSON.stringify(seen("b", dayOf(NOW - DAY)))}\n`);
			});
			const afterText = readFileSync(path, "utf8");
			// The append landed after the re-stat: the file still holds the stale day (no compaction happened) and the new line.
			expect(afterText).toContain(dayOf(NOW - 42 * DAY));
			expect(afterText).toContain('"key":"b"');
			expect(captured.some((line) => line.includes("event=candidate_ledger_compact_skipped"))).toBe(true);
			expect(captured.some((line) => line.includes("event=candidate_ledger_compact_failed"))).toBe(false);
			expect(kept).toHaveLength(5);
		});

		test("compaction keeps a recent proposed line and a no-op pass leaves the file alone", () => {
			const snoozed = [...seenDays("snoozed", 3), proposed("snoozed", NOW - DAY)];
			const path = writeLedger(snoozed);
			compactLedger(path, NOW, S, silentLog);
			expect(parseLedger(readFileSync(path, "utf8"))).toEqual(snoozed);

			const fresh = writeLedger(seenDays("fresh", 3));
			const freshBefore = readFileSync(fresh, "utf8");
			expect(compactLedger(fresh, NOW, S, silentLog)).toHaveLength(3);
			expect(readFileSync(fresh, "utf8")).toBe(freshBefore);
		});

		test("compaction keeps unknown fields on kept lines byte-identical", () => {
			const staleFirst = JSON.stringify(seen("ghost", dayOf(NOW - 41 * DAY)));
			const staleMid = JSON.stringify(seen("ghost", dayOf(NOW - 40 * DAY)));
			const staleLatest = JSON.stringify(seen("ghost", dayOf(NOW - 39 * DAY)));
			const live = JSON.stringify({ ...seen("live", dayOf(NOW - DAY)), note: "keep-me" });
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${staleFirst}\n${staleMid}\n${staleLatest}\n${live}\n`);
			compactLedger(path, NOW, S, silentLog);
			const afterText = readFileSync(path, "utf8");
			expect(afterText).not.toContain(dayOf(NOW - 40 * DAY));
			expect(afterText).toContain(dayOf(NOW - 41 * DAY));
			expect(afterText).toContain('"note":"keep-me"');
			expect(afterText).toContain(live);
		});

		test("compaction keeps each key's first line, even a stale one before its approved line", () => {
			// a: old seen, approved, in-window seen — everything after the approved line is dead. b's stale first line anchors
			// its order before c.
			const events: LedgerEvent[] = [
				seen("a", dayOf(NOW - 30 * DAY)),
				{ v: 1, ts: iso(NOW - 20 * DAY), key: "a", event: "approved", experiment: "E-1" },
				seen("a", dayOf(NOW - DAY)),
				seen("b", dayOf(NOW - 30 * DAY)),
				seen("c", dayOf(NOW - DAY)),
				seen("b", dayOf(NOW - DAY)),
			];
			const path = writeLedger(events);
			compactLedger(path, NOW, S, silentLog);
			expect(parseLedger(readFileSync(path, "utf8"))).toEqual(events.filter((_, index) => index !== 2));
		});

		test("compaction keeps only the first approved: what a key logged after it is dropped", () => {
			// Two approved lines for one key (a hand-edited or raced ledger): a reader stops at the first, so the second
			// approved and the proposed after it are dead lines and drop.
			const events: LedgerEvent[] = [
				...seenDays("a", 3),
				proposed("a", NOW - 20 * DAY),
				{ v: 1, ts: iso(NOW - 19 * DAY), key: "a", event: "approved", experiment: "E-1" },
				proposed("a", NOW - 18 * DAY),
				{ v: 1, ts: iso(NOW - 17 * DAY), key: "a", event: "approved", experiment: "E-2" },
			];
			const path = writeLedger(events);
			compactLedger(path, NOW, S, silentLog);
			expect(parseLedger(readFileSync(path, "utf8"))).toEqual(events.slice(0, 5));
		});

		test("a ledger over 1 MiB warns candidate_ledger_large", () => {
			const lines: string[] = [];
			let bytes = 0;
			for (let i = 0; bytes < MAX_LEDGER_BYTES + 1024; i++) {
				const line = JSON.stringify(seen(`k-${i}`, dayOf(NOW - DAY)));
				lines.push(line);
				bytes += Buffer.byteLength(line) + 1;
			}
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${lines.join("\n")}\n`);
			expect(Buffer.byteLength(readFileSync(path, "utf8"))).toBeGreaterThan(MAX_LEDGER_BYTES);
			const captured: string[] = [];
			const capturing = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			compactLedger(path, NOW, S, capturing);
			expect(captured.some((line) => line.includes("event=candidate_ledger_large"))).toBe(true);
		});
	});

	test("a real retro ledger (11-09..11-11) parses line for line", () => {
		const text = readFileSync(join(import.meta.dir, "fixtures", "candidates-2026-11-09_11.jsonl"), "utf8");
		expect(parseLedger(text)).toHaveLength(text.trim().split("\n").length);
	});
});
