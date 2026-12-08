import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSnapshot } from "../src/dashboard/snapshot";
import { openStore } from "../src/store/db";

// The turn board reads a thread's first row and its open rows from its recent rows when those are the whole thread,
// and from the ledger when the thread is longer: both ways must show the same card.

const NOW = Date.parse("2026-11-05T10:00:00Z");
const MINUTE = 60_000;

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-turn-rows-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** One origin per distinct key and its inbound rows, written through raw SQL after the schema exists. */
function seed(rows: Array<{ origin: string; text: string; state: string; createdAt: number }>): void {
	const dbPath = join(home, "jabbu.db");
	openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
	const db = new Database(dbPath, { strict: true });
	for (const origin of new Set(rows.map((row) => row.origin))) {
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			origin,
			join(home, "sessions", encodeURIComponent(origin)),
			NOW,
		]);
	}
	for (const [index, row] of rows.entries()) {
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref)
			 VALUES (?, ?, 1, ?, ?, ?, ?)`,
			[`m${index}`, row.origin, row.text, row.state, row.createdAt, `${row.origin.split("/")[2]}:${index}`],
		);
	}
	db.close();
}

test("a thread longer than its recent rows and one within them both show their first row and their open rows", async () => {
	const long = "discord/ch/300000000000000001/t/100000000000000001";
	const short = "discord/ch/300000000000000002/t/100000000000000001";
	seed([
		{ origin: long, text: "긴 대화의 첫 요청", state: "answered", createdAt: NOW - 60 * MINUTE },
		{ origin: long, text: "오래 걸려 있는 요청", state: "uncertain", createdAt: NOW - 59 * MINUTE },
		...Array.from({ length: 23 }, (_, n) => ({
			origin: long,
			text: `뒤따른 요청 ${n + 1}`,
			state: "answered",
			createdAt: NOW - (50 - n) * MINUTE,
		})),
		{ origin: short, text: "짧은 대화의 첫 요청", state: "answered", createdAt: NOW - 9 * MINUTE },
		{ origin: short, text: "기다리는 요청", state: "pending", createdAt: NOW - 8 * MINUTE },
		{ origin: short, text: "보내는 중인 요청", state: "sending", createdAt: NOW - 7 * MINUTE },
	]);
	const snapshot = await buildSnapshot({
		homeDir: home,
		repoDir: "/srv/jabbu",
		timezone: "Asia/Seoul",
		config: undefined,
		now: () => NOW,
		callDaemon: async () => {
			throw new Error("no daemon");
		},
		run: async () => ({ code: 1, stdout: "", timedOut: false }),
		ompVersion: async () => "omp-stub 0.0.0",
		hostOps: () => {
			throw new Error("no hosts");
		},
		collectGates: () => [],
	});
	if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
	const a = snapshot.turns.threads.find((item) => item.originKey === long);
	const b = snapshot.turns.threads.find((item) => item.originKey === short);
	if (a === undefined || b === undefined) throw new Error("both threads must be on the board");
	// 25 rows: the first row and the open one are older than the 20 recent rows.
	expect([a.title, a.recent.length, a.openCount, a.column]).toEqual(["긴 대화의 첫 요청", 20, 1, "attention"]);
	expect(a.recent.map((turn) => turn.preview)).not.toContain("오래 걸려 있는 요청");
	// 3 rows: all of them are the recent rows; `sending` counts as open.
	expect([b.title, b.recent.length, b.openCount, b.pendingCount]).toEqual(["짧은 대화의 첫 요청", 3, 2, 1]);
});
