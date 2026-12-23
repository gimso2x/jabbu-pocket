// A card still pending when the daemon restarts (or past its deadline) is rewritten from its ledger row alone. The row
// says whether it was an approval or a question; the first letters of the owner-visible text do not.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChannelPort, MessageRef, OutboundMessage } from "../src/channel/port";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { registryOf } from "./helpers/channels";
import { within } from "./helpers/within";

const CHANNEL = "700000000000000111";
const THREAD = "700000000000000222";
const CARD = "900000000000000001";
const ORIGIN = { originKey: `discord/ch/${CHANNEL}/t/${THREAD}`, channel: CHANNEL, threadTs: THREAD };
const clock = { t: 0, now: () => clock.t };
let store: Store;
let timers: ManualTimers;
let edits: Array<{ ref: MessageRef; message: OutboundMessage }>;
/** Resolved once the open card has its buttons, which is after its ledger row is written. */
let shown: PromiseWithResolvers<void>;

const port: ChannelPort = {
	platform: "discord",
	post: async (target) => ({ platform: "discord", conversationId: target.conversationId, messageId: CARD }),
	edit: async (ref, message) => {
		edits.push({ ref, message });
		shown.resolve();
	},
	react: async () => {},
	uploadFile: async () => ({ fileId: "F1" }),
	permalink: async () => undefined,
	mentionUser: () => "",
};
const broker = () =>
	new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(port),
		ownerUserId: "1",
		log: createLogger({ sink: () => undefined, clock, redact }),
		store,
		clock,
		timers,
	});

beforeEach(() => {
	clock.t = 1_800_000_000_000;
	timers = new ManualTimers();
	edits = [];
	shown = Promise.withResolvers();
	store = openStore({ path: ":memory:", clock, redact });
});
afterEach(() => store.close());

/** Expires the open card the way a fresh daemon does, and returns the one rewrite it got. */
async function expire(due: boolean) {
	edits = [];
	if (due) clock.t += 365 * 86_400_000;
	expect(await broker().expireStale(due)).toBe(1);
	expect(edits).toHaveLength(1);
	const { ref, message } = edits[0] as (typeof edits)[number];
	return { ref, title: message.title, actions: message.buttons?.map((button) => button.actionId) };
}
const RETRY = [`jabbu:approval:retry:${CHANNEL}:${CARD}`];

for (const due of [false, true]) {
	describe(due ? "마감이 지난 카드" : "재시작 때 열려 있던 카드", () => {
		for (const summary of ["🔒 force push main", "❓ 지워도 되는지 모르는 파일 삭제", "force push main"]) {
			test(`승인 "${summary}"는 승인 카드로 만료되고 다시 요청이 남는다`, async () => {
				const answer = broker().ask(CHANNEL, summary, { origin: ORIGIN, detail: { action: "git push --force" } });
				await within(shown.promise, 2_000, "the approval card");
				const card = await expire(due);
				expect(card.title).toBe("🔐 승인 요청");
				expect(card.actions).toEqual(RETRY);
				expect(card.ref.threadId).toBeUndefined();
				timers.fireAll();
				await answer;
			});
		}

		test("질문 카드는 질문 카드로 만료되고 다시 요청이 없다", async () => {
			await broker().choose(ORIGIN, { text: "❓ 배포 방식", buttons: ["a", "b"], fallback: "취소" });
			const card = await expire(due);
			expect(card.title).toBe("❓ 질문");
			expect(card.actions).toEqual([]);
			expect(card.ref.threadId).toBe(THREAD);
		});

		for (const [summary, title] of [
			["❓ 배포 방식", "❓ 질문"],
			["🔒 배포 방식", "❓ 질문"],
			["force push main", "🔐 승인 요청"],
		] as const) {
			test(`종류가 없는 예전 행 "${summary}"는 전처럼 첫 글자로 가른다`, async () => {
				store.createApproval({
					approvalId: `${CHANNEL}:${CARD}`,
					channel: CHANNEL,
					messageTs: CARD,
					summary,
					createdAt: clock.t,
					expiresAt: clock.t + 1_000,
					detail: { action: "git push --force" },
					originKey: ORIGIN.originKey,
					originThreadRef: `${CHANNEL}:${THREAD}`,
				});
				expect((await expire(due)).title).toBe(title);
			});
		}
	});
}
