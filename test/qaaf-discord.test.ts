// Regressions of the QA sweep over the Discord path: Slack link tokens on their way to Discord, an owner edit that
// arrived during a downtime, attachment paths and redirect hops, a split peer answer cut by a backfill page, and the
// gateway's heartbeat interval.
import { describe, expect, test } from "bun:test";
import type { CoreSink, DeliverySource, InboundMessage } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import { snowflakeAt, snowflakeTime } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import { mrkdwnToDiscord } from "../src/discord/format";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("Slack link tokens to Discord", () => {
	test("a label with brackets or parentheses becomes the link text", () => {
		expect(mrkdwnToDiscord("see <https://x.test|a [b] c>")).toBe("see [a [b] c](https://x.test)");
		expect(mrkdwnToDiscord("<https://x.test|f(x) [note]>")).toBe("[f(x) [note]](https://x.test)");
	});

	test("a label carrying `](` stays a raw token: the link target could move into the label", () => {
		const raw = "<https://good.example|click](https://evil.example) [x]>";
		expect(mrkdwnToDiscord(raw)).toBe(raw);
	});

	test("a bare link whose URL holds a raw `>` is left as written: no URL is synthesized across the cut", () => {
		expect(mrkdwnToDiscord("<https://e.com/a>b>")).toBe("<https://e.com/a>b>");
		expect(mrkdwnToDiscord("<https://e.com/a>b|label>")).toBe("<https://e.com/a>b|label>");
	});

	test("a bare link followed by a space, punctuation or another token converts as before", () => {
		expect(mrkdwnToDiscord("<https://e.com/a> b>")).toBe("https://e.com/a b>");
		expect(mrkdwnToDiscord("<https://e.com/a>,<https://b.com/>")).toBe("https://e.com/a,https://b.com/");
	});
});

describe("an owner edit that arrived during a downtime", () => {
	const OWNER = "100000000000000001";
	const BOT = "500000000000000000";
	const DM = "123456789012345678";
	const ORIGINAL = "100000000000000001";
	const MARKER = "[오너가 앞 글을 고쳤다 — 이미 답했다면 바뀐 부분만 반영한다]";
	const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

	/** A store-like core: the duplicate check, and an edit finding its original's text. */
	function core(inbound: InboundMessage[]): CoreSink {
		const seen = new Set<string>();
		return {
			onInbound: (message) => {
				if (seen.has(message.platformMessageId)) return { duplicate: true };
				seen.add(message.platformMessageId);
				inbound.push(message);
				return undefined;
			},
			onCommand: () => undefined,
			onAction: () => {},
			hasInbound: (id) => inbound.some((m) => m.platformMessageId === id),
			inboundText: (id) => inbound.find((m) => m.platformMessageId === id)?.text,
		};
	}

	/** The adapter over one DM channel, its backfill reading `transport.history` after the `dc:<DM>` cursor. */
	async function boot(transport: FakeDiscordTransport, inbound: InboundMessage[], cursors: Map<string, string>) {
		const made = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core: core(inbound),
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => 1_800_000_000_000 },
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
			recovery: {
				cursors: {
					getCursor: (key) => cursors.get(key),
					setCursor: (key, value) => void cursors.set(key, value),
					deleteCursor: (key) => void cursors.delete(key),
				},
				targets: () => [{ channelId: DM, dm: true }],
			},
		});
		await made.start();
		return made;
	}

	const row = (content: string, editedAt?: string): DiscordMessageEvent => ({
		id: ORIGINAL,
		channel_id: DM,
		author: { id: OWNER },
		content,
		type: 0,
		...(editedAt === undefined ? {} : { edited_timestamp: editedAt }),
	});
	const editedAt = (afterMs: number) => new Date(snowflakeTime(ORIGINAL) + afterMs).toISOString();

	/** Records `history` as the channel's rows behind the watermark and runs one recovery pass. */
	async function recover(transport: FakeDiscordTransport, inbound: InboundMessage[], history: DiscordMessageEvent[]) {
		const cursors = new Map<string, string>([[`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000)]]);
		const adapter = await boot(transport, inbound, cursors);
		transport.history.set(DM, history);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(cursors.get(`dc:${DM}`)).toBe(ORIGINAL);
	}

	test("the backfill takes it as an edit of the recorded original, under the original's keys", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		const cursors = new Map<string, string>();
		const adapter = await boot(transport, inbound, cursors);
		await transport.emitMessage(row("old text"));
		expect(inbound.map((m) => m.text)).toEqual(["old text"]);
		// The cursor stayed behind the live message; the history row carries the edit made while the bot was down.
		cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
		transport.history.set(DM, [row("new text", editedAt(60_000))]);
		adapter.recover();
		await adapter.recoveryIdle();
		const edit = `${DM}:${ORIGINAL}#edit:${editedAt(60_000)}`;
		expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([
			[`${DM}:${ORIGINAL}`, "old text"],
			[edit, `${MARKER}\nnew text`],
		]);
		expect(inbound[1]?.threadRef).toBe(inbound[0]?.threadRef);
		expect(inbound[1]?.originKey).toBe(inbound[0]?.originKey);
	});

	test("an edit later than the window is not taken: the row is the recorded original once more", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		const cursors = new Map<string, string>();
		const adapter = await boot(transport, inbound, cursors);
		await transport.emitMessage(row("old text"));
		cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
		transport.history.set(DM, [row("too late", editedAt(30 * 60_000 + 1))]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(inbound.map((m) => m.text)).toEqual(["old text"]);
	});

	test("an edit into a command is not taken, as on the live path", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		const cursors = new Map<string, string>();
		const adapter = await boot(transport, inbound, cursors);
		await transport.emitMessage(row("old text"));
		cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
		transport.history.set(DM, [row("!model", editedAt(60_000))]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(inbound.map((m) => m.text)).toEqual(["old text"]);
	});

	test("a row the bot never recorded is taken once as the message itself, edited text included", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		await recover(transport, inbound, [row("edited while down", editedAt(60_000))]);
		expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([[`${DM}:${ORIGINAL}`, "edited while down"]]);
	});
});
