import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";

// How the main ledger reads and writes rows another version (or a hand edit) left in a shape the current code never writes.
describe("store rows", () => {
	const tempDir = useTempDirs();
	const ORIGIN = "discord/ch/300000000000000001";
	let store: Store;
	let raw: Database;

	beforeEach(() => {
		const path = join(tempDir("jabbu-store-rows-"), "jabbu.db");
		store = openStore({ path, clock: new FakeClock(), redact: (text) => text });
		raw = new Database(path, { strict: true });
	});
	afterEach(() => {
		raw.close();
		store.close();
	});

	test("an inbound row without a thread_ref reads its own message id as the thread", () => {
		const platformMessageId = "300000000000000001:700000000000000001";
		store.ensureOrigin(ORIGIN, "/s");
		store.recordInbound({ originKey: ORIGIN, platformMessageId, textRef: "hello", threadRef: "300000000000000001:9" });
		raw.query("UPDATE inbound SET thread_ref = NULL").run();
		expect(store.getInbound(platformMessageId)?.threadRef).toBe(platformMessageId);
		expect(store.listInbound({ originKey: ORIGIN }).map((row) => row.threadRef)).toEqual([platformMessageId]);
	});

	test("only NULL board mentions read as none; an empty string is refused", () => {
		const post = { channel: "general", authorOrigin: "lane/a", authorLabel: "a", text: "hi" };
		const none = store.laneBoard.addPost({ ...post, mentions: [] });
		const some = store.laneBoard.addPost({ ...post, mentions: ["b", "c"] });
		expect(raw.query("SELECT mentions FROM board_posts ORDER BY id").values()).toEqual([[null], ['["b","c"]']]);
		expect(store.laneBoard.getPost(none.id)?.mentions).toEqual([]);
		expect(store.laneBoard.getPost(some.id)?.mentions).toEqual(["b", "c"]);
		raw.query("UPDATE board_posts SET mentions = '' WHERE id = ?").run(some.id);
		expect(() => store.laneBoard.getPost(some.id)).toThrow(SyntaxError);
		expect(() => store.laneBoard.listPosts("general", 0, 10)).toThrow(SyntaxError);
	});

	test("a reservation whose stored list does not parse still changes state, and a notice key clears the notice", () => {
		const { id } = store.insertLaneReservation({
			originKey: ORIGIN,
			threadRef: "300000000000000001:9",
			repo: "/work/repo",
			after: ["lane-a"],
			startArgs: {},
			expiresAt: 10,
		});
		const stored = () => raw.query("SELECT state, notice FROM lane_reservations WHERE id = ?").get(id);
		store.moveLaneReservation(id, ["waiting"], "waiting", { notice: "blocked" });
		raw.query("UPDATE lane_reservations SET after_json = 'broken' WHERE id = ?").run(id);
		expect(store.moveLaneReservation(id, ["waiting"], "ready")).toBe(true);
		expect(stored()).toEqual({ state: "ready", notice: "blocked" });
		expect(store.moveLaneReservation(id, ["ready"], "waiting", { notice: undefined })).toBe(true);
		expect(stored()).toEqual({ state: "waiting", notice: null });
	});
});
