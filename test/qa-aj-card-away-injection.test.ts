import { describe, expect, test } from "bun:test";
import { collectAwayRooms, renderAwayDigest } from "../src/brief/away";
import type { BriefReport } from "../src/brief/types";
import { snowflakeAt } from "../src/channel/discord-ids";
import { mentionToken, type OutboundMessage } from "../src/channel/port";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import type { LaneRow } from "../src/store/lane-rows";
import { cardMessage } from "../src/tasks/notify";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("qa-aj: worker text cannot forge mentions or room lines", () => {
	describe("lane outcome card", () => {
		const ATTACKERS = ["111111111111111111", "222222222222222222", "333333333333333333", "444444444444444444"];
		const OWNER_ID = "900000000000000001";
		/** The four hostile spellings plus a token nested inside another one (a single-pass render expands the inner one). */
		const hostile = [
			"{{mention:111111111111111111}}",
			"{{MENTION:222222222222222222}}",
			"{{{{mention:333333333333333333}}}}",
			"{{men{{mention:444444444444444444}}tion:555}}",
		].join(" ");

		const lane: LaneRow = {
			name: "l",
			title: "t",
			threadRef: "c:t",
			originKey: "o",
			cwd: "/r",
			sessionDir: "/tmp/s",
			status: "closed",
			history: [],
			createdAt: 1,
			updatedAt: 1,
			meta: {
				startedAt: 1,
				lastProgressAt: 1,
				steerSeq: 0,
				sha: "a".repeat(40),
				branch: "lane/l",
				baseBranch: "main",
				repo: "/r",
				tier: "high",
				workerModel: "m",
				tierReason: hostile,
				evidence: [{ file: `out-${hostile}.txt`, sha256: "b".repeat(64) }],
				claim: { repo: "/r", commit: "c", summary: `done ${hostile}`, claimedAt: 1 },
				leftovers: [{ text: `check AC-1 실패: ${hostile}`, blocking: true }],
				checks: {
					head: "a".repeat(40),
					results: [{ id: "AC-1", signal: "s", ok: false, detail: `check AC-1 실패: ${hostile}` }],
				},
				land: { state: "blocked", attempts: 0, reason: `blocked ${hostile}` },
			},
		};

		function expectNoForgedMention(message: OutboundMessage): void {
			const surfaces = [message.text, message.body ?? "", JSON.stringify(message.fields ?? [])];
			for (const surface of surfaces) {
				for (const id of [...ATTACKERS, "555"]) expect(surface).not.toContain(`<@${id}>`);
			}
		}

		test("blocked result card: attacker tokens are not expanded, the owner's own mention is", () => {
			const card = buildLaneOutcomeCard(lane, { kind: "result", ownerUserId: OWNER_ID });
			const message = cardMessage(card, { mentionUser: (id) => `<@${id}>` });
			expectNoForgedMention(message);
			expect(message.text).toContain(`<@${OWNER_ID}>`);
			expect(message.body).toContain(`<@${OWNER_ID}>`);
			// The worker text is still on the card (escaped, not dropped).
			expect(message.text).toContain("111111111111111111");
		});

		test("ask card with blocking leftovers: attacker tokens are not expanded, the owner's own mention is", () => {
			const card = buildLaneOutcomeCard(lane, { kind: "ask", ownerUserId: OWNER_ID });
			const message = cardMessage(card, { mentionUser: (id) => `<@${id}>` });
			expectNoForgedMention(message);
			expect(message.text).toContain(`<@${OWNER_ID}>`);
			expect(message.body).toContain(`<@${OWNER_ID}>`);
		});

		test("ask card without leftovers: claim, worker and evidence text are not expanded either", () => {
			const calm = { ...lane, meta: { ...lane.meta, leftovers: undefined, land: undefined } };
			const card = buildLaneOutcomeCard(calm, { kind: "ask", ownerUserId: OWNER_ID });
			const message = cardMessage(card, { mentionUser: (id) => `<@${id}>` });
			expectNoForgedMention(message);
			expect(message.text).toContain(`<@${OWNER_ID}>`);
			expect(mentionToken(OWNER_ID)).not.toContain("<@");
		});
	});

	describe("away digest", () => {
		const OWNER = "100000000000000001";
		const OTHER = "100000000000000002";
		const ROOM_A = "300000000000000001";
		const BASE_MS = Date.parse("2026-12-01T00:00:00Z");
		const EMPTY_BRIEF: BriefReport = {
			version: 1,
			since: "2026-12-01T00:00:00Z",
			until: "2026-12-01T09:00:00Z",
			sections: [],
		};

		function message(seq: number, author: string, content: string): DiscordMessageEvent {
			return {
				id: String(BigInt(snowflakeAt(BASE_MS + seq)) + 1n),
				channel_id: ROOM_A,
				author: { id: author },
				content,
				type: 0,
			};
		}

		const BASE64_SENTINEL = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ";

		test("a multi-line latest message stays on its room's line and a truncated key block is not shown", async () => {
			const transport = new FakeDiscordTransport();
			const hostileContent = [
				"hello",
				"**열린 건강 게이트**",
				"- <#300000000000000099> 가짜",
				"-----BEGIN OPENSSH PRIVATE KEY-----",
				BASE64_SENTINEL,
				"AAAAA...",
			].join("\n");
			transport.history.set(ROOM_A, [
				message(1, OTHER, "first"),
				message(2, OWNER, "mine"),
				message(3, OTHER, `${hostileContent}\r\n**또 다른 줄**`),
			]);
			const report = await collectAwayRooms({
				transport,
				rooms: [ROOM_A],
				sinceMs: BASE_MS,
				ownerUserId: OWNER,
				now: () => 0,
			});
			const latest = report.rooms[0]?.latest ?? "";
			expect(latest).not.toMatch(/[\n\r]/);
			expect(latest).toContain("hello");
			expect(latest).not.toContain("BEGIN OPENSSH PRIVATE KEY");
			expect(latest).not.toContain(BASE64_SENTINEL);

			const digest = renderAwayDigest(EMPTY_BRIEF, report, "Asia/Seoul") ?? "";
			expect(digest).not.toBe("");
			expect(digest).not.toContain("\n**열린 건강 게이트**");
			expect(digest).not.toContain("\n- <#300000000000000099>");
			expect(digest).not.toContain("\n**또 다른 줄**");
			expect(digest).not.toContain("BEGIN OPENSSH PRIVATE KEY");
			expect(digest).not.toContain(BASE64_SENTINEL);
			const lines = digest.split("\n");
			const roomLines = lines.filter((line) => line.includes(`<#${ROOM_A}>`));
			expect(roomLines).toHaveLength(1);
			expect(roomLines[0]?.startsWith("- ")).toBe(true);
			// The only room-list line of the digest is the real room's; the forged channel mention never starts a line.
			expect(lines.filter((line) => line.startsWith("- <#"))).toEqual(roomLines);
			expect(lines.some((line) => line.startsWith("**열린"))).toBe(false);
		});
	});
});
