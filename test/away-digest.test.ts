import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectAwayRooms, isAway, renderAwayDigest } from "../src/brief/away";
import type { BriefReport } from "../src/brief/types";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { JabbuConfig } from "../src/config";
import { awayOf, parseAwayAfter } from "../src/config-away";
import { ConfigError } from "../src/config-validate";
import { DaemonAway } from "../src/daemon/daemon-away";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonInbound } from "../src/daemon/daemon-sink";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("away-digest", () => {
	const OWNER = "100000000000000001";
	const OTHER = "100000000000000002";
	const ROOM_A = "300000000000000001";
	const ROOM_B = "300000000000000002";
	const BASE_MS = Date.parse("2026-12-01T00:00:00Z");
	const MIN = 60_000;
	const HOUR = 60 * MIN;

	/** A message id minted `offsetMs` after `BASE_MS`; `seq` keeps ids of one millisecond apart. */
	function message(seq: number, author: string, content: string): DiscordMessageEvent {
		return {
			id: String(BigInt(snowflakeAt(BASE_MS + seq)) + 1n),
			channel_id: ROOM_A,
			author: { id: author },
			content,
			type: 0,
		};
	}

	function fill(transport: FakeDiscordTransport, channelId: string, count: number): void {
		transport.history.set(
			channelId,
			Array.from({ length: count }, (_, i) => message(i + 1, i % 2 === 0 ? OTHER : OWNER, `m${i}`)),
		);
	}

	const EMPTY_BRIEF: BriefReport = {
		version: 1,
		since: "2026-12-01T00:00:00Z",
		until: "2026-12-01T09:00:00Z",
		sections: [],
	};

	describe("isAway", () => {
		test("equal to the threshold is away, one millisecond short is not", () => {
			expect(isAway(1000, 1000 + 3 * HOUR, 3 * HOUR)).toBe(true);
			expect(isAway(1000, 1000 + 3 * HOUR - 1, 3 * HOUR)).toBe(false);
		});
	});

	describe("away config", () => {
		test.each(["10m", "3h", "30d", "720h"])("%s is taken", (text) => {
			expect(parseAwayAfter(text)).toBeGreaterThan(0);
		});
		test.each(["9m", "31d", "745h", "3", "3 h", "0h", "", "h3", "1w"])("%s is refused", (text) => {
			expect(parseAwayAfter(text)).toBeUndefined();
		});
		test("awayChannelIds takes up to 20 snowflakes and refuses 21, non-arrays and non-snowflakes", () => {
			const ids = (n: number): string[] =>
				Array.from({ length: n }, (_, i) => `3000000000000000${String(i).padStart(2, "0")}`);
			expect(awayOf("c.json", { awayAfter: "2d", awayChannelIds: ids(20) })).toEqual({
				awayAfter: "2d",
				awayChannelIds: ids(20),
			});
			expect(awayOf("c.json", {})).toEqual({});
			for (const bad of [ids(21), "300000000000000001", ["abc"], [5]])
				expect(() => awayOf("c.json", { awayChannelIds: bad })).toThrow(ConfigError);
			expect(() => awayOf("c.json", { awayAfter: "5m" })).toThrow(ConfigError);
		});
		test("awayChannelIds drops duplicates, keeping the first occurrence order", () => {
			const a = "300000000000000001";
			const b = "300000000000000002";
			expect(awayOf("c.json", { awayChannelIds: [a, b, a, b, a] })).toEqual({ awayChannelIds: [a, b] });
		});
	});

	describe("collectAwayRooms", () => {
		function args(
			transport: FakeDiscordTransport,
			rooms: string[],
			extra: { now?: () => number; maxMs?: number; maxCalls?: number; excludeId?: string } = {},
		) {
			return { transport, rooms, sinceMs: BASE_MS, ownerUserId: OWNER, now: extra.now ?? (() => 0), ...extra };
		}

		test("counts owner and others and keeps the latest other message cut at 160 characters", async () => {
			const transport = new FakeDiscordTransport();
			transport.history.set(ROOM_A, [
				message(1, OTHER, "first"),
				message(2, OWNER, "mine"),
				message(3, OTHER, "x".repeat(300)),
			]);
			const report = await collectAwayRooms(args(transport, [ROOM_A]));
			expect(report.more).toBe(false);
			expect(report.rooms).toHaveLength(1);
			expect(report.rooms[0]).toMatchObject({ channelId: ROOM_A, owner: 1, others: 2 });
			expect(report.rooms[0]?.latest).toBe("x".repeat(160));
			expect(transport.calls[0]).toMatchObject({
				method: "listMessages",
				channelId: ROOM_A,
				after: snowflakeAt(BASE_MS),
			});
		});

		test("a room stops at 500 messages and says so", async () => {
			const transport = new FakeDiscordTransport();
			fill(transport, ROOM_A, 650);
			const report = await collectAwayRooms(args(transport, [ROOM_A]));
			expect(report.rooms[0]?.owner).toBe(250);
			expect(report.rooms[0]?.others).toBe(250);
			expect(report.rooms[0]?.capped).toBe(true);
			expect(transport.count("listMessages")).toBe(5);
		});

		test("the 21st listMessages call is never made and the rest is one 더 있음 line", async () => {
			const transport = new FakeDiscordTransport();
			const rooms = Array.from({ length: 8 }, (_, i) => `30000000000000010${i}`);
			for (const room of rooms) fill(transport, room, 500);
			const report = await collectAwayRooms(args(transport, rooms));
			expect(transport.count("listMessages")).toBe(20);
			expect(report.more).toBe(true);
			expect(report.rooms.length).toBeLessThan(rooms.length);
			const text = renderAwayDigest(EMPTY_BRIEF, report, "Asia/Seoul");
			expect(text?.match(/더 있음/g)).toHaveLength(1);
		});

		test("the time limit follows the injected clock", async () => {
			const transport = new FakeDiscordTransport();
			fill(transport, ROOM_A, 5);
			fill(transport, ROOM_B, 5);
			let now = 0;
			const original = transport.listMessages.bind(transport);
			transport.listMessages = async (a) => {
				now += 20_000; // each read takes 20 s of the injected clock
				return original(a);
			};
			const report = await collectAwayRooms({
				...args(transport, [ROOM_A, ROOM_B, ROOM_A]),
				now: () => now,
				maxMs: 30_000,
			});
			expect(transport.count("listMessages")).toBe(2);
			expect(report.more).toBe(true);
		});

		test("a room that fails mid-pagination keeps the messages already counted", async () => {
			const transport = new FakeDiscordTransport();
			fill(transport, ROOM_A, 250);
			let calls = 0;
			const original = transport.listMessages.bind(transport);
			transport.listMessages = async (a) => {
				calls += 1;
				if (calls === 3) throw new Error("rate limited");
				return original(a);
			};
			const report = await collectAwayRooms(args(transport, [ROOM_A]));
			expect(report.rooms[0]).toMatchObject({ channelId: ROOM_A, owner: 100, others: 100 });
			expect(report.rooms[0]?.unreadable).toContain("rate limited");
			const text = renderAwayDigest(EMPTY_BRIEF, report, "Asia/Seoul") ?? "";
			expect(text).toContain(`<#${ROOM_A}> 남 100건·오너 100건 (일부만 읽음: Error: rate limited)`);
		});

		test("a room cut short by the call budget is marked as partial", async () => {
			const transport = new FakeDiscordTransport();
			fill(transport, ROOM_A, 250);
			const report = await collectAwayRooms(args(transport, [ROOM_A], { maxCalls: 2 }));
			expect(report.more).toBe(true);
			expect(report.rooms[0]).toMatchObject({ channelId: ROOM_A, owner: 100, others: 100 });
			expect(report.rooms[0]?.capped).toBe(true);
			const text = renderAwayDigest(EMPTY_BRIEF, report, "Asia/Seoul") ?? "";
			expect(text).toContain(`<#${ROOM_A}> 남 100건·오너 100건 이상`);
		});

		test("the triggering return message itself is excluded from the count", async () => {
			const transport = new FakeDiscordTransport();
			const trigger = message(4, OWNER, "back");
			transport.history.set(ROOM_A, [
				message(1, OTHER, "first"),
				message(2, OWNER, "mine"),
				message(3, OTHER, "hello"),
				trigger,
			]);
			const report = await collectAwayRooms(args(transport, [ROOM_A], { excludeId: trigger.id }));
			expect(report.rooms[0]).toMatchObject({ channelId: ROOM_A, owner: 1, others: 2 });
		});

		test("an unreadable room is one line and the next room is still read", async () => {
			const transport = new FakeDiscordTransport();
			fill(transport, ROOM_B, 2);
			transport.failNext.listMessages = [new Error("missing access")];
			const report = await collectAwayRooms(args(transport, [ROOM_A, ROOM_B]));
			expect(report.rooms[0]?.unreadable).toContain("missing access");
			expect(report.rooms[1]).toMatchObject({ channelId: ROOM_B, owner: 1, others: 1 });
			const text = renderAwayDigest(EMPTY_BRIEF, report, "Asia/Seoul") ?? "";
			expect(text).toContain(`<#${ROOM_A}> 읽지 못함`);
			expect(text).toContain(`<#${ROOM_B}> 남 1건·오너 1건`);
		});

		test("secrets in a message body never reach the digest", async () => {
			const transport = new FakeDiscordTransport();
			const secret = `sk-${"TESTSECRET01"}${"23456789abcdefghijkl"}`;
			transport.history.set(ROOM_A, [message(1, OTHER, `token ${secret} here`)]);
			const report = await collectAwayRooms(args(transport, [ROOM_A]));
			expect(JSON.stringify(report)).not.toContain(secret);
			expect(renderAwayDigest(EMPTY_BRIEF, report, "Asia/Seoul")).not.toContain(secret);
		});
	});

	describe("renderAwayDigest", () => {
		test("nothing to say yields no text", () => {
			expect(
				renderAwayDigest(EMPTY_BRIEF, { rooms: [{ channelId: ROOM_A, owner: 0, others: 0 }], more: false }, "UTC"),
			).toBeUndefined();
		});
		test("brief sections are kept under the digest title", () => {
			const brief: BriefReport = {
				...EMPTY_BRIEF,
				sections: [{ id: "lanes", title: "레인", items: [{ text: "끝남" }] }],
			};
			const text = renderAwayDigest(brief, { rooms: [], more: false }, "UTC") ?? "";
			expect(text.startsWith("자리비움 다이제스트 (")).toBe(true);
			expect(text).toContain("- 끝남");
		});
	});
});

describe("away-digest-daemon", () => {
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
});
