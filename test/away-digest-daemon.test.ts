import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { JabbuConfig } from "../src/config";
import { DaemonAway } from "../src/daemon/daemon-away";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonInbound } from "../src/daemon/daemon-sink";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const OTHER = "100000000000000002";
const ROOM = "300000000000000001";
const ORIGIN = "discord/dm/200000000000000001";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-02T09:00:00Z");

describe("DaemonAway", () => {
	let home: string;
	let now: number;
	let store: Store;
	let ctx: DaemonContext;
	let transport: FakeDiscordTransport;
	let notices: string[];
	let logs: string[];
	let postThrows: boolean;
	let postFalse: boolean;
	let away: DaemonAway;
	let seq: number;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-away-daemon-"));
		now = T0;
		seq = 0;
		notices = [];
		logs = [];
		postThrows = false;
		postFalse = false;
		const clock = { now: () => now };
		store = new Store({ path: join(home, "jabbu.db"), clock, timezone: "Asia/Seoul", redact });
		store.ensureOrigin(ORIGIN, join(home, "s"));
		transport = new FakeDiscordTransport();
		transport.history.set(ROOM, [
			{
				id: String(BigInt(snowflakeAt(T0 + 5 * HOUR)) + 1n),
				channel_id: ROOM,
				author: { id: OTHER },
				content: "hello there",
				type: 0,
			},
		]);
		const config = {
			homeDir: home,
			timezone: "Asia/Seoul",
			channels: { discord: { ownerUserId: OWNER, alertChannelId: "alert-channel", awayChannelIds: [ROOM] } },
		};
		const options = {
			config: config as unknown as JabbuConfig,
			statfs: ROOMY_STATFS,
			hostLoad: IDLE_HOST_LOAD,
			channels: [{ port: new DiscordChannel(transport, { ownerUserId: OWNER }) }],
		} as unknown as DaemonOptions;
		ctx = {
			options,
			clock,
			log: createLogger({ sink: (line: string) => logs.push(line), clock, redact }),
			adapters: new Map([
				[
					"discord",
					{
						postNotice: async (channel: string, text: string) => {
							if (postThrows) throw new Error("post exploded");
							if (postFalse) return false;
							notices.push(`${channel}|${text}`);
							return true;
						},
					},
				],
			]),
			store,
		} as unknown as DaemonContext;
		away = new DaemonAway(ctx);
	});

	afterEach(async () => {
		await away.idle();
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	function row(text: string, extra: { peerUserId?: string; injected?: boolean; id?: string } = {}): InboundRow {
		seq += 1;
		return store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: extra.id ?? `m${seq}`,
			textRef: text,
			peerUserId: extra.peerUserId ?? null,
			injected: extra.injected ?? false,
		}).row;
	}

	async function owner(text = "hi"): Promise<void> {
		away.noteOwner(row(text));
		await away.idle();
	}

	test("the first owner message only records the moment", async () => {
		await owner();
		expect(notices).toEqual([]);
		expect(store.getCursor("away:owner-last")).toBe(String(T0));
	});

	test("a gap under awayAfter posts nothing; at the threshold exactly one notice, with the room line", async () => {
		await owner();
		now += 3 * HOUR - 1;
		await owner();
		expect(notices).toEqual([]);
		now += 3 * HOUR;
		await owner();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toStartWith("alert-channel|자리비움 다이제스트");
		expect(notices[0]).toContain("남 1건·오너 0건 — hello there");
		now += 1000;
		await owner();
		expect(notices).toHaveLength(1);
	});

	test("the return message itself is not counted when the owner returns in a watched room", async () => {
		await owner();
		now += 4 * HOUR;
		const triggerId = String(BigInt(snowflakeAt(now)) + 1n);
		transport.history.set(ROOM, [
			{ id: triggerId, channel_id: ROOM, author: { id: OWNER }, content: "back", type: 0 },
			{
				id: String(BigInt(snowflakeAt(T0 + 5 * HOUR)) + 1n),
				channel_id: ROOM,
				author: { id: OTHER },
				content: "hello there",
				type: 0,
			},
		]);
		away.noteOwner(row("back", { id: triggerId }));
		await away.idle();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("남 1건·오너 0건 — hello there");
	});

	test("autonomous, peer, injected and command rows leave the cursor alone", async () => {
		await owner();
		now += 4 * HOUR;
		away.noteOwner(row("peer", { peerUserId: OTHER }));
		away.noteOwner(row("x", { id: "lane:one" }));
		away.noteOwner(row("[자동 후속] done", { injected: true }));
		away.noteOwner(row("typed by cli", { injected: true }));
		away.noteOwner(row("!stop"));
		await away.idle();
		expect(notices).toEqual([]);
		expect(store.getCursor("away:owner-last")).toBe(String(T0));
		await owner();
		expect(notices).toHaveLength(1);
	});

	test("a lane-thread owner message moves the cursor like a DM return", async () => {
		await owner();
		now += 4 * HOUR;
		store.ensureOrigin("jabbu/work/test-lane", join(home, "lane"));
		away.noteOwner(
			store.recordInbound({
				originKey: "jabbu/work/test-lane",
				platformMessageId: String(BigInt(snowflakeAt(now)) + 1n),
				textRef: "working on it",
				peerUserId: null,
				injected: false,
			}).row,
		);
		await away.idle();
		// The lane return itself posts the digest for the 4h gap…
		expect(notices).toHaveLength(1);
		expect(store.getCursor("away:owner-last")).toBe(String(now));
		now += HOUR;
		await owner();
		// …and the DM an hour later is inside the threshold, so no second digest.
		expect(notices).toHaveLength(1);
	});

	test("a digest that throws leaves message handling intact and logs away_digest_failed", async () => {
		await owner();
		now += 4 * HOUR;
		postThrows = true;
		expect(() => away.noteOwner(row("back"))).not.toThrow();
		await away.idle();
		expect(logs.some((line) => line.includes("away_digest_failed") && line.includes("post exploded"))).toBe(true);
		// The failed period is not consumed: the cursor goes back to the previous owner message.
		expect(store.getCursor("away:owner-last")).toBe(String(T0));
	});

	test("a failed digest is retried by the next owner message after the gap", async () => {
		await owner();
		now += 4 * HOUR;
		postThrows = true;
		away.noteOwner(row("back"));
		await away.idle();
		expect(notices).toEqual([]);
		expect(store.getCursor("away:owner-last")).toBe(String(T0));
		postThrows = false;
		now += HOUR;
		await owner();
		expect(notices).toHaveLength(1);
	});

	test("a digest whose post returns false restores the cursor and warns away_digest_post_failed", async () => {
		await owner();
		now += 4 * HOUR;
		postFalse = true;
		away.noteOwner(row("back"));
		await away.idle();
		expect(notices).toEqual([]);
		expect(logs.some((line) => line.includes("away_digest_post_failed"))).toBe(true);
		expect(store.getCursor("away:owner-last")).toBe(String(T0));
	});

	test("a newer owner message keeps the cursor from rewinding past it on a failed digest", async () => {
		await owner();
		now += 4 * HOUR;
		postThrows = true;
		away.noteOwner(row("back"));
		now += 1000;
		away.noteOwner(row("still here"));
		await away.idle();
		expect(logs.some((line) => line.includes("away_digest_failed"))).toBe(true);
		expect(store.getCursor("away:owner-last")).toBe(String(now));
	});

	test("DaemonInbound idle waits out the away queue for shutdown", async () => {
		const inbound = new DaemonInbound(ctx);
		await expect(inbound.idle()).resolves.toBeUndefined();
	});
});
