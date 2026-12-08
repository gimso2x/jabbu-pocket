import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteLaneAttachGuidance } from "../src/cli/lanes-attach-remote";

let dir = "";

afterEach(() => {
	if (dir !== "") rmSync(dir, { recursive: true, force: true });
	dir = "";
});

/** A ledger with only the columns the guidance reads, holding a remote lane at `epoch`. */
function ledger(lane: { name: string; originKey: string; epoch: number; remoteSessionDir: string }): void {
	dir = mkdtempSync(join(tmpdir(), "jabbu-attach-"));
	const db = new Database(join(dir, "jabbu.db"));
	db.run("CREATE TABLE lanes (name TEXT, origin_key TEXT, cwd TEXT, meta TEXT)");
	db.run(
		"CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT, updated_at INTEGER)",
	);
	db.run("INSERT INTO lanes (name, origin_key, cwd, meta) VALUES (?, ?, ?, ?)", [
		lane.name,
		lane.originKey,
		"/srv/work/proj",
		JSON.stringify({
			host: "node2",
			remoteWorktree: "/srv/work/proj",
			remoteSessionDir: lane.remoteSessionDir,
		}),
	]);
	db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, ?, ?, ?)", [
		lane.originKey,
		lane.epoch,
		"/tmp/sessions",
		0,
	]);
	db.close();
}

function guidance(lane: string): string[] {
	const lines: string[] = [];
	const hosts = { node2: { ssh: "worker@node2", ompProfile: "lanes" } } as Record<
		string,
		import("../src/config-dispatch-hosts").DispatchHostConfig
	>;
	expect(remoteLaneAttachGuidance(dir, lane, hosts, (line) => lines.push(line))).toBe(true);
	return lines;
}

describe("remoteLaneAttachGuidance", () => {
	test("the manual ssh command uses the epoch's remote session dir", () => {
		ledger({
			name: "lane-1",
			originKey: "jabbu/work/lane-1",
			epoch: 2,
			remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1",
		});
		const lines = guidance("lane-1");
		expect(lines.join("\n")).toContain("--session-dir /srv/jabbu/lanes/lane-1/e2");
	});

	test("epoch 1 keeps the recorded dir", () => {
		ledger({
			name: "lane-1",
			originKey: "jabbu/work/lane-1",
			epoch: 1,
			remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1",
		});
		const lines = guidance("lane-1");
		expect(lines.join("\n")).toContain("--session-dir /srv/jabbu/lanes/lane-1/e1");
	});

	test("an unknown lane is not a remote lane", () => {
		ledger({
			name: "lane-1",
			originKey: "jabbu/work/lane-1",
			epoch: 1,
			remoteSessionDir: "/srv/jabbu/lanes/lane-1/e1",
		});
		const lines: string[] = [];
		expect(remoteLaneAttachGuidance(dir, "lane-9", undefined, (line) => lines.push(line))).toBe(false);
		expect(lines).toHaveLength(0);
	});
});
