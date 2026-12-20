import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { resolvePeers } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import { buildSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import { openStore } from "../src/store/db";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/** Dashboard reads keep a read-only handle per database; release them so no temporary home keeps a file open. */
afterEach(closeReadDbs);

describe("dashboard-channel-board", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-28T01:00:00Z");
	const MIN = 60_000;
	const DAY = 24 * 3_600_000;
	const CH_ROOT = "100000000000000101";
	const CH_PEER = "100000000000000102";

	let tempRoot: string;
	let ownHome: string;
	let peerHome: string;

	beforeEach(() => {
		tempRoot = tempDir("jabbu-channel-board-");
		ownHome = join(tempRoot, "own");
		peerHome = join(tempRoot, "bot-b");
		mkdirSync(ownHome, { recursive: true });
		mkdirSync(peerHome, { recursive: true });
	});

	const makeDeps = (extra: Partial<SnapshotDeps> = {}): SnapshotDeps => ({
		homeDir: ownHome,
		repoDir: "/srv/jabbu-pocket",
		timezone: "Asia/Seoul",
		config: {
			dashboard: {
				channelNames: { [CH_ROOT]: "#루트", [CH_PEER]: "#bot-b" },
				peerHomes: [{ name: "bot-b", home: peerHome }],
			},
		} as unknown as JabbuConfig,
		peers: resolvePeers({ port: 1, peerHomes: [{ name: "bot-b", home: peerHome }] }, "Asia/Seoul"),
		now: () => NOW,
		callDaemon: async () => {
			throw new Error("no daemon");
		},
		run: async () => ({ code: 1, stdout: "", timedOut: false }),
		ompVersion: async () => "omp-stub 0.0.0",
		collectGates: () => [],
		...extra,
	});

	function withDb(dir: string, fn: (db: Database) => void): void {
		const path = join(dir, "jabbu.db");
		openStore({ path, clock: { now: () => NOW }, redact: (s) => s }).close();
		const db = new Database(path, { strict: true });
		try {
			fn(db);
		} finally {
			db.close();
		}
	}

	function addLane(
		db: Database,
		dir: string,
		name: string,
		title: string,
		status: string,
		cwd: string,
		updatedAt: number,
		meta: unknown = {},
	): void {
		const origin = `jabbu/work/${name}`;
		db.run("INSERT OR IGNORE INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			origin,
			join(dir, "sessions", encodeURIComponent(origin)),
			NOW,
		]);
		db.run(
			`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
			[
				name,
				title,
				`111111111111111111:${name}`,
				origin,
				cwd,
				join(dir, "sessions", encodeURIComponent(origin)),
				status,
				JSON.stringify(meta),
				updatedAt - 10 * MIN,
				updatedAt,
			],
		);
	}

	describe("channel strip and lane-aware work board", () => {
		test("includes peer and closed landing lanes and drops fully merged ones", async () => {
			withDb(ownHome, (db) => {
				addLane(
					db,
					ownHome,
					"L-20261125-01",
					"오래된 머지 대기 레인",
					"closed",
					"/home/user/work/wt/widgets-old",
					NOW - 3 * DAY,
					{
						repo: "acme/widgets",
						land: { state: "pending", prLand: { url: "https://github.com/acme/widgets/pull/42" } },
					},
				);
				addLane(
					db,
					ownHome,
					"L-20261125-02",
					"완전 종료 레인",
					"closed",
					"/home/user/work/wt/widgets-done",
					NOW - 3 * DAY,
					{ land: { state: "merged" } },
				);
			});
			withDb(peerHome, (db) => {
				addLane(
					db,
					peerHome,
					"L-20261128-09",
					"bot-b PR 열린 레인",
					"closed",
					"/home/user/work/wt/bot-b-pr",
					NOW - 30 * MIN,
					{
						repo: "/home/user/work/jabbu-pocket",
						land: { state: "pr-open", prLand: { url: "https://github.com/acme/jabbu-pocket/pull/9" } },
					},
				);
			});

			const snap = await buildSnapshot(makeDeps());
			expect(snap.lanes.ok).toBe(true);
			if (snap.lanes.ok) {
				const names = snap.lanes.items.map((l) => l.name);
				expect(names).toContain("L-20261125-01");
				expect(names).toContain("bot-b:L-20261128-09");
				expect(names).not.toContain("L-20261125-02");
				const peerLane = snap.lanes.items.find((l) => l.name === "bot-b:L-20261128-09");
				expect(peerLane?.install).toBe("bot-b");
				expect(peerLane?.landState).toBe("pr-open");
				expect(peerLane?.repo).toBe("jabbu-pocket");
			}
		});

		test("botName comes from the channel displayName", async () => {
			withDb(ownHome, (db) => {
				addLane(db, ownHome, "L-20261207-01", "본체 레인", "working", "/srv/jabbu-pocket", NOW, {
					repo: "jabbu-pocket",
				});
			});
			withDb(peerHome, (db) => {
				addLane(db, peerHome, "L-20261207-02", "bot-b 레인", "working", "/srv/widgets", NOW, { repo: "widgets" });
			});
			const deps = makeDeps();
			const snap = await buildSnapshot({
				...deps,
				config: { ...deps.config, channels: { discord: { displayName: "송박" } } } as JabbuConfig,
			});
			expect(snap.botName).toBe("송박");
		});
	});
});
