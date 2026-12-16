import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	isSessionCreateHeld,
	readSessionCreateBudget,
	recordSessionCreateFailure,
	releaseSessionCreateBudgetForRetry,
	SESSION_CREATE_MAX_FAILURES,
} from "../src/core/mailbox-session-guard";
import { createLogger } from "../src/log";
import { newestSessionFile } from "../src/omp/session-heal";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

function session(dir: string, name: string, header: string, mtimeSeconds: number): string {
	const file = join(dir, name);
	writeFileSync(file, `${header}\n{"type":"message"}\n`);
	utimesSync(file, new Date(mtimeSeconds * 1000), new Date(mtimeSeconds * 1000));
	return file;
}

function freshDir(): string {
	const dir = join(tempDir("jabbu-aj-heal-"), "sessions");
	mkdirSync(dir);
	return dir;
}

describe("newestSessionFile follows omp's continuation chain", () => {
	test("an older file whose header continues the newest one is the resumed session", () => {
		const dir = freshDir();
		session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 2000);
		const b = session(dir, "b.jsonl", '{"type":"session","id":"sess-b","continuationOf":"sess-a"}', 1000);
		expect(newestSessionFile(dir)).toBe(b);
	});

	test("a title line before the session header does not hide the link", () => {
		const dir = freshDir();
		session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 2000);
		const b = session(
			dir,
			"b.jsonl",
			'{"type":"title","title":"t"}\n{"type":"session","id":"sess-b","continuationOf":"sess-a"}',
			1000,
		);
		expect(newestSessionFile(dir)).toBe(b);
	});

	test("a header-only file without a trailing newline still links", () => {
		const dir = freshDir();
		session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 2000);
		const b = join(dir, "b.jsonl");
		writeFileSync(b, '{"type":"session","id":"sess-b","continuationOf":"sess-a"}');
		utimesSync(b, new Date(1_000_000), new Date(1_000_000));
		expect(newestSessionFile(dir)).toBe(b);
	});

	test("a multi-hop chain ends at its last link", () => {
		const dir = freshDir();
		session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 3000);
		session(dir, "b.jsonl", '{"type":"session","id":"sess-b","continuationOf":"sess-a"}', 2000);
		const c = session(dir, "c.jsonl", '{"type":"session","id":"sess-c","continuationOf":"sess-b"}', 1000);
		expect(newestSessionFile(dir)).toBe(c);
	});

	test("without a continuation link the newest file wins", () => {
		const dir = freshDir();
		const a = session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 2000);
		session(dir, "b.jsonl", '{"type":"session","id":"sess-b","continuationOf":"sess-gone"}', 1000);
		expect(newestSessionFile(dir)).toBe(a);
	});

	test("a continuation cycle terminates", () => {
		const dir = freshDir();
		session(dir, "a.jsonl", '{"type":"session","id":"sess-a","continuationOf":"sess-b"}', 2000);
		session(dir, "b.jsonl", '{"type":"session","id":"sess-b","continuationOf":"sess-a"}', 1000);
		expect(newestSessionFile(dir)).toBeDefined();
	});

	test("an invalid header and an empty file never count as a link", () => {
		const dir = freshDir();
		const a = session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 2000);
		session(dir, "b.jsonl", "not json", 1000);
		writeFileSync(join(dir, "c.jsonl"), "");
		utimesSync(join(dir, "c.jsonl"), new Date(500_000), new Date(500_000));
		expect(newestSessionFile(dir)).toBe(a);
	});

	test("a continuation header that is not a session record is ignored", () => {
		const dir = freshDir();
		const a = session(dir, "a.jsonl", '{"type":"session","id":"sess-a"}', 2000);
		session(dir, "b.jsonl", '{"type":"message","id":"sess-b","continuationOf":"sess-a"}', 1000);
		expect(newestSessionFile(dir)).toBe(a);
	});
});

describe("releaseSessionCreateBudgetForRetry", () => {
	const log = createLogger({ sink: () => {}, clock: { now: () => 0 }, redact });
	const open = () => new Store({ path: ":memory:", clock: { now: () => 0 }, timezone: "UTC", redact });

	test("forgives one failure, lifts the hold, and one more failure re-locks", () => {
		const store = open();
		for (let i = 0; i < SESSION_CREATE_MAX_FAILURES; i++) recordSessionCreateFailure(store, "o1", "boom", i, log);
		expect(isSessionCreateHeld(store, "o1")?.failures).toBe(SESSION_CREATE_MAX_FAILURES);
		releaseSessionCreateBudgetForRetry(store, "o1");
		expect(isSessionCreateHeld(store, "o1")).toBeUndefined();
		expect(readSessionCreateBudget(store, "o1")).toMatchObject({
			failures: SESSION_CREATE_MAX_FAILURES - 1,
			exhausted: false,
			reason: "boom",
		});
		recordSessionCreateFailure(store, "o1", "again", 9, log);
		expect(isSessionCreateHeld(store, "o1")).toMatchObject({ failures: SESSION_CREATE_MAX_FAILURES, exhausted: true });
		store.close();
	});

	test("is a no-op without a budget or with zero failures", () => {
		const store = open();
		releaseSessionCreateBudgetForRetry(store, "none");
		expect(readSessionCreateBudget(store, "none")).toBeUndefined();
		store.setCursor(
			"session_create_budget:zero",
			JSON.stringify({ failures: 0, exhausted: false, reason: "", updatedAt: 1 }),
		);
		releaseSessionCreateBudgetForRetry(store, "zero");
		expect(readSessionCreateBudget(store, "zero")).toEqual({
			failures: 0,
			exhausted: false,
			reason: "",
			updatedAt: 1,
		});
		store.close();
	});
});
