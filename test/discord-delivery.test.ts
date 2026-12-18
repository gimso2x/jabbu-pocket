import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { CoreSink, DeliverySource, InboundMessage } from "../src/channel/types";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordAdapter } from "../src/discord/adapter";
import { downloadDiscordAttachment } from "../src/discord/attachments";
import { snowflakeTime } from "../src/discord/backfill";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import {
	type CreateMessageArgs,
	type DiscordAttachment,
	type DiscordMessageEvent,
	deliveryNonce,
} from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker } from "../src/safety/approval";
import { buildHostTools, type HostToolDef } from "../src/safety/host-tools";
import { INTERIM_INFIX, openStore, type Store } from "../src/store/db";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// Discord outbound: the delivery pump on the real ledger, splitting, replies, rate
// limits, failure kinds, the status finish and allowed_mentions.
describe("discord-delivery", () => {
	const OWNER = "100000000000000001";
	const BOT = "500000000000000000";
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const DM = "123456789012345678";
	const QUESTION = "700000000000000001";

	/** FakeDiscordTransport whose n-th createMessage (1-based) throws instead of posting. */
	class ScriptedTransport extends FakeDiscordTransport {
		readonly createFailures = new Map<number, Error>();
		/** n-th createMessage posts for real, lands in canned history, then throws (a 5xx after Discord stored it). */
		readonly committedFailures = new Map<number, Error>();
		/** Record every successful createMessage into canned history with this bot's author id (default off). */
		recordCreateHistory = false;
		#attempts = 0;

		get createAttempts(): number {
			return this.#attempts;
		}

		/** What Discord stores of a post: a reply is type 19 with its reference, a plain post type 0, embeds as sent. */
		#remember(args: CreateMessageArgs, id: string): void {
			const channelId = args.channelId;
			const message: DiscordMessageEvent = {
				id,
				channel_id: channelId,
				author: { id: BOT, bot: true },
				content: args.content ?? "",
				type: args.messageReference === undefined ? 0 : 19,
				...(args.messageReference === undefined
					? {}
					: { message_reference: { message_id: args.messageReference.messageId, channel_id: channelId } }),
				...(args.embeds === undefined ? {} : { embeds: args.embeds as DiscordMessageEvent["embeds"] }),
			};
			this.history.set(channelId, [...(this.history.get(channelId) ?? []), message]);
		}

		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			this.#attempts += 1;
			const committed = this.committedFailures.get(this.#attempts);
			if (committed !== undefined) {
				const posted = await super.createMessage(args);
				this.#remember(args, posted.id);
				throw committed;
			}
			const error = this.createFailures.get(this.#attempts);
			if (error !== undefined) throw error;
			const posted = await super.createMessage(args);
			if (this.recordCreateHistory) this.#remember(args, posted.id);
			return posted;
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
					autoResent: row.autoResent,
				})),
			confirm: (id) => void store.confirmDelivery(id),
			releaseClaimed: (ids) => void store.releaseClaimed(ids),
			hasEarlierPending: (threadRef, beforeId) => store.hasEarlierPending(threadRef, beforeId),
			fail: (id, error, outcome, sentParts, replyTs) => {
				failed.push({ id, outcome });
				if (outcome === "definitive") store.failDelivery(id, error);
				else store.markAmbiguous(id, error, sentParts, replyTs);
			},
			recordAutoResend: (id, sentParts, replyTs) => void store.markAutoResend(id, sentParts, replyTs),
			recordProgress: (id, sentParts, replyTs) => void store.markDeliveryProgress(id, sentParts, replyTs),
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
		transport.idClock = () => now;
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
		const event: DiscordMessageEvent = { id, channel_id: DM, author: { id: OWNER }, content: "질문", type: 0 };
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

	describe("ambiguous history confirmation", () => {
		/** A snowflake `agoMs` before the test clock (negative: after it), `seq` telling same-millisecond ids apart. */
		const sentAt = (agoMs: number, seq = 0): string => String(BigInt(snowflakeAt(now - agoMs)) + BigInt(seq));
		const AMBIGUOUS = () => new DiscordCallError("ambiguous", "discord_http_503", 503, 0);
		/** The bot's own plain post of `content` in `CH`, as Discord stores it. */
		const botPost = (id: string, content: string, extra: Partial<DiscordMessageEvent> = {}): DiscordMessageEvent => ({
			id,
			channel_id: CH,
			author: { id: BOT, bot: true },
			content,
			type: 0,
			...extra,
		});

		test("AC-1: a 5xx whose message is in channel history confirms without resending (DM)", async () => {
			await ownerDm();
			const id = deliver(`${DM}:${QUESTION}`, "답입니다");
			transport.committedFailures.set(2, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(failed).toEqual([]);
			expect(row(id)?.state).toBe("confirmed");
			expect(transport.createAttempts).toBe(2);
			expect(answers()).toHaveLength(1);
			expect(transport.calls.some((c) => c.method === "addReaction" && c.emoji === "✅")).toBe(true);
			expect(transport.calls.some((c) => c.method === "deleteMessage")).toBe(true);
		});

		test("AC-2: an absent failed post writes auto_resend before resending exactly once", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, [
				{ id: "900000000000000001", channel_id: CH, author: { id: OWNER }, content: "질문", type: 0 },
			]);
			transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(failed).toEqual([]);
			expect(row(id)?.state).toBe("confirmed");
			expect(row(id)?.autoResent).toBe(true);
			expect(transport.createAttempts).toBe(2);
			const posted = answers().filter((m) => m.channelId === CH && m.content === "짧은 답");
			expect(posted).toHaveLength(1);
		});

		test("AC-2: absence is retried once; a second failure stays failed_ambiguous without a third post", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, [
				{ id: "900000000000000001", channel_id: CH, author: { id: OWNER }, content: "질문", type: 0 },
			]);
			transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			transport.createFailures.set(2, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)?.state).toBe("failed_ambiguous");
			expect(row(id)?.autoResent).toBe(true);
			expect(transport.createAttempts).toBe(2);
			expect(answers().filter((m) => m.channelId === CH)).toHaveLength(0);
		});

		test("AC-3: duplicate matching bot messages stay failed_ambiguous", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, [
				{ id: sentAt(-2_000, 1), channel_id: CH, author: { id: BOT, bot: true }, content: "짧은 답", type: 0 },
				{ id: sentAt(-1_000, 2), channel_id: CH, author: { id: BOT, bot: true }, content: "짧은 답", type: 0 },
			]);
			transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)?.state).toBe("failed_ambiguous");
			expect(row(id)?.autoResent).toBe(false);
			expect(transport.createAttempts).toBe(1);
			expect(answers().filter((m) => m.channelId === CH)).toHaveLength(0);
		});

		test("AC-3: history 403 stays failed_ambiguous without resending", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			transport.failNext.listMessages = [new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013)];
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)?.state).toBe("failed_ambiguous");
			expect(row(id)?.autoResent).toBe(false);
			expect(transport.createAttempts).toBe(1);
			expect(transport.calls.some((c) => c.method === "listMessages")).toBe(true);
		});

		test("AC-3: empty history page stays failed_ambiguous", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, []);
			transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)?.state).toBe("failed_ambiguous");
			expect(row(id)?.autoResent).toBe(false);
			expect(transport.createAttempts).toBe(1);
		});

		test("AC-3: matching content from another bot account stays failed_ambiguous", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, [
				{
					id: sentAt(-1_000),
					channel_id: CH,
					author: { id: "599999999999999999", bot: true },
					content: "짧은 답",
					type: 0,
				},
			]);
			transport.createFailures.set(1, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)?.state).toBe("failed_ambiguous");
			expect(row(id)?.autoResent).toBe(false);
			expect(transport.createAttempts).toBe(1);
		});

		test("AC-4: a 3-part answer with part 1 posted resumes from part 2 and never resends part 1", async () => {
			transport.recordCreateHistory = true;
			const body = longBody(4500);
			const id = deliver(`${CH}:-`, body, "monitor/x");
			transport.createFailures.set(2, new DiscordCallError("ambiguous", "discord_http_503", 503, 0));
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(failed).toEqual([]);
			expect(row(id)?.state).toBe("confirmed");
			expect(row(id)?.autoResent).toBe(true);
			const sent = answers().filter((m) => m.channelId === CH);
			expect(sent).toHaveLength(3);
			expect(sent.map((m) => m.content?.replace(/\n/g, "")).join("")).toBe(body.replace(/\n/g, ""));
			const firstId = sent[0]?.id;
			expect(firstId).toBeDefined();
			expect(sent[1]?.messageReference).toEqual({ messageId: firstId ?? "" });
			expect(sent[2]?.messageReference).toEqual({ messageId: firstId ?? "" });
			expect(transport.createAttempts).toBe(4);
		});

		test("a later part posted as a reply (type 19, replying to part 1) is confirmed, never posted twice", async () => {
			transport.recordCreateHistory = true;
			const body = longBody(4500);
			const id = deliver(`${CH}:-`, body, "monitor/x");
			transport.committedFailures.set(2, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(failed).toEqual([]);
			expect(row(id)?.state).toBe("confirmed");
			expect(row(id)?.autoResent).toBe(false);
			const stored = transport.history.get(CH) ?? [];
			expect(stored.map((m) => m.type)).toEqual([0, 19, 19]);
			expect(answers().filter((m) => m.channelId === CH)).toHaveLength(3);
			expect(transport.createAttempts).toBe(3);
		});

		test("a same-content post from before the attempt does not confirm it: the part is absent and goes out once", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, [botPost(sentAt(30 * 60_000), "짧은 답")]);
			transport.createFailures.set(1, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(row(id)).toMatchObject({ state: "confirmed", autoResent: true });
			expect(answers().filter((m) => m.channelId === CH && m.content === "짧은 답")).toHaveLength(1);
			expect(transport.createAttempts).toBe(2);
		});

		test("a post just before the attempt, inside the clock-skew allowance, still confirms", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(CH, [botPost(sentAt(60_000), "짧은 답")]);
			transport.createFailures.set(1, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(row(id)).toMatchObject({ state: "confirmed", autoResent: false });
			expect(transport.createAttempts).toBe(1);
		});

		const CARD = '```card\n{"root":"c","elements":{"c":{"type":"Card","props":{"title":"요약"},"children":[]}}}\n```';

		test("an embed-only part: a same-text message with other embeds does not confirm it", async () => {
			const id = deliver(`${CH}:-`, CARD, "monitor/x");
			transport.history.set(CH, [
				botPost(sentAt(-1_000), "", { embeds: [{ title: "다른 카드" }] }),
				botPost(sentAt(-2_000), ""),
			]);
			transport.createFailures.set(1, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(row(id)).toMatchObject({ state: "confirmed", autoResent: true });
			expect(answers().filter((m) => m.channelId === CH && m.embeds !== undefined)).toHaveLength(1);
			expect(transport.createAttempts).toBe(2);
		});

		test("an embed-only part whose stored message carries the same embed is confirmed, not posted again", async () => {
			transport.recordCreateHistory = true;
			const id = deliver(`${CH}:-`, CARD, "monitor/x");
			transport.committedFailures.set(1, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(row(id)).toMatchObject({ state: "confirmed", autoResent: false });
			expect(transport.createAttempts).toBe(1);
		});

		test("a reply to another message with the same text does not confirm this reply", async () => {
			const inline = await inlineChannelAdapter();
			const id = deliver(`${CH}:${QUESTION}`, "짧은 답", `discord/ch/${CH}`);
			transport.history.set(CH, [
				botPost(sentAt(-1_000), "짧은 답", {
					type: 19,
					message_reference: { message_id: "799999999999999999", channel_id: CH },
				}),
			]);
			const before = transport.createAttempts;
			transport.createFailures.set(before + 1, AMBIGUOUS());
			expect(await inline.pumpDeliveries()).toBe(1);
			expect(row(id)).toMatchObject({ state: "confirmed", autoResent: true });
			expect(transport.createAttempts).toBe(before + 2);
			await inline.stop();
		});

		test("a post older than the newest 100 messages is found on the next page (history is newest-first)", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			const others = Array.from({ length: 150 }, (_, i) => ({
				id: sentAt(30_000 - i, i + 1),
				channel_id: CH,
				author: { id: OWNER },
				content: `잡담 ${i}`,
				type: 0,
			}));
			transport.history.set(CH, [botPost(sentAt(40_000), "짧은 답"), ...others]);
			transport.createFailures.set(1, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(row(id)).toMatchObject({ state: "confirmed", autoResent: false });
			expect(transport.createAttempts).toBe(1);
			const lists = transport.calls.filter((c) => c.method === "listMessages");
			expect(lists).toHaveLength(2);
			expect(lists[0]).not.toHaveProperty("before");
			expect(lists[1]).toHaveProperty("before");
		});

		test("a range of more than 20 pages inside the window stays failed_ambiguous without a resend", async () => {
			const id = deliver(`${CH}:-`, "짧은 답", "monitor/x");
			transport.history.set(
				CH,
				Array.from({ length: 2_100 }, (_, i) => ({
					id: sentAt(-1_000, i + 1),
					channel_id: CH,
					author: { id: OWNER },
					content: `잡담 ${i}`,
					type: 0,
				})),
			);
			transport.createFailures.set(1, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)).toMatchObject({ state: "failed_ambiguous", autoResent: false });
			expect(transport.calls.filter((c) => c.method === "listMessages")).toHaveLength(20);
			expect(transport.createAttempts).toBe(1);
		});

		test("a part whose text equals an earlier part's is held rather than counted against history", async () => {
			transport.recordCreateHistory = true;
			const line = "가".repeat(1000);
			const id = deliver(`${CH}:-`, [line, line, line].join("\n"), "monitor/x");
			transport.createFailures.set(2, AMBIGUOUS());
			expect(await adapter.pumpDeliveries()).toBe(0);
			expect(failed).toEqual([{ id, outcome: "ambiguous" }]);
			expect(row(id)).toMatchObject({ state: "failed_ambiguous", autoResent: false, sentParts: 1 });
			expect(transport.createAttempts).toBe(2);
		});

		test("a partly confirmed answer has its progress on the row before the rest goes out", async () => {
			transport.recordCreateHistory = true;
			const id = deliver(`${CH}:-`, longBody(4500), "monitor/x");
			let during: number | undefined;
			transport.committedFailures.set(2, AMBIGUOUS());
			const created = transport.createMessage.bind(transport);
			transport.createMessage = async (args) => {
				if (transport.createAttempts === 2) during = row(id)?.sentParts;
				return created(args);
			};
			expect(await adapter.pumpDeliveries()).toBe(1);
			expect(during).toBe(2);
			expect(row(id)?.state).toBe("confirmed");
		});
	});
});

// Discord files: `discord_send_file` uploads into the conversation (a thread, or a
// reply in a DM) after refusal checks, and an owner's addressed message has its attachments
// downloaded from the CDN without the bot token, within the count/size/magic limits.
describe("discord-files", () => {
	const OWNER = "100000000000000001";
	const STRANGER = "100000000000000002";
	const BOT = "500000000000000000";
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const THREAD = "222222222222222222";
	const DM = "123456789012345678";
	const QUESTION = "700000000000000001";
	const MIB = 1024 * 1024;
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
	const CDN = "https://cdn.discordapp.com/attachments";

	let dir: string;
	let homeDir: string;
	let workspaceDir: string;
	let store: Store;
	let transport: FakeDiscordTransport;
	let logs: string[];

	const log = () => createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact });
	const uploads = () =>
		transport.calls.filter((c): c is Extract<FakeDiscordCall, { method: "uploadFile" }> => c.method === "uploadFile");
	const downloads = () =>
		transport.calls.filter(
			(c): c is Extract<FakeDiscordCall, { method: "downloadAttachment" }> => c.method === "downloadAttachment",
		);

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-discord-files-"));
		homeDir = join(dir, "home");
		workspaceDir = join(homeDir, "workspace");
		mkdirSync(join(homeDir, "secrets"), { recursive: true });
		mkdirSync(workspaceDir, { recursive: true });
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 0 }, redact });
		transport = new FakeDiscordTransport({ botUserId: BOT });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
		transport.setChannel({ id: DM, type: 1 });
		logs = [];
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("discord_send_file", () => {
		function sendFile(originKey: string, threadTs: string | undefined): HostToolDef {
			const channels = registryOf(new DiscordChannel(transport, { ownerUserId: OWNER }));
			const tools = buildHostTools({
				originKey,
				channels,
				broker: new ApprovalBroker({ timezone: "Asia/Seoul", channels, ownerUserId: OWNER, log: log(), store }),
				log: log(),
				homeDir,
				workspaceDir,
				userHome: join(dir, "user"),
				threadTs: () => threadTs,
			});
			const tool = tools.find((t) => t.name.endsWith("_send_file"));
			if (tool === undefined) throw new Error("no upload tool");
			return tool;
		}
		const ctx = { signal: new AbortController().signal };

		test("a server thread conversation: the file goes into the thread channel with the comment as content", async () => {
			writeFileSync(join(workspaceDir, "report.txt"), "보고서");
			const tool = sendFile(`discord/ch/${CH}/t/${THREAD}`, THREAD);
			expect(tool.name).toBe("discord_send_file");
			const result = await tool.execute({ path: "report.txt", comment: "*요약* 첨부" }, ctx);
			const [upload] = uploads();
			expect(uploads()).toHaveLength(1);
			expect(upload?.channelId).toBe(THREAD);
			expect(upload?.messageReference).toBeUndefined();
			expect(upload?.content).toBe("**요약** 첨부");
			expect(result).toBe(`uploaded report.txt to the conversation thread (file id ${upload?.id})`);
		});

		test("a DM: the file goes as a reply to the owner's message", async () => {
			writeFileSync(join(workspaceDir, "a.txt"), "a");
			await sendFile(`discord/dm/${DM}`, QUESTION).execute({ path: "a.txt", comment: "여기" }, ctx);
			const [upload] = uploads();
			expect(upload?.channelId).toBe(DM);
			expect(upload?.messageReference).toEqual({ messageId: QUESTION });
			expect(upload?.content).toBe("여기");
		});

		test("secret paths, token-bearing files and files over 25 MiB are refused before any upload", async () => {
			const tool = sendFile(`discord/dm/${DM}`, QUESTION);
			writeFileSync(join(homeDir, "secrets", "discord-bot-token"), "x");
			await expect(tool.execute({ path: join(homeDir, "secrets", "discord-bot-token") }, ctx)).rejects.toThrow(
				"protected directory",
			);
			// Assembled at run time so no token-shaped literal sits in the source (gitleaks).
			writeFileSync(
				join(workspaceDir, "leak.txt"),
				`token ${["xo", "xb-", "1234567890", "-abcdefghijKLMNOP"].join("")}`,
			);
			await expect(tool.execute({ path: "leak.txt" }, ctx)).rejects.toThrow("token-like secret");
			writeFileSync(join(workspaceDir, "big.bin"), "");
			truncateSync(join(workspaceDir, "big.bin"), 25 * MIB + 1);
			await expect(tool.execute({ path: "big.bin" }, ctx)).rejects.toThrow("25 MiB");
			expect(uploads()).toHaveLength(0);
		});
	});

	describe("inbound attachments", () => {
		let inbound: InboundMessage[];
		let seq: bigint;

		const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };
		const core = (): CoreSink => ({
			onInbound: (message) => {
				inbound.push(message);
				return undefined;
			},
			onCommand: () => undefined,
			onAction: () => {},
			knowsThread: () => false,
			// Like the daemon's store: an edit finds the original it fixes.
			hasInbound: (id) => inbound.some((m) => m.platformMessageId === id),
		});

		async function adapter(): Promise<DiscordAdapter> {
			const made = new DiscordAdapter({
				channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
				core: core(),
				deliveries: noDeliveries,
				ownerUserId: OWNER,
				clock: { now: () => 1_800_000_000_000 },
				log: log(),
				mediaRoot: join(homeDir, "media"),
			});
			await made.start();
			return made;
		}

		function file(name: string, contentType: string, bytes: Uint8Array, size = bytes.length): DiscordAttachment {
			seq += 1n;
			const id = String(400_000_000_000_000_000n + seq);
			const url = `${CDN}/${CH}/${id}/${name}`;
			transport.downloads.set(url, bytes);
			return { id, filename: name, size, url, content_type: contentType };
		}

		function dmWith(
			attachments: DiscordAttachment[],
			overrides: Partial<DiscordMessageEvent> = {},
		): DiscordMessageEvent {
			seq += 1n;
			return {
				id: String(700_000_000_000_000_000n + seq),
				channel_id: DM,
				author: { id: OWNER },
				content: "이거 봐줘",
				type: 0,
				attachments,
				...overrides,
			};
		}

		beforeEach(() => {
			inbound = [];
			seq = 0n;
		});

		test("an owner DM's image and document are saved and noted at the end of the text, fetched without Authorization", async () => {
			await adapter();
			const image = file("shot.png", "image/png", PNG);
			const doc = file("notes.txt", "text/plain", new TextEncoder().encode("메모"));
			await transport.emitMessage(dmWith([image, doc]));
			expect(inbound).toHaveLength(1);
			const lines = inbound[0]?.text.split("\n") ?? [];
			expect(lines[0]).toBe("이거 봐줘");
			const notes = lines.slice(1);
			expect(notes).toHaveLength(2);
			expect(notes[0]).toMatch(/^\[첨부: .+\.png \(image\/png\)\]$/);
			expect(notes[1]).toMatch(/^\[첨부: .+\.txt \(text\/plain\)\]$/);
			const imagePath = /^\[첨부: (.+) \(/.exec(notes[0] ?? "")?.[1] ?? "";
			expect(readFileSync(imagePath)).toEqual(Buffer.from(PNG));
			// The two downloads run in parallel, so they are compared by URL, not by call order.
			const caps = new Map(downloads().map((d) => [d.url, [d.maxBytes, d.requireImageMagic === true]]));
			expect(caps).toEqual(
				new Map([
					[image.url, [25 * MIB, true]],
					[doc.url, [20 * MIB, false]],
				]),
			);
			expect(transport.downloadRequests).toHaveLength(2);
			for (const request of transport.downloadRequests) {
				expect(Object.keys(request.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
			}
		});

		test("a stranger's message and an unaddressed server root download nothing", async () => {
			await adapter();
			await transport.emitMessage(dmWith([file("a.png", "image/png", PNG)], { author: { id: STRANGER } }));
			await transport.emitMessage(
				dmWith([file("b.png", "image/png", PNG)], { channel_id: CH, guild_id: GUILD, content: "멘션 없음" }),
			);
			expect(inbound).toHaveLength(0);
			expect(downloads()).toHaveLength(0);
			expect(transport.downloadRequests).toHaveLength(0);
		});

		test("at most six files per message; the rest are noted as skipped", async () => {
			await adapter();
			const files = Array.from({ length: 8 }, (_, i) =>
				file(`f${i}.txt`, "text/plain", new TextEncoder().encode(`${i}`)),
			);
			await transport.emitMessage(dmWith(files));
			expect(downloads()).toHaveLength(6);
			expect(inbound[0]?.text).toContain("[첨부 생략: 2개");
		});

		test("an image over 25 MiB and a document over 20 MiB are refused without downloading", async () => {
			await adapter();
			const image = file("huge.png", "image/png", PNG, 25 * MIB + 1);
			const doc = file("huge.pdf", "application/pdf", new Uint8Array([1]), 20 * MIB + 1);
			const fine = file("ok.png", "image/png", PNG, 25 * MIB);
			await transport.emitMessage(dmWith([image, doc, fine]));
			expect(downloads().map((d) => d.url)).toEqual([fine.url]);
			const text = inbound[0]?.text ?? "";
			expect(text).toContain("[첨부 실패: huge.png");
			expect(text).toContain("[첨부 실패: huge.pdf");
		});

		test("an image whose bytes are not an image is dropped (magic check)", async () => {
			await adapter();
			const fake = file("fake.png", "image/png", new TextEncoder().encode("<html>login</html>"));
			await transport.emitMessage(dmWith([fake]));
			const text = inbound[0]?.text ?? "";
			expect(text).toContain("[첨부 실패: fake.png");
			expect(text).toContain("not_an_image");
			expect(existsSync(join(homeDir, "media", "inbound"))).toBe(true);
			const saved = /\[첨부: (.+) \(/.exec(text);
			expect(saved).toBeNull();
		});

		test("a server root !status with an image runs as the command on the plain !status origin, downloading nothing (qa-l #28)", async () => {
			await adapter();
			const root = (attachments: DiscordAttachment[]) =>
				dmWith(attachments, { channel_id: CH, guild_id: GUILD, content: `<@${BOT}> !status` });
			const plain = root([]);
			const withImage = root([file("shot.png", "image/png", PNG)]);
			await transport.emitMessage(plain);
			await transport.emitMessage(withImage);
			expect(inbound.map((m) => [m.originKey, m.threadRef, m.text])).toEqual([
				[`discord/ch/${CH}`, `${CH}:${plain.id}`, "!status"],
				[`discord/ch/${CH}`, `${CH}:${withImage.id}`, "!status"],
			]);
			expect(downloads()).toHaveLength(0);
			expect(transport.calls.filter((c) => c.method === "startThread")).toHaveLength(0);
		});

		test("a server root command that takes an argument keeps the notes in its argument; a plain root with a file opens a thread", async () => {
			await adapter();
			const followup = dmWith([file("a.png", "image/png", PNG)], {
				channel_id: CH,
				guild_id: GUILD,
				content: `<@${BOT}> !followup 이것도`,
			});
			await transport.emitMessage(followup);
			const plain = dmWith([file("b.png", "image/png", PNG)], {
				channel_id: CH,
				guild_id: GUILD,
				content: `<@${BOT}> 이거 봐줘`,
			});
			await transport.emitMessage(plain);
			expect(inbound.map((m) => m.originKey)).toEqual([`discord/ch/${CH}`, `discord/ch/${CH}/t/${plain.id}`]);
			expect(inbound[0]?.text).toMatch(/^!followup 이것도\n\[첨부: .+\.png \(image\/png\)\]$/);
			expect(inbound[1]?.text).toMatch(/^이거 봐줘\n\[첨부: .+\.png \(image\/png\)\]$/);
			expect(downloads()).toHaveLength(2);
			expect(transport.calls.filter((c) => c.method === "startThread")).toHaveLength(1);
		});

		test("an edit that adds a file fetches it and notes it on the edit row (r24 channel F4)", async () => {
			await adapter();
			const original = dmWith([]);
			await transport.emitMessage(original);
			expect(inbound).toHaveLength(1);
			const editedAt = new Date(snowflakeTime(original.id) + 60_000).toISOString();
			const added = file("notes.txt", "text/plain", new TextEncoder().encode("메모"));
			await transport.emitMessageUpdate({
				...original,
				content: "이거 봐줘 수정",
				edited_timestamp: editedAt,
				attachments: [added],
			});
			expect(inbound).toHaveLength(2);
			const lines = inbound[1]?.text.split("\n") ?? [];
			expect(lines[0]).toBe("[오너가 앞 글을 고쳤다 — 이미 답했다면 바뀐 부분만 반영한다]");
			expect(lines[1]).toBe("이거 봐줘 수정");
			expect(lines[2]).toMatch(/^\[첨부: .+\.txt \(text\/plain\)\]$/);
			const savedPath = /^\[첨부: (.+) \(/.exec(lines[2] ?? "")?.[1] ?? "";
			expect(savedPath.startsWith(join(homeDir, "media", "inbound", original.id))).toBe(true);
			expect(readFileSync(savedPath)).toEqual(Buffer.from(new TextEncoder().encode("메모")));
		});

		test("an attachment-only message still reaches the core with just the notes", async () => {
			await adapter();
			await transport.emitMessage(dmWith([file("only.png", "image/png", PNG)], { content: "" }));
			expect(inbound).toHaveLength(1);
			expect(inbound[0]?.text).toMatch(/^\[첨부: .+\.png \(image\/png\)\]$/);
		});
	});

	describe("downloadDiscordAttachment", () => {
		test("sends no Authorization header and refuses hosts outside the Discord CDN", async () => {
			const seen: Array<{ url: string; headers: Headers }> = [];
			const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
				seen.push({ url: String(input), headers: new Headers(init?.headers) });
				return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
			}) as typeof fetch;
			const dest = join(dir, "x.png");
			const ok = await downloadDiscordAttachment({
				url: `${CDN}/1/2/x.png`,
				destPath: dest,
				maxBytes: MIB,
				requireImageMagic: true,
				fetchImpl,
			});
			expect(ok.ok).toBe(true);
			expect(seen).toHaveLength(1);
			expect(seen[0]?.headers.has("authorization")).toBe(false);
			const media = await downloadDiscordAttachment({
				url: "https://media.discordapp.net/attachments/1/2/y.png",
				destPath: join(dir, "y.png"),
				maxBytes: MIB,
				fetchImpl,
			});
			expect(media.ok).toBe(true);
			const refused = await downloadDiscordAttachment({
				url: "https://evil.example.com/x.png",
				destPath: join(dir, "z.png"),
				maxBytes: MIB,
				fetchImpl,
			});
			expect(refused).toEqual({ ok: false, error: "host_not_allowed" });
			expect(seen).toHaveLength(2);
		});
	});
});

// Monitors registered from a Discord owner DM: the default delivery is
// that DM, a Discord channel id is a valid `channel`/`copyChannel`, and a fire is posted by the Discord port as a new
// top-level message.
describe("discord-monitors", () => {
	const DISCORD_DM = "123456789012345678"; // gitleaks:allow (fake snowflake)
	const DISCORD_CH = "111111111111111111"; // gitleaks:allow (fake snowflake)
	const DM_ORIGIN = `discord/dm/${DISCORD_DM}`;

	let home: TestHome;
	let daemon: Daemon;
	let discord: WaitingDiscordTransport;

	beforeEach(async () => {
		home = makeHome("jabbu-discord-monitors-");
		discord = new WaitingDiscordTransport();
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }))],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	function addTool(originKey = DM_ORIGIN) {
		const tool = daemon.hostToolsFor(originKey).find((candidate) => candidate.name === "jabbu_monitor_add");
		if (!tool) throw new Error(`jabbu_monitor_add missing for ${originKey}`);
		return (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });
	}

	/** An `at` slot already due, so the next sweep fires it. */
	const due = () => ({ kind: "at", at: new Date(Date.now() - 60_000).toISOString() });

	describe("monitors from a Discord owner DM", () => {
		test("without channel the DM id is stored, and the fire is a top-level Discord message in that DM", async () => {
			await addTool()({ name: "remind", trigger: due(), instruction: "물 마시라고 알려줘" });
			const [row] = daemon.store.monitors.listMonitors();
			expect(row?.channel).toBe(DISCORD_DM);

			await daemon.sweep();
			await discord.waitForPosts((text) => text.includes("물 마시라고 알려줘"));
			await daemon.pump();
			const post = discord.posts((text) => text.includes("물 마시라고 알려줘"))[0];
			expect(post?.channelId).toBe(DISCORD_DM);
			expect(post?.messageReference).toBeUndefined();
			expect(daemon.store.listDeliveries().map((delivery) => delivery.threadRef)).toContain(`${DISCORD_DM}:-`);
		});

		test("a Discord channel id is taken for channel and copyChannel; the copy goes to that channel too", async () => {
			const copy = "222222222222222222"; // gitleaks:allow (fake snowflake)
			await addTool()({
				name: "to-channel",
				trigger: due(),
				instruction: "채널 보고",
				channel: DISCORD_CH,
				copyChannel: copy,
			});
			const [row] = daemon.store.monitors.listMonitors();
			expect(row).toMatchObject({ channel: DISCORD_CH, copyChannel: copy });

			await daemon.sweep();
			await discord.waitForPosts((text) => text.includes("채널 보고"), 2);
			const channels = discord.posts((text) => text.includes("채널 보고")).map((post) => post.channelId);
			expect(channels).toContain(DISCORD_CH);
			expect(channels).toContain(copy);
		});

		test("malformed channel ids are refused and nothing is stored; a Slack id is refused too", async () => {
			const add = addTool();
			for (const bad of ["12345", "C1", "c0123456789", "1234567890123456789012", "D0123456789", "C0123456789"]) {
				await expect(add({ name: `bad-${bad}`, trigger: due(), instruction: "x", channel: bad })).rejects.toThrow(
					"channel must be a Discord channel id (17-20 digits)",
				);
				await expect(add({ name: `bad-${bad}`, trigger: due(), instruction: "x", copyChannel: bad })).rejects.toThrow(
					"copyChannel must be a Discord channel id (17-20 digits)",
				);
			}
			expect(daemon.store.monitors.listMonitors()).toEqual([]);
		});
	});
});
