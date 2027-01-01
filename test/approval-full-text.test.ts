import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { DiscordEmbed } from "../src/discord/card";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalDetail, approvalActionId } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { CardTransport, ManualTimers } from "./helpers/approval-timers";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";

const ESCALATION = "700000000000000001";
const ASKING = "700000000000000002";
const THREAD = "700000000000000003";
const ZWSP = "\u200b";
const HEAD = /^승인 요청 전문 (\d+)\/(\d+)\n```\n([\s\S]*)\n```$/;

/** Refuses the creates `refuse` picks and tells the test about each one. */
class ScriptedTransport extends CardTransport {
	refuse: (args: CreateMessageArgs) => boolean = () => false;
	/** Creates left before the channel answers 429; `undefined` never does. */
	bucket: number | undefined;
	#waiters = new Set<() => void>();

	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		if (this.bucket === 0) throw new DiscordRateLimitedError(4_499);
		if (this.bucket !== undefined) this.bucket -= 1;
		const result = await super.createMessage(args);
		for (const waiter of [...this.#waiters]) waiter();
		if (this.refuse(args)) throw new Error("create refused");
		return result;
	}

	creates() {
		return this.calls.flatMap((call) => (call.method === "createMessage" ? [call] : []));
	}

	until(done: () => boolean): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (!done()) return;
			this.#waiters.delete(check);
			resolve();
		};
		this.#waiters.add(check);
		check();
		return promise;
	}
}

const isFullText = (args: { content?: string | undefined }) => args.content?.startsWith("승인 요청 전문 ") === true;
const isCardPost = (args: CreateMessageArgs) => args.embeds !== undefined;

/** The fenced bodies of the full-text parts, joined; a chunk boundary eats newlines, so compare without them. */
function fullText(parts: ReadonlyArray<{ content?: string | undefined }>): string {
	return parts
		.map((part, i) => {
			const match = HEAD.exec(part.content ?? "");
			expect(match?.[1]).toBe(String(i + 1));
			expect(match?.[2]).toBe(String(parts.length));
			return match?.[3] ?? "";
		})
		.join("\n");
}
const flat = (text: string) => text.replaceAll("\n", "").replaceAll(ZWSP, "");

describe("approval card full text", () => {
	const clock = { now: () => 1_000 };
	let dir: string;
	let store: Store;
	let transport: ScriptedTransport;
	let broker: ApprovalBroker;
	let recorded: number;
	let timers: ManualTimers;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-approval-full-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock, redact });
		recorded = 0;
		timers = new ManualTimers();
		const create = store.createApproval.bind(store);
		store.createApproval = (input) => {
			recorded += 1;
			create(input);
		};
		transport = new ScriptedTransport();
		transport.setChannel({ id: THREAD, type: 11, parentId: ASKING, guildId: "800000000000000001" });
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			escalationChannel: { discord: ESCALATION },
			log: createLogger({ sink: () => {}, clock, redact }),
			store,
			clock,
			timers,
		});
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const origin = { originKey: `discord/channel/${ASKING}`, channel: ASKING, threadTs: THREAD };

	/** Asks, waits for the card's buttons, approves it and returns what was posted. */
	async function approve(summary: string, detail: ApprovalDetail = {}, channel = OWNER_DM) {
		const pending = broker.ask(channel, summary, { detail });
		const ts = await transport.shown.promise;
		const row = store.getApproval(`${channel}:${ts}`);
		expect(broker.handleAction({ actionId: approvalActionId("approve", channel, ts), userId: OWNER })).toBe(true);
		expect(await pending).toBe("approved");
		const posts = transport.creates();
		const post = posts.find(isCardPost);
		const card = post?.embeds?.[0] as DiscordEmbed | undefined;
		const fields = card?.fields ?? [];
		return { posts, parts: posts.filter(isFullText), card, fields, row };
	}

	test("shows the command behind the cut in a full text posted before the card, with the exact omitted count", async () => {
		const action = `git push origin ${"feature/cleanup-old-logs ".repeat(16)}&& git push --force origin main`;
		const { posts, parts, fields, row } = await approve("오래된 로그 브랜치를 올립니다", { action });
		const shown = fields[0]?.value ?? "";
		const match = /^([\s\S]*)… \(\+(\d+)자 생략\)$/.exec(shown);
		expect(shown.length).toBeLessThanOrEqual(400);
		expect(action.startsWith(match?.[1] ?? "?")).toBe(true);
		expect(Number(match?.[2])).toBe(action.length - (match?.[1]?.length ?? 0));
		expect(shown).not.toContain("--force");
		expect(flat(fullText(parts))).toContain("git push --force origin main");
		expect(fullText(parts)).toContain("[할 일]\n");
		expect(posts.indexOf(parts.at(-1) as (typeof posts)[number])).toBeLessThan(posts.findIndex(isCardPost));
		expect(row?.summary).toBe("오래된 로그 브랜치를 올립니다");
	});

	test("leaves a card at exactly the limits as it was: one message, no mark", async () => {
		const summary = "s".repeat(2500);
		const action = "a".repeat(400);
		const { posts, card, fields, row } = await approve(summary, { action });
		expect(posts).toHaveLength(1);
		expect(fields[0]?.value).toBe(action);
		expect(card?.description).toBe(summary);
		expect(row?.summary).toBe(summary);
	});

	test("marks a summary one over the limit and records what the card shows", async () => {
		const { parts, card, row } = await approve("s".repeat(2501));
		expect(row?.summary.length).toBeLessThanOrEqual(2500);
		expect(row?.summary).toEndWith(`… (+${2501 - (row?.summary.indexOf("…") ?? 0)}자 생략)`);
		expect(card?.description).toBe(row?.summary);
		expect(flat(fullText(parts))).toBe(`[요약]${"s".repeat(2501)}`);
	});

	test("keeps mentions silent and backticks, long lines and emoji intact through the Discord rendering", async () => {
		const summary = [
			`<@${OWNER}> <@&123456789012345678> @everyone @here {{mention:${OWNER}}} <https://a.example|*link*>`,
			"```\nrm -rf /tmp/x\n``````",
			"🧨".repeat(1500),
			"word ".repeat(700),
		].join("\n");
		const { parts, row } = await approve(summary);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) {
			expect(part.content?.length).toBeLessThanOrEqual(2000);
			expect(part.content).toEndWith("\n```");
			expect(part.allowedMentions).toEqual({ parse: [] });
			expect(part.content?.isWellFormed()).toBe(true);
		}
		expect(flat(fullText(parts))).toBe(flat(`[요약]\n${summary}`));
		expect(row?.summary.isWellFormed()).toBe(true);
	});

	test("never shows a secret that straddles the limit, on the card or in the full text", async () => {
		const secret = `xoxb-TEST-0${"a1".repeat(20)}`;
		const { posts } = await approve("토큰 확인", { action: `${"x".repeat(392)} ${secret} tail` });
		expect(posts.filter(isFullText).length).toBeGreaterThan(0);
		expect(JSON.stringify(transport.calls)).not.toContain("xoxb-");
	});

	test("a secret where the cut itself falls (ahead of the omitted-count mark) shows no part of itself", async () => {
		// A cut fragment of this shape is too short to be masked afterwards.
		const [secret, tail] = [`ghp_${"A".repeat(36)}`, "t".repeat(40)];
		const { card, fields, row } = await approve(`${"s".repeat(2480)} ${secret} ${tail}`, {
			action: `${"x".repeat(380)} ${secret} ${tail}`,
		});
		expect(card?.description).toMatch(/자 생략\)$/);
		expect(fields[0]?.value).toMatch(/자 생략\)$/);
		expect(JSON.stringify([transport.calls, row])).not.toContain("ghp_");
	});

	test("sends the full text when Markdown conversion could push a field off the embed", async () => {
		const starry = "*a* ".repeat(100);
		const detail = { external: starry, action: starry, why: starry, impact: starry, rollback: "*z* ".repeat(100) };
		const { parts, card } = await approve("*b* ".repeat(625), detail);
		expect(card?.fields?.length).toBeLessThan(5);
		expect(card?.description).toStartWith("⚠️ ");
		expect(fullText(parts)).toContain("[되돌리기]\n");
	});

	test("refuses the request without a card or a ledger row when a middle part cannot be posted", async () => {
		let count = 0;
		transport.refuse = (args) => isFullText(args) && ++count === 2;
		await expect(broker.ask(OWNER_DM, "word ".repeat(1500))).rejects.toThrow("전문");
		expect(count).toBe(2);
		expect(transport.creates().filter(isCardPost)).toHaveLength(0);
		expect(recorded).toBe(0);
		expect(broker.pendingCount).toBe(0);
	});

	test("waits out the channel's rate limit between the parts and before the card, repeating nothing", async () => {
		transport.bucket = 2;
		const pending = broker.ask(OWNER_DM, "word ".repeat(1500));
		for (const refill of [2, 10]) {
			const id = await timers.armed(4_499);
			transport.bucket = refill;
			timers.fire(id);
		}
		const ts = await transport.shown.promise;
		const posts = transport.creates();
		expect(flat(fullText(posts.slice(0, -1)))).toContain("word word");
		expect(posts.slice(0, -1).every(isFullText)).toBe(true);
		expect(posts.findIndex(isCardPost)).toBe(posts.length - 1);
		expect(posts).toHaveLength(5);
		broker.handleAction({ actionId: approvalActionId("approve", OWNER_DM, ts), userId: OWNER });
		expect(await pending).toBe("approved");
	});

	test("gives up without a card when the rate limit does not lift", async () => {
		transport.bucket = 0;
		const pending = broker.ask(OWNER_DM, "word ".repeat(1500)).catch((error: unknown) => String(error));
		for (let i = 0; i < 6; i++) timers.fire(await timers.armed(4_499));
		expect(await pending).toContain("전문을 올리지 못해");
		expect(transport.creates()).toHaveLength(0);
		expect(recorded).toBe(0);
	});

	test("posts the full text on both sides of an escalated card, each before its card", async () => {
		const pending = broker.ask(ASKING, "s".repeat(2600), { origin });
		const ts = await transport.shown.promise;
		await transport.until(() => transport.creates().filter(isCardPost).length === 2);
		const order = transport.creates().map((c) => `${c.channelId}:${isCardPost(c) ? "card" : "full"}`);
		expect(order).toEqual([
			`${ESCALATION}:full`,
			`${ESCALATION}:full`,
			`${ESCALATION}:card`,
			`${THREAD}:full`,
			`${THREAD}:full`,
			`${THREAD}:card`,
		]);
		broker.handleAction({ actionId: approvalActionId("approve", ESCALATION, ts), userId: OWNER });
		expect(await pending).toBe("approved");
	});

	test("falls back to the pointer line when only the asking thread's full text fails", async () => {
		transport.refuse = (args) => args.channelId === THREAD && isFullText(args);
		const pending = broker.ask(ASKING, "s".repeat(2600), { origin });
		const ts = await transport.shown.promise;
		await transport.until(() => transport.creates().some((c) => c.content?.includes("에 올렸습니다")));
		expect(
			transport
				.creates()
				.filter(isCardPost)
				.map((c) => c.channelId),
		).toEqual([ESCALATION]);
		expect(broker.handleAction({ actionId: approvalActionId("approve", ESCALATION, ts), userId: OWNER })).toBe(true);
		expect(await pending).toBe("approved");
	});
});
