// Discord outbound: the delivery pump on the real ledger, splitting, replies, rate
// limits, failure kinds, the status finish and allowed_mentions.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import { type CreateMessageArgs, type DiscordMessageEvent, deliveryNonce } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { INTERIM_INFIX, openStore, type Store } from "../src/store/db";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const DM = "123456789012345678";
const QUESTION = "700000000000000001";

/** FakeDiscordTransport whose n-th createMessage (1-based) throws instead of posting. */
class ScriptedTransport extends FakeDiscordTransport {
	readonly createFailures = new Map<number, Error>();
	#attempts = 0;

	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		this.#attempts += 1;
		const error = this.createFailures.get(this.#attempts);
		if (error !== undefined) throw error;
		return super.createMessage(args);
	}
}

let dir: string;
let now: number;
let store: Store;
let transport: ScriptedTransport;
let adapter: DiscordAdapter;
let failed: Array<{ id: number; outcome: string }>;

function source(): DeliverySource {
	return {
		claimDue: () =>
			store.claimDue(undefined, "discord").map((row) => ({
				deliveryId: row.deliveryId,
				originKey: row.originKey,
				threadRef: row.threadRef,
				body: row.body,
				redelivered: row.redelivered,
				sentParts: row.sentParts,
				replyTs: row.replyTs,
			})),
		confirm: (id) => void store.confirmDelivery(id),
		releaseClaimed: (ids) => void store.releaseClaimed(ids),
		hasEarlierPending: (threadRef, beforeId) => store.hasEarlierPending(threadRef, beforeId),
		fail: (id, error, outcome, sentParts, replyTs) => {
			failed.push({ id, outcome });
			if (outcome === "definitive") store.failDelivery(id, error);
			else store.markAmbiguous(id, error, sentParts, replyTs);
		},
		defer: (id, error, retry) => void store.deferDelivery(id, error, retry),
	};
}

const core: CoreSink = { onInbound: () => undefined, onCommand: () => undefined, onAction: () => {} };

/** An answer row in the ledger for `threadRef`. */
function deliver(threadRef: string, body: string, originKey = `discord/dm/${DM}`): number {
	const row = store.recordInterim({ originKey, opRef: `op-${threadRef}`, threadRef, index: 0, body });
	return row.deliveryId;
}

const posts = (): Array<Extract<FakeDiscordCall, { method: "createMessage" }>> =>
	transport.calls.filter(
		(c): c is Extract<FakeDiscordCall, { method: "createMessage" }> => c.method === "createMessage",
	);
const answers = () => posts().filter((p) => !p.content?.startsWith("⏳"));
const row = (id: number) => store.listDeliveries().find((r) => r.deliveryId === id);
const longBody = (n: number): string =>
	Array.from({ length: Math.ceil(n / 50) }, (_, i) => `${String(i).padStart(3, "0")} ${"가".repeat(44)}`)
		.join("\n")
		.slice(0, n);

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-discord-delivery-"));
	now = 1_800_000_000_000;
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => now }, redact });
	transport = new ScriptedTransport({ botUserId: BOT });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	failed = [];
	adapter = new DiscordAdapter({
		channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
		core,
		deliveries: source(),
		ownerUserId: OWNER,
		clock: { now: () => now },
		log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
	});
	await adapter.start();
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

async function ownerDm(id = QUESTION): Promise<void> {
	const event: DiscordMessageEvent = {
		id,
		channel_id: DM,
		author: { id: OWNER },
		content: "질문",
		type: 0,
	};
	await transport.emitMessage(event);
}

/** An adapter on an inline-reply channel, with the root question already asked (r24 channel F3 also uses it). */
async function inlineChannelAdapter(): Promise<DiscordAdapter> {
	const inline = new DiscordAdapter({
		channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
		core,
		deliveries: source(),
		ownerUserId: OWNER,
		clock: { now: () => now },
		log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		mentionFreeChannels: [CH],
		inline: { channels: [CH] },
	});
	await inline.start();
	await transport.emitMessage({
		id: QUESTION,
		channel_id: CH,
		guild_id: GUILD,
		author: { id: OWNER },
		content: "질문",
		type: 0,
	});
	return inline;
}

describe("inline reply channel answers", () => {
	test("a body-root answer is posted in the channel, its first part replying to the message, with no lookup of the message id", async () => {
		const inline = await inlineChannelAdapter();
		const id = deliver(`${CH}:${QUESTION}`, longBody(2500), `discord/ch/${CH}`);
		await inline.pumpDeliveries();
		const sent = answers();
		expect(sent).toHaveLength(2);
		expect(sent[0]?.channelId).toBe(CH);
		expect(sent[0]?.messageReference).toEqual({ messageId: QUESTION });
		expect(sent[1]?.channelId).toBe(CH);
		expect(sent[1]?.messageReference).toBeUndefined();
		expect(row(id)?.state).toBe("confirmed");
		const lookups = transport.calls.filter((c) => c.method === "getChannel" && c.channelId === QUESTION);
		expect(lookups.length).toBeLessThanOrEqual(1);
		expect(transport.calls.some((c) => c.method === "startThread")).toBe(false);
		await inline.stop();
	});

	test("an inline answer with multiple ```copy blocks posts as one reply message without splitting", async () => {
		const inline = await inlineChannelAdapter();
		const body = "```copy\ncmd one\n```\n설명 첫 줄\n```copy\ncmd two\n```\n설명 둘째 줄\n```copy\ncmd three\n```";
		const id = deliver(`${CH}:${QUESTION}`, body, `discord/ch/${CH}`);
		await inline.pumpDeliveries();
		const sent = answers();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.channelId).toBe(CH);
		expect(sent[0]?.messageReference).toEqual({ messageId: QUESTION });
		expect(sent[0]?.content).toContain("```copy\ncmd one\n```");
		expect(sent[0]?.content).toContain("```copy\ncmd three\n```");
		expect(row(id)?.state).toBe("confirmed");
		await inline.stop();
	});

	test("an inline answer with prose and a ```card attaches messageReference only to the first part", async () => {
		const inline = await inlineChannelAdapter();
		const card = '```card\n{"root":"c","elements":{"c":{"type":"Card","props":{"title":"요약"},"children":[]}}}\n```';
		const id = deliver(`${CH}:${QUESTION}`, `결론 한 줄\n${card}`, `discord/ch/${CH}`);
		await inline.pumpDeliveries();
		const sent = answers();
		expect(sent).toHaveLength(2);
		expect(sent[0]?.channelId).toBe(CH);
		expect(sent[0]?.messageReference).toEqual({ messageId: QUESTION });
		expect(sent[1]?.channelId).toBe(CH);
		expect(sent[1]?.messageReference).toBeUndefined();
		expect(sent[1]?.embeds).toHaveLength(1);
		expect(row(id)?.state).toBe("confirmed");
		await inline.stop();
	});
});

describe("splitting and destinations", () => {
	test("a 2500-character answer goes as two messages of at most 2000 in the DM, replying only on part 1", async () => {
		await ownerDm();
		const id = deliver(`${DM}:${QUESTION}`, longBody(2500));
		expect(await adapter.pumpDeliveries()).toBe(1);
		const sent = answers();
		expect(sent).toHaveLength(2);
		for (const post of sent) {
			expect(post.content?.length ?? 0).toBeLessThanOrEqual(2000);
			expect(post.channelId).toBe(DM);
		}
		expect(sent[0]?.messageReference).toEqual({ messageId: QUESTION });
		expect(sent[1]?.messageReference).toBeUndefined();
		expect(row(id)?.state).toBe("confirmed");
	});

	test("a thread answer goes into the thread channel", async () => {
		const thread = "222222222222222222";
		transport.setChannel({ id: thread, type: 11, parentId: CH, guildId: GUILD });
		deliver(`${CH}:${thread}`, longBody(2500), `discord/ch/${CH}/t/${thread}`);
		await adapter.pumpDeliveries();
		expect(answers().map((p) => [p.channelId, p.messageReference])).toEqual([
			[thread, undefined],
			[thread, undefined],
		]);
	});

	test("a top-level answer: part 2 replies to part 1", async () => {
		deliver(`${CH}:-`, longBody(2500), "monitor/x");
		await adapter.pumpDeliveries();
		const [first, second] = answers();
		expect(first?.channelId).toBe(CH);
		expect(first?.messageReference).toBeUndefined();
		expect(second?.channelId).toBe(CH);
		expect(second?.messageReference).toEqual({ messageId: first?.id ?? "" });
	});
});

describe("rate limits and failures", () => {
	test("a 429 on part 2 defers with one part sent and the reply id stored; the retry posts only the rest", async () => {
		const id = deliver(`${CH}:-`, longBody(2500), "monitor/x");
		transport.createFailures.set(2, new DiscordRateLimitedError(5_000));
		expect(await adapter.pumpDeliveries()).toBe(0);
		const first = answers()[0];
		expect(answers()).toHaveLength(1);
		expect(row(id)).toMatchObject({ state: "pending", sentParts: 1, replyTs: first?.id });
		// Still blocked: nothing is posted before the retry time.
		expect(await adapter.pumpDeliveries()).toBe(0);
		expect(answers()).toHaveLength(1);
		now += 5_001;
		expect(await adapter.pumpDeliveries()).toBe(1);
		const sent = answers();
		expect(sent).toHaveLength(2);
		expect(sent[1]?.messageReference).toEqual({ messageId: first?.id ?? "" });
		expect(row(id)?.state).toBe("confirmed");
		expect(failed).toHaveLength(0);
	});

	test("a 429 off the gate's path (a thread lookup) after a stale `post` block retries after its own Retry-After, not in the past", async () => {
		const first = deliver(`${CH}:-`, "짧은 답", "monitor/x");
		transport.createFailures.set(1, new DiscordRateLimitedError(5_000));
		await adapter.pumpDeliveries();
		expect(row(first)?.nextAt).toBe(now + 5_000);
		// The `post` block is over, but the gate still reports its (past) end time.
		now += 60_000;
		const thread = "333333333333333333";
		transport.setChannel({ id: thread, type: 11, parentId: CH, guildId: GUILD });
		transport.failNext.getChannel = [new DiscordRateLimitedError(2_000)];
		const second = deliver(`${CH}:${thread}`, "스레드 답", `discord/ch/${CH}/t/${thread}`);
		await adapter.pumpDeliveries();
		expect(row(second)).toMatchObject({ state: "pending", attempts: 0, nextAt: now + 2_000 });
		expect(failed).toHaveLength(0);
	});

	test("a 429 on a reply destination parks the delivery key, so a second answer to the same root is skipped up front (r24 channel F3)", async () => {
		const inline = await inlineChannelAdapter();
		const first = deliver(`${CH}:${QUESTION}`, "첫 답", `discord/ch/${CH}`);
		// Attempt 1 is the ⏳ status post for the root message; attempt 2 is the delivery itself.
		transport.createFailures.set(2, new DiscordRateLimitedError(60_000));
		expect(await inline.pumpDeliveries()).toBe(0);
		expect(row(first)).toMatchObject({ state: "pending", nextAt: now + 60_000 });
		const callsAfterFirst = transport.calls.length;
		// A second answer to the same root is due at once, while the post route is still blocked. The root
		// is marked "not a thread", so a re-attempt would make no transport call either way (the gate fails
		// fast); what tells the skip apart is the defer's error: the pump's block reason, not a fresh 429.
		const second = store.recordInterim({
			originKey: `discord/ch/${CH}`,
			opRef: "op-second",
			threadRef: `${CH}:${QUESTION}`,
			index: 0,
			body: "둘째 답",
		}).deliveryId;
		expect(await inline.pumpDeliveries()).toBe(0);
		expect(transport.calls.length).toBe(callsAfterFirst);
		expect(row(second)).toMatchObject({ state: "pending", nextAt: now + 60_000, lastError: "discord createMessage" });
		await inline.stop();
	});

	test("a 429 on one channel does not park posts to another channel", async () => {
		const other = "222222222222222222";
		transport.setChannel({ id: other, type: 0, guildId: GUILD });
		const first = deliver(`${CH}:-`, "채널 A 답", "monitor/a");
		const second = deliver(`${other}:-`, "채널 B 답", "monitor/b");
		transport.createFailures.set(1, new DiscordRateLimitedError(5_000));
		expect(await adapter.pumpDeliveries()).toBe(1);
		expect(answers().map((post) => post.channelId)).toEqual([other]);
		expect(row(first)).toMatchObject({ state: "pending", nextAt: now + 5_000 });
		expect(row(second)?.state).toBe("confirmed");
	});

	test("a 429 on a notice to one channel does not park deliveries to another channel", async () => {
		const other = "222222222222222222";
		transport.setChannel({ id: other, type: 0, guildId: GUILD });
		transport.createFailures.set(1, new DiscordRateLimitedError(5_000));
		expect(await adapter.postNotice(CH, "공지")).toBe(false);
		const id = deliver(`${other}:-`, "채널 B 답", "monitor/b");
		expect(await adapter.pumpDeliveries()).toBe(1);
		expect(answers().map((post) => post.channelId)).toEqual([other]);
		expect(row(id)?.state).toBe("confirmed");
	});

	test("a 4xx before anything was posted is a definitive failure (failDelivery)", async () => {
		const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
		transport.createFailures.set(1, new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013));
		await adapter.pumpDeliveries();
		expect(failed).toEqual([{ id, outcome: "definitive" }]);
		expect(row(id)?.state).toBe("pending");
		expect(row(id)?.lastError).toContain("50013");
	});

	test("a 5xx in the pre-send lookup is ambiguous, not definitive (r42 C-F5)", async () => {
		const thread = "333333333333333333";
		transport.setChannel({ id: thread, type: 11, parentId: CH, guildId: GUILD });
		const id = deliver(`${CH}:${thread}`, "짧은 답", `discord/ch/${CH}/t/${thread}`);
		transport.failNext.getChannel = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
		await adapter.pumpDeliveries();
		expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
		expect(row(id)?.state).toBe("failed_ambiguous");
	});

	test("a 4xx in the pre-send lookup stays definitive (r42 C-F5)", async () => {
		const thread = "333333333333333333";
		transport.setChannel({ id: thread, type: 11, parentId: CH, guildId: GUILD });
		const id = deliver(`${CH}:${thread}`, "짧은 답", `discord/ch/${CH}/t/${thread}`);
		transport.failNext.getChannel = [new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013)];
		await adapter.pumpDeliveries();
		expect(failed).toEqual([{ id, outcome: "definitive" }]);
		expect(row(id)?.state).toBe("pending");
	});

	test("a pre-send lookup failure after part 1 holds with the part kept (r42 C-F5 + delivery F4)", async () => {
		const thread = "333333333333333333";
		transport.setChannel({ id: thread, type: 11, parentId: CH, guildId: GUILD });
		const id = deliver(`${CH}:${thread}`, longBody(2500), `discord/ch/${CH}/t/${thread}`);
		transport.createFailures.set(2, new DiscordCallError("ambiguous", "discord_http_500", 500));
		await adapter.pumpDeliveries();
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 1 });
		expect(answers()).toHaveLength(1);
		// A fresh adapter (a restart) has no cached channel, so the retry's lookup fails again.
		const restarted = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core,
			deliveries: source(),
			ownerUserId: OWNER,
			clock: { now: () => now },
			log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		});
		await restarted.start();
		transport.failNext.getChannel = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
		store.resolveAmbiguous(id, "resend");
		await restarted.pumpDeliveries();
		expect(failed).toEqual([
			{ id, outcome: "ambiguous" },
			{ id, outcome: "ambiguous" },
		]);
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 1 });
		expect(answers()).toHaveLength(1);
		await restarted.stop();
	});

	test("a definitive failure holds the thread's later delivery behind it until the earlier one confirms (round 42 D-F3)", async () => {
		const first = deliver(`${CH}:-`, "첫 답", "monitor/a");
		const second = store.recordInterim({
			originKey: "monitor/b",
			opRef: "op-second",
			threadRef: `${CH}:-`,
			index: 0,
			body: "둘째 답",
		}).deliveryId;
		transport.createFailures.set(1, new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013));
		expect(await adapter.pumpDeliveries()).toBe(0);
		expect(failed).toEqual([{ id: first, outcome: "definitive" }]);
		expect(row(first)).toMatchObject({ state: "pending", attempts: 1 });
		// Released, not failed: no attempt spent, still due.
		expect(row(second)).toMatchObject({ state: "pending", attempts: 0 });
		expect(answers()).toHaveLength(0);
		// The backoff passes: the earlier answer goes out and confirms, and only then does the later one follow.
		now += 2_001;
		expect(await adapter.pumpDeliveries()).toBe(2);
		expect(failed).toEqual([{ id: first, outcome: "definitive" }]);
		expect(answers().map((p) => p.content ?? "")).toEqual([
			expect.stringContaining("첫 답"),
			expect.stringContaining("둘째 답"),
		]);
		expect(row(first)?.state).toBe("confirmed");
		expect(row(second)?.state).toBe("confirmed");
	});

	test("a 5xx is ambiguous (markAmbiguous), never resent", async () => {
		const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
		transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_500", 500));
		await adapter.pumpDeliveries();
		expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
		expect(row(id)?.state).toBe("failed_ambiguous");
	});

	test("a 5xx after part 1 keeps the first part's id, so a resend replies under it (qa-z #35)", async () => {
		const id = deliver(`${CH}:-`, longBody(2500), "monitor/x");
		transport.createFailures.set(2, new DiscordCallError("ambiguous", "discord_http_500", 500));
		await adapter.pumpDeliveries();
		const first = answers()[0];
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 1, replyTs: first?.id });
		store.resolveAmbiguous(id, "resend");
		await adapter.pumpDeliveries();
		expect(answers()).toHaveLength(2);
		expect(answers()[1]?.messageReference).toEqual({ messageId: first?.id ?? "" });
		expect(row(id)?.state).toBe("confirmed");
	});

	test("a restart resume after a 5xx posts exactly the missing tail, footer or not (round 14 F1)", async () => {
		// An unbroken paragraph: the cut is a hard cut at the chunk limit, so any limit change moves the boundary.
		// The first send carried the status footer; the restarted adapter has no status entry, so the resume has
		// none — with a per-render limit the resumed part would start at the wrong offset and lose (or repeat) a slice.
		await ownerDm();
		const body = "가".repeat(4000);
		const id = deliver(`${DM}:${QUESTION}`, body);
		transport.createFailures.set(4, new DiscordCallError("ambiguous", "discord_http_500", 500));
		await adapter.pumpDeliveries();
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 2 });
		expect(answers()).toHaveLength(2);

		const restarted = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core,
			deliveries: source(),
			ownerUserId: OWNER,
			clock: { now: () => now },
			log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		});
		await restarted.start();
		store.resolveAmbiguous(id, "resend");
		expect(await restarted.pumpDeliveries()).toBe(1);
		expect(answers()).toHaveLength(3);
		expect(
			answers()
				.map((p) => p.content ?? "")
				.join(""),
		).toBe(body);
		expect(row(id)?.state).toBe("confirmed");
		await restarted.stop();
	});

	test("a resume with sentParts past every re-rendered part is held, never confirmed (round 14 F1)", async () => {
		const id = deliver(`${CH}:-`, longBody(2500), "monitor/x");
		store.claimDue();
		store.markAmbiguous(id, "socket hang up", 5);
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 5 });
		store.resolveAmbiguous(id, "resend");
		await adapter.pumpDeliveries();
		expect(answers()).toHaveLength(0);
		expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 2 });
	});

	test("a resume with sentParts equal to every re-rendered part confirms without reposting (round 42 D-F1)", async () => {
		const id = deliver(`${CH}:-`, longBody(2500), "monitor/x");
		store.claimDue();
		store.markAmbiguous(id, "socket hang up", 2);
		expect(row(id)).toMatchObject({ state: "failed_ambiguous", sentParts: 2 });
		store.resolveAmbiguous(id, "resend");
		expect(await adapter.pumpDeliveries()).toBe(1);
		expect(answers()).toHaveLength(0);
		expect(failed).toEqual([]);
		expect(row(id)).toMatchObject({ state: "confirmed", sentParts: 2 });
	});
});

describe("delivery nonces", () => {
	test("each part carries sha256(deliveryId:part), one per index", async () => {
		const id = deliver(`${CH}:-`, longBody(2500), "monitor/x");
		await adapter.pumpDeliveries();
		const sent = answers();
		expect(sent).toHaveLength(2);
		expect(sent[0]?.nonce).toBe(deliveryNonce(`${id}:0`));
		expect(sent[1]?.nonce).toBe(deliveryNonce(`${id}:1`));
		expect(sent[0]?.nonce).toMatch(/^[0-9a-f]{24}$/);
		expect(sent[0]?.nonce).not.toBe(sent[1]?.nonce);
	});

	test("a retried part carries that part's nonce again", async () => {
		const id = deliver(`${CH}:-`, longBody(2500), "monitor/x");
		transport.createFailures.set(2, new DiscordRateLimitedError(5_000));
		await adapter.pumpDeliveries();
		expect(answers().map((p) => p.nonce)).toEqual([deliveryNonce(`${id}:0`)]);
		now += 5_001;
		expect(await adapter.pumpDeliveries()).toBe(1);
		expect(answers().map((p) => p.nonce)).toEqual([deliveryNonce(`${id}:0`), deliveryNonce(`${id}:1`)]);
	});

	test("the status message carries no nonce", async () => {
		await ownerDm();
		const status = posts().find((p) => p.content?.startsWith("⏳"));
		expect(status).toBeDefined();
		expect(status?.nonce).toBeUndefined();
	});
});

describe("status finish", () => {
	test("after the answer: the ⏳ status is deleted, 👀 removed and ✅ added on the question", async () => {
		await ownerDm();
		const status = posts().find((p) => p.content?.startsWith("⏳"));
		expect(status).toBeDefined();
		deliver(`${DM}:${QUESTION}`, "답입니다");
		await adapter.pumpDeliveries();
		expect(answers()[0]?.content).toMatch(/^답입니다\n_✅ 00:00_$/);
		expect(transport.calls.filter((c) => c.method === "deleteMessage")).toEqual([
			{ method: "deleteMessage", channelId: DM, messageId: status?.id ?? "" },
		]);
		const reactions = transport.calls.filter((c) => c.method === "addReaction" || c.method === "removeReaction");
		expect(reactions).toEqual([
			{ method: "addReaction", channelId: DM, messageId: QUESTION, emoji: "👀" },
			{ method: "removeReaction", channelId: DM, messageId: QUESTION, emoji: "👀" },
			{ method: "addReaction", channelId: DM, messageId: QUESTION, emoji: "✅" },
		]);
	});

	test("a refused delete turns the status into ✅ 완료 · mm:ss", async () => {
		await ownerDm();
		const status = posts().find((p) => p.content?.startsWith("⏳"));
		transport.failNext.deleteMessage = [new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013)];
		deliver(`${DM}:${QUESTION}`, "답");
		await adapter.pumpDeliveries();
		const edits = transport.calls.filter(
			(c): c is Extract<FakeDiscordCall, { method: "editMessage" }> => c.method === "editMessage",
		);
		expect(edits).toHaveLength(1);
		expect(edits[0]).toMatchObject({ channelId: DM, messageId: status?.id });
		expect(edits[0]?.content).toMatch(/^✅ 완료 · \d\d:\d\d$/);
	});

	test("an answer finishes as failed while an earlier interim of the thread is held (round 14 F4)", async () => {
		// The shared source maps no keepStatus, so this adapter maps it like the daemon's itemOf: only then does a
		// held interim leave the ⏳ running for the answer's finish to downgrade instead of stamping ✅.
		const heldSource = (): DeliverySource => ({
			...source(),
			claimDue: () =>
				store.claimDue(undefined, "discord").map((row) => ({
					deliveryId: row.deliveryId,
					originKey: row.originKey,
					threadRef: row.threadRef,
					body: row.body,
					redelivered: row.redelivered,
					keepStatus: row.opRef.includes(INTERIM_INFIX),
					sentParts: row.sentParts,
					replyTs: row.replyTs,
				})),
			hasHeld: (threadRef, beforeId) => store.hasHeldDelivery(threadRef, beforeId),
		});
		await ownerDm();
		const interim = store.recordInterim({
			originKey: `discord/dm/${DM}`,
			opRef: "op-1",
			threadRef: `${DM}:${QUESTION}`,
			index: 0,
			body: "작업 중",
		});
		const answer = store.recordAnswer({
			originKey: `discord/dm/${DM}`,
			opRef: "op-1",
			threadRef: `${DM}:${QUESTION}`,
			parts: ["답입니다"],
		});
		expect(answer).toHaveLength(1);
		const held = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core,
			deliveries: heldSource(),
			ownerUserId: OWNER,
			clock: { now: () => now },
			log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		});
		await held.start();
		// The interim's post is the 2nd createMessage (after the ⏳ status): a 5xx holds it, the answer posts after.
		transport.createFailures.set(2, new DiscordCallError("ambiguous", "discord_http_500", 500));
		await held.pumpDeliveries();
		expect(row(interim.deliveryId)?.state).toBe("failed_ambiguous");
		expect(answers()).toHaveLength(1);
		expect(row(answer[0]?.deliveryId ?? -1)?.state).toBe("confirmed");
		// The turn is not whole: the status ends ⚠️, never ✅.
		const added = transport.calls
			.filter((c) => c.method === "addReaction")
			.map((c) => ("emoji" in c ? c.emoji : undefined));
		expect(added).toContain("⚠️");
		expect(added).not.toContain("✅");
		await held.stop();
	});
});

describe("allowed_mentions", () => {
	test("every post carries parse: []; only a post that mentions the owner adds users: [owner]; @everyone never pings", async () => {
		await ownerDm();
		deliver(`${DM}:${QUESTION}`, `@everyone @here 확인 부탁 <@${OWNER}>`);
		deliver(`${CH}:-`, "@everyone 공지처럼 보이는 글", "monitor/x");
		await adapter.pumpDeliveries();
		const all = posts();
		expect(all.length).toBeGreaterThanOrEqual(3);
		for (const post of all) {
			expect(post.allowedMentions?.parse).toEqual([]);
			const mentionsOwner = post.content?.includes(`<@${OWNER}>`) === true;
			expect(post.allowedMentions?.users).toEqual(mentionsOwner ? [OWNER] : undefined);
		}
		expect(all.filter((p) => p.allowedMentions?.users !== undefined)).toHaveLength(1);
	});

	test("the port's own posts follow the same rule", async () => {
		const port = new DiscordChannel(transport, { ownerUserId: OWNER });
		await port.post({ conversationId: CH }, { text: `*승인* 요청 <@${OWNER}> <!here>` });
		await port.post({ conversationId: CH }, { text: "@everyone" });
		const [first, second] = posts();
		expect(first?.content).toBe(`**승인** 요청 <@${OWNER}> here`);
		expect(first?.allowedMentions).toEqual({ parse: [], users: [OWNER] });
		expect(second?.allowedMentions).toEqual({ parse: [] });
	});

	test("r23 F6: a card whose owner mention lives only in its embed still pings the owner", async () => {
		await ownerDm();
		const card = `\`\`\`card\n{"root":"c","elements":{"c":{"type":"Card","props":{"title":"결정"},"children":["t"]},"t":{"type":"Text","props":{"content":"<@${OWNER}> 결정해 주세요."}}}}\n\`\`\``;
		deliver(`${DM}:${QUESTION}`, card);
		await adapter.pumpDeliveries();
		const embedded = posts().filter((p) => p.embeds !== undefined && p.embeds.length > 0);
		expect(embedded).toHaveLength(1);
		expect(embedded[0]?.content?.includes(`<@${OWNER}>`)).toBe(false);
		expect(embedded[0]?.allowedMentions).toEqual({ parse: [], users: [OWNER] });
	});
});
