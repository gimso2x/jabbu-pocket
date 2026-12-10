import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	readWebChanges,
	readWebConversations,
	readWebMessages,
	readWebWatermark,
	WEB_MESSAGES_DDL,
} from "../src/store/web-messages";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

let dirs: string[] = [];

beforeEach(() => {
	dirs = [];
});

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeHome(): string {
	const dir = tempDir("jabbu-web-messages-");
	dirs.push(dir);
	return dir;
}

describe("initial load serves the newest messages (r48 W-F3)", () => {
	function seed(dir: string, conversation: string, count: number, thread?: string): void {
		const db = new Database(join(dir, "jabbu.db"));
		db.exec(WEB_MESSAGES_DDL);
		const insert = db.query(
			"INSERT INTO web_messages (conversation, thread, role, text, created_at) VALUES (?, ?, 'assistant', ?, ?)",
		);
		// One transaction: 250 autocommit inserts cost a fsync each (~160 ms here), one batch costs one.
		db.transaction((n: number) => {
			for (let i = 1; i <= n; i += 1) insert.run(conversation, thread ?? null, `msg ${i}`, 1000 + i);
		})(count);
		db.close();
	}

	test("a 250-message conversation initially returns the newest 200, oldest first", () => {
		const dir = makeHome();
		seed(dir, "w_x", 250);
		const rows = readWebMessages(dir, "w_x");
		expect(rows).toHaveLength(200);
		expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 200 }, (_, i) => i + 51));
		expect(rows[0]?.text).toBe("msg 51");
		expect(rows.at(-1)?.text).toBe("msg 250");
	});

	test("an explicit after cursor still pages forward, and SSE still catches newer rows", () => {
		const dir = makeHome();
		seed(dir, "w_x", 250);
		expect(readWebMessages(dir, "w_x", { after: 240 }).map((r) => r.id)).toEqual([
			241, 242, 243, 244, 245, 246, 247, 248, 249, 250,
		]);
		const db = new Database(join(dir, "jabbu.db"));
		db.transaction(() => {
			db.query(
				"INSERT INTO web_messages (conversation, role, text, created_at) VALUES ('w_x', 'assistant', 'msg 251', 2001)",
			).run();
			db.query(
				"INSERT INTO web_messages (conversation, role, text, created_at) VALUES ('w_x', 'assistant', 'msg 252', 2002)",
			).run();
		})();
		db.close();
		expect(readWebChanges(dir, 250, 0, "w_x").map((r) => r.id)).toEqual([251, 252]);
	});

	test("a 250-message thread initially returns its newest 200", () => {
		const dir = makeHome();
		seed(dir, "w_x", 250, "w_m0000001");
		const rows = readWebMessages(dir, "w_x", { thread: "w_m0000001" });
		expect(rows).toHaveLength(200);
		expect(rows[0]?.id).toBe(51);
		expect(rows.at(-1)?.id).toBe(250);
	});
});

describe("corrupt web_messages DB degrades to an empty web view", () => {
	test("a garbage jabbu.db returns fallbacks instead of throwing", () => {
		const dir = makeHome();
		writeFileSync(join(dir, "jabbu.db"), "this is not a sqlite database");
		expect(readWebConversations(dir)).toEqual([]);
		expect(readWebMessages(dir, "w_x")).toEqual([]);
		expect(readWebWatermark(dir)).toEqual({ maxId: 0, maxEditedAt: 0 });
		expect(readWebChanges(dir, 0, 0)).toEqual([]);
	});

	test("a valid DB still reads its rows", () => {
		const dir = makeHome();
		const db = new Database(join(dir, "jabbu.db"));
		db.exec(WEB_MESSAGES_DDL);
		db.query("INSERT INTO web_messages (conversation, role, text, created_at) VALUES (?, 'assistant', 'hi', 1000)").run(
			"w_x",
		);
		db.close();
		const rows = readWebMessages(dir, "w_x");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.text).toBe("hi");
	});
});
