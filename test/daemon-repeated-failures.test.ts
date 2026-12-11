import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import {
	REPEAT_THRESHOLD,
	REPEAT_WINDOW_MS,
	RepeatedFailureAlerts,
	watchWarnings,
} from "../src/daemon/daemon-repeated-failures";
import { createLogger, type LogFields } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";

let dir: string;
let store: Store;
let clock: FakeClock;
let posts: Array<{ scope: string; text: string }>;
let routable: boolean;
let alerts: RepeatedFailureAlerts;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-repeated-"));
	clock = new FakeClock();
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	posts = [];
	routable = true;
	alerts = new RepeatedFailureAlerts({
		store: () => store,
		clock,
		log: createLogger({ sink: () => {}, clock, redact }),
		post: () => (routable ? (scope, text) => posts.push({ scope, text }) : undefined),
	});
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** `n` occurrences of `event`, one minute apart. */
function fail(n: number, event = "wiki_note_failed", fields: LogFields = { error: "outbox missing" }): void {
	for (let i = 0; i < n; i += 1) {
		alerts.observe(event, fields);
		clock.advance(60_000);
	}
}

describe("RepeatedFailureAlerts", () => {
	test("below the threshold nothing is posted; reaching it posts once with the event and last error", () => {
		fail(REPEAT_THRESHOLD - 1);
		expect(posts).toEqual([]);
		fail(1, "wiki_note_failed", { error: "sweep exited 2" });
		expect(posts).toHaveLength(1);
		expect(posts[0]?.scope).toBe("repeat:wiki_note_failed");
		expect(posts[0]?.text).toContain("wiki_note_failed");
		expect(posts[0]?.text).toContain("sweep exited 2");
	});

	test("further occurrences inside the 24h repeat window post nothing more", () => {
		fail(REPEAT_THRESHOLD + 20);
		expect(posts).toHaveLength(1);
	});

	test("each watched event counts on its own; an unwatched warning never posts", () => {
		fail(REPEAT_THRESHOLD - 1, "wiki_note_failed");
		fail(REPEAT_THRESHOLD - 1, "records_commit_failed");
		fail(REPEAT_THRESHOLD * 3, "model_apply_unavailable");
		expect(posts).toEqual([]);
		fail(1, "records_commit_failed");
		expect(posts.map((p) => p.scope)).toEqual(["repeat:records_commit_failed"]);
	});

	test("occurrences spread wider than the window never reach the threshold", () => {
		for (let i = 0; i < REPEAT_THRESHOLD * 2; i += 1) {
			alerts.observe("wiki_note_failed", { error: "x" });
			clock.advance(REPEAT_WINDOW_MS / (REPEAT_THRESHOLD - 1));
		}
		expect(posts).toEqual([]);
	});

	test("a burst after a quiet window is told again (the old incident resolves first)", () => {
		fail(REPEAT_THRESHOLD);
		clock.advance(REPEAT_WINDOW_MS);
		fail(REPEAT_THRESHOLD);
		expect(posts).toHaveLength(2);
	});

	test("with no routable owner nothing is recorded, so the first routable occurrence posts", () => {
		routable = false;
		fail(REPEAT_THRESHOLD + 1);
		expect(posts).toEqual([]);
		routable = true;
		fail(1);
		expect(posts).toHaveLength(1);
	});

	test("a non-string error field reads as unknown", () => {
		fail(REPEAT_THRESHOLD, "records_commit_failed", { error: { code: 1 } });
		expect(posts[0]?.text).toContain("알 수 없음");
	});
});

describe("watchWarnings", () => {
	test("writes every level through and shows only warnings to the observer, after they are written", () => {
		const order: string[] = [];
		const inner = createLogger({ sink: (line) => order.push(`log:${/event=(\S+)/.exec(line)?.[1]}`), clock, redact });
		const log = watchWarnings(inner, (event) => order.push(`seen:${event}`));
		log.info("a");
		log.warn("b", { x: 1 });
		log.error("c");
		expect(order).toEqual(["log:a", "log:b", "seen:b", "log:c"]);
	});
});
