import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { Store } from "../src/store/db";

let dir: string;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-identity-"));
	store = openBotStore(join(dir, "jabbu.db"), { now: () => 1_000_000 }, "Asia/Seoul");
	store.ensureOrigin("o1", join(dir, "s1"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

test("a re-receive that differs only by an envelope is no conflict and the first row keeps its text", () => {
	store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hello" });
	const again = store.recordInbound({
		originKey: "o1",
		platformMessageId: "m1",
		textRef: "NOTICE\n\nhello",
		identityText: "hello",
	});
	expect(again).toMatchObject({ inserted: false, conflict: false });
	expect(store.getInbound("m1")?.textRef).toBe("hello");
});

test("a first row stored with the envelope keeps it on a raw-identity re-receive", () => {
	const first = store.recordInbound({
		originKey: "o1",
		platformMessageId: "m2",
		textRef: "NOTICE\n\nhello",
		identityText: "hello",
	});
	expect(first.row.textRef).toBe("NOTICE\n\nhello");
	expect(store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: "hello" }).conflict).toBe(true);
});

test("different content is still a conflict", () => {
	store.recordInbound({ originKey: "o1", platformMessageId: "m3", textRef: "hello" });
	const again = store.recordInbound({
		originKey: "o1",
		platformMessageId: "m3",
		textRef: "NOTICE\n\nbye",
		identityText: "bye",
	});
	expect(again.conflict).toBe(true);
});
