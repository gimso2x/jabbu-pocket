// A kept directory scan must answer what `existsSync(agy marker)` + `newestSessionFile` answer after every change.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEditOverlaps } from "../src/dashboard/edit-overlap";
import { createSessionDirScanner } from "../src/dashboard/session-dir-scan";
import { newestSessionFile } from "../src/omp/session-heal";

let root: string;
let dir: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "session-dir-scan-"));
	dir = join(root, "e1");
	mkdirSync(dir);
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const oracle = (d: string) => ({
	agy: existsSync(join(d, "agy-conversation.json")),
	newest: existsSync(d) ? newestSessionFile(d) : undefined,
});

let tick = 0;
/** Each call stamps `d` an hour or more in the past and later than the last stamp: a settled directory that changed. */
const settle = (d: string): void => {
	tick += 1;
	const at = new Date(Date.now() - 3_600_000 * 24 + tick * 1_000);
	utimesSync(d, at, at);
};
const put = (name: string, text: string, ageSec: number): string => {
	const file = join(dir, name);
	writeFileSync(file, text);
	const at = new Date(Date.now() - ageSec * 1_000);
	utimesSync(file, at, at);
	return file;
};

describe("session directory scan", () => {
	test("matches the uncached answer after each kind of change", () => {
		const scan = createSessionDirScanner();
		const outside = join(root, "other.jsonl");
		writeFileSync(outside, "{}\n");
		// [what changed, the change, whether the directory's own entries changed (its mtime moves)]
		const steps: Array<[string, () => void, boolean]> = [
			["empty directory", () => {}, true],
			["a first session", () => void put("a.jsonl", "{}\n", 300), true],
			["a newer one", () => void put("b.jsonl", "{}\n", 100), true],
			["an empty newest file is skipped", () => void put("c.jsonl", "", 10), true],
			["the empty file gets content", () => void put("c.jsonl", "{}\n", 10), false],
			["an older file is written in place and becomes the newest", () => void put("a.jsonl", "{}\n{}\n", 1), false],
			["a non-jsonl file", () => void writeFileSync(join(dir, "notes.txt"), "x"), true],
			["a link out of the directory is no session", () => symlinkSync(outside, join(dir, "z.jsonl")), true],
			["a hardlinked newest is no session", () => linkSync(join(dir, "a.jsonl"), join(root, "alias.jsonl")), false],
			["the hardlink is removed", () => unlinkSync(join(root, "alias.jsonl")), false],
			["an agy pointer", () => void writeFileSync(join(dir, "agy-conversation.json"), "{}"), true],
			["the newest is deleted", () => unlinkSync(join(dir, "a.jsonl")), true],
			["the agy pointer is deleted", () => unlinkSync(join(dir, "agy-conversation.json")), true],
			["the directory is removed", () => rmSync(dir, { recursive: true }), false],
			["the directory is back and empty", () => mkdirSync(dir), true],
		];
		for (const [label, change, entriesChanged] of steps) {
			change();
			if (entriesChanged && existsSync(dir)) settle(dir);
			expect({ label, ...scan(dir) }).toEqual({ label, ...oracle(dir) });
			expect({ label, ...scan(dir) }).toEqual({ label, ...oracle(dir) });
		}
	});

	test("lists a settled directory once until it changes", () => {
		const listed: string[] = [];
		const scan = createSessionDirScanner(Date.now, (d) => {
			listed.push(d);
			return ["a.jsonl"];
		});
		put("a.jsonl", "{}\n", 5);
		settle(dir);
		scan(dir);
		scan(dir);
		scan(dir);
		expect(listed).toEqual([dir]);
		put("b.jsonl", "{}\n", 1);
		settle(dir);
		scan(dir);
		expect(listed).toEqual([dir, dir]);
	});

	test("a directory changed a moment ago is listed every time", () => {
		const listed: string[] = [];
		const scan = createSessionDirScanner(Date.now, (d) => {
			listed.push(d);
			return [];
		});
		scan(dir);
		scan(dir);
		expect(listed).toHaveLength(2);
	});

	test("a missing directory is not remembered", () => {
		const scan = createSessionDirScanner();
		const gone = join(root, "missing");
		expect(scan(gone)).toEqual({ agy: false, newest: undefined });
		mkdirSync(gone);
		put("a.jsonl", "{}\n", 5);
		writeFileSync(join(gone, "s.jsonl"), "{}\n");
		expect(scan(gone).newest).toBe(oracle(gone).newest);
	});

	test("forgets the oldest listings once it holds a very large number of directories", () => {
		const listed: string[] = [];
		const scan = createSessionDirScanner(Date.now, (d) => {
			listed.push(d);
			return [];
		});
		const dirs = Array.from({ length: 2_001 }, (_, i) => join(root, `d${i}`));
		for (const d of dirs) {
			mkdirSync(d);
			settle(d);
			scan(d);
		}
		expect(listed).toHaveLength(2_001);
		scan(dirs.at(-1) as string);
		expect(listed).toHaveLength(2_001);
		scan(dirs[0] as string);
		expect(listed).toHaveLength(2_002);
	});
});

describe("readEditOverlaps over kept directory scans", () => {
	const NOW = Date.parse("2026-11-25T03:00:00Z");

	/** A session jsonl in `d` whose one edit call wrote `path` a minute before NOW; its mtime is NOW (+ `lateSec`). */
	const sessionIn = (d: string, name: string, path: string, lateSec = 0): void => {
		const record = {
			type: "message",
			timestamp: new Date(NOW - 60_000).toISOString(),
			message: { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path } }] },
		};
		const file = join(d, name);
		writeFileSync(file, `${JSON.stringify(record)}\n`);
		utimesSync(file, NOW / 1000 + lateSec, NOW / 1000 + lateSec);
	};

	test("a new session file, a removed one and an agy pointer show up on the next snapshot", async () => {
		const [a, b] = [join(root, "a"), join(root, "b")];
		for (const d of [a, b]) mkdirSync(d);
		sessionIn(a, "s.jsonl", "/r/shared.ts");
		sessionIn(b, "s.jsonl", "/r/shared.ts");
		const db = new Database(join(root, "jabbu.db"), { strict: true });
		db.run("CREATE TABLE origins (origin_key TEXT, session_dir TEXT, session_file TEXT, updated_at INTEGER)");
		db.run("CREATE TABLE lanes (origin_key TEXT, name TEXT, status TEXT)");
		db.run("CREATE TABLE tasks (task_id TEXT, agent TEXT, host TEXT, status TEXT)");
		db.run("INSERT INTO origins VALUES ('oa', ?, NULL, 2)", [a]);
		db.run("INSERT INTO origins VALUES ('ob', ?, NULL, 1)", [b]);
		const snapshot = async () => {
			for (const d of [a, b]) settle(d);
			return (await readEditOverlaps({ db, now: NOW, peers: [], threads: [], listing: () => undefined })).overlaps;
		};
		try {
			expect((await snapshot())?.lines).toEqual(["파일 겹침 /r/shared.ts · oa ↔ ob"]);
			expect((await snapshot())?.lines).toEqual(["파일 겹침 /r/shared.ts · oa ↔ ob"]);
			// omp resumed `b` into a newer session file that edits something else: `b` no longer overlaps.
			sessionIn(b, "next.jsonl", "/r/other.ts", 30);
			expect(await snapshot()).toBeUndefined();
			unlinkSync(join(b, "next.jsonl"));
			expect((await snapshot())?.lines).toEqual(["파일 겹침 /r/shared.ts · oa ↔ ob"]);
			writeFileSync(join(a, "agy-conversation.json"), "{}");
			expect(await snapshot()).toEqual({ hints: {}, lines: [], agy: ["oa"] });
		} finally {
			db.close();
		}
	});
});
