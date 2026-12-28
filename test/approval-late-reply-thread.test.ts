import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ApprovalRetryHarness, ESC } from "./helpers/approval-retry";
import { BOT, CHANNEL, GUILD, OWNER } from "./helpers/bot-home";

// A reply to a card that already closed goes back to the conversation and the thread that asked, wherever the card is.
describe("daemon: a late reply on a timed-out card", () => {
	const REPLY = "900000000000000501";
	let h: ApprovalRetryHarness;

	beforeEach(async () => {
		h = await ApprovalRetryHarness.start({ prefix: "jabbu-late-reply-" });
	});

	afterEach(() => h.stop());

	const reply = (channelId: string, cardTs: string) =>
		h.transport.emitMessage({
			id: REPLY,
			channel_id: channelId,
			guild_id: GUILD,
			author: { id: OWNER },
			content: "그 브랜치만",
			type: 19,
			message_reference: { message_id: cardTs },
			referenced_message: { id: cardTs, author: { id: BOT, bot: true } },
		});
	const answers = () => h.transport.posts((text) => text.includes("ECHO") && text.includes("그 브랜치만"));

	const THREAD = "700000000000000077";
	const originKey = `discord/ch/${CHANNEL}/t/${THREAD}`;

	/** A closed card standing in `channelId` for a question the thread asked. */
	const closedCard = async (channelId: string, rootChannel: string, asker = originKey) => {
		h.transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		h.transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		const card = await h.transport.createMessage({ channelId, content: "🔐 승인 요청" });
		const approvalId = `${rootChannel}:${card.id}`;
		const now = Date.now();
		h.daemon.store.createApproval({
			approvalId,
			channel: rootChannel,
			messageTs: card.id,
			summary: "force push main",
			createdAt: now,
			expiresAt: now + 60_000,
			originKey: asker,
			originThreadRef: `${CHANNEL}:${THREAD}`,
		});
		h.daemon.store.decideApproval(approvalId, "expired", now);
		return card;
	};

	for (const [where, channelId, rootChannel] of [
		["the asking thread", THREAD, CHANNEL],
		["another channel", ESC, ESC],
	] as const) {
		test(`AC-4: the card is in ${where}: the reply is recorded in the asking thread and answered there`, async () => {
			const card = await closedCard(channelId, rootChannel);
			await reply(channelId, card.id);
			await h.transport.waitForPosts((text) => text.includes("ECHO") && text.includes("그 브랜치만"));

			expect(h.daemon.store.getInbound(`${rootChannel}:${REPLY}`)).toMatchObject({
				originKey,
				threadRef: `${CHANNEL}:${THREAD}`,
			});
			expect(answers().map((post) => post.channelId)).toEqual([THREAD]);
		});
	}

	test("AC-4: a lane's card in another channel: the reply reaches the lane in its thread", async () => {
		const lane = "jabbu/work/late-reply";
		h.daemon.store.insertLane({
			name: "late-reply",
			title: "late reply",
			threadRef: `${CHANNEL}:${THREAD}`,
			originKey: lane,
			cwd: h.home.dir,
			sessionDir: join(h.home.dir, "sessions", "late-reply"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		const card = await closedCard(ESC, ESC, lane);
		await reply(ESC, card.id);
		await h.transport.waitForPosts((text) => text.includes("ECHO") && text.includes("그 브랜치만"));

		expect(h.daemon.store.getInbound(`${ESC}:${REPLY}`)).toMatchObject({
			originKey: lane,
			threadRef: `${CHANNEL}:${THREAD}`,
		});
		expect(answers().map((post) => post.channelId)).toEqual([THREAD]);
	});
});
