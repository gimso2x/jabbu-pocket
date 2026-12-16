import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectAwayRooms } from "../src/brief/away";
import { snowflakeAt } from "../src/channel/discord-ids";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("qa-aj away excludeId and card answers backfill", () => {
	const ME = "100000000000000001";
	const OTHER = "100000000000000002";
	const ROOM = "300000000000000001";
	const BASE_MS = Date.parse("2026-12-01T00:00:00Z");
	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-qa-aj-away-"));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function msg(seq: number, author: string, content: string) {
		return {
			id: String(BigInt(snowflakeAt(BASE_MS + seq)) + 1n),
			channel_id: ROOM,
			author: { id: author },
			content,
			type: 0,
		};
	}

	describe("collectAwayRooms excludeId", () => {
		test("a <channel>:<messageId> platform id and a bare numeric id both drop the return message", async () => {
			const trigger = msg(4, ME, "back");
			for (const excludeId of [`${ROOM}:${trigger.id}`, trigger.id]) {
				const transport = new FakeDiscordTransport();
				transport.history.set(ROOM, [msg(1, OTHER, "first"), msg(2, ME, "mine"), msg(3, OTHER, "hello"), trigger]);
				const report = await collectAwayRooms({
					transport,
					rooms: [ROOM],
					sinceMs: BASE_MS,
					ownerUserId: ME,
					now: () => 0,
					excludeId,
				});
				expect({ excludeId, room: report.rooms[0] }).toMatchObject({
					room: { channelId: ROOM, owner: 1, others: 2 },
				});
			}
		});
	});

	describe("handleCardReply backfill", () => {
		test("an earlier consumed reply is a duplicate; a new follow-up routes without recording a conflict", () => {
			const approvalId = "C1:1.1";
			const originKey = "discord/dm/200000000000000001";
			store.createApproval({
				approvalId,
				channel: "C1",
				messageTs: "1.1",
				summary: "s",
				createdAt: 1_000,
				expiresAt: 61_000,
				originKey,
				originThreadRef: "200000000000000001:700000000000000009",
			});
			// Two replies were taken; the latest (2.2) is the one stored on the approval row.
			store.recordCardAnswer(approvalId, "1.5", "replied", 1_000);
			expect(store.replyApproval(approvalId, "2.2", "go", 1_500)).toBe(true);
			store.recordCardAnswer(approvalId, "2.2", "replied", 1_500);
			const broker = new ApprovalBroker({
				timezone: "Asia/Seoul",
				channels: registryOf(new DiscordChannel(new FakeDiscordTransport(), { ownerUserId: OWNER })),
				ownerUserId: OWNER,
				log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
				store: store as unknown as ApprovalStore,
				clock: { now: () => 2_000 },
				timers: new ManualTimers(),
			});
			expect(broker.handleCardReply({ approvalId, ts: "1.5", text: "first" })).toEqual({ kind: "duplicate" });
			expect(broker.handleCardReply({ approvalId, ts: "2.2", text: "go" })).toEqual({ kind: "duplicate" });
			expect(broker.handleCardReply({ approvalId, ts: "3.3", text: "later" })).toEqual({ kind: "route", originKey });
			expect(store.hasCardAnswer(approvalId, "3.3")).toBe(false);
		});
	});
});
