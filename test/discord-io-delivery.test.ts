// Discord 전달 경로의 회귀 테스트: 이어 보내기의 재전송 머리말, 스레드 링크와 조각 경계, 올린 파일 이름의 마스킹.
import { beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { ChannelPort } from "../src/channel/port";
import { ChannelRegistry } from "../src/channel/registry";
import { REDELIVERED_PREFIX } from "../src/channel/text";
import type { DeliveryItem, DeliverySource } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const ROOT = "700000000000000001";
const NOW = 1_800_000_000_000;
const MARK = `${REDELIVERED_PREFIX}\n`;
const LINK = ` · [스레드 보기](https://discord.com/channels/${GUILD}/${CH}/${ROOT})`;
const TOKEN = `{{thread-link:${CH}:${ROOT}}}`;

let transport: FakeDiscordTransport;
let confirmed: number[];

beforeEach(() => {
	transport = new FakeDiscordTransport({ botUserId: BOT });
	transport.idClock = () => NOW;
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	confirmed = [];
});

/** `item`을 새 어댑터(재시작 직후처럼 빈 캐시)로 한 번 보내고, 이번에 올라간 글을 돌려준다. */
async function deliver(item: Partial<DeliveryItem> & { body: string }): Promise<string[]> {
	const queue: DeliveryItem[] = [
		{ deliveryId: 1, originKey: "monitor/x", threadRef: `${CH}:-`, redelivered: false, ...item },
	];
	const deliveries: DeliverySource = {
		claimDue: () => queue.splice(0),
		confirm: (id) => void confirmed.push(id),
		fail: () => undefined,
		defer: () => undefined,
	};
	const adapter = new DiscordAdapter({
		channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
		core: { onInbound: () => undefined, onCommand: () => undefined, onAction: () => {} },
		deliveries,
		ownerUserId: OWNER,
		clock: { now: () => NOW },
		log: createLogger({ sink: () => {}, clock: { now: () => NOW }, redact }),
	});
	await adapter.start();
	const before = transport.calls.length;
	await adapter.pumpDeliveries();
	const posted = transport.calls.slice(before).flatMap((c) => (c.method === "createMessage" ? [c.content ?? ""] : []));
	await adapter.stop();
	return posted;
}

const LONG = Array.from({ length: 120 }, (_, i) => `${String(i).padStart(3, "0")} ${"가".repeat(44)}`).join("\n");

describe("이어 보내기의 재전송 머리말", () => {
	test("이번에 처음 올리는 조각에 붙고 조각 경계는 처음 보낼 때와 같다", async () => {
		const first = await deliver({ body: LONG });
		expect(first.length).toBeGreaterThan(2);
		for (let sentParts = 0; sentParts < first.length; sentParts++) {
			const resumed = await deliver({ body: LONG, redelivered: true, sentParts });
			expect(resumed).toEqual(first.slice(sentParts).map((part, i) => (i === 0 ? `${MARK}${part}` : part)));
			for (const part of resumed) expect(part.length).toBeLessThanOrEqual(2000);
		}
	});

	test("재전송이 아닌 이어 보내기에는 붙지 않는다", async () => {
		const first = await deliver({ body: LONG });
		expect(await deliver({ body: LONG, sentParts: 1 })).toEqual(first.slice(1));
	});

	test("카드가 이번에 처음 올리는 글이면 카드 글에 붙는다", async () => {
		const card = JSON.stringify({ root: "c", elements: { c: { type: "Card", props: { title: "T" }, children: [] } } });
		const body = `앞\n\`\`\`card\n${card}\n\`\`\`\n뒤`;
		expect(await deliver({ body, redelivered: true, sentParts: 1 })).toEqual([REDELIVERED_PREFIX, "뒤"]);
	});

	test("머리말이 붙은 조각이 올라간 뒤 5xx가 나도 이력에서 찾아 다시 올리지 않는다", async () => {
		const last = (await deliver({ body: LONG })).length - 1;
		confirmed = [];
		const real = transport.createMessage.bind(transport);
		const history: DiscordMessageEvent[] = [];
		transport.history.set(CH, history);
		let refused = 0;
		transport.createMessage = async (args) => {
			const { id } = await real(args);
			const reply = args.messageReference?.messageId;
			history.push({
				id,
				channel_id: CH,
				author: { id: BOT, bot: true },
				content: args.content ?? "",
				type: reply === undefined ? 0 : 19,
				...(reply === undefined ? {} : { message_reference: { message_id: reply } }),
			});
			if (refused++ > 0) return { id };
			throw new DiscordCallError("ambiguous", "discord_http_500", 500);
		};
		const posted = await deliver({ body: LONG, redelivered: true, sentParts: last });
		expect(posted).toEqual([expect.stringMatching(/^\(중복 가능: 재전송\)\n/)]);
		expect(confirmed).toEqual([1]);
	});
});

describe("같은 카드가 이어지는 재전송", () => {
	test("앞서 올라간 같은 카드를 이번 카드로 여기지 않는다", async () => {
		const card = JSON.stringify({ root: "c", elements: { c: { type: "Card", props: { title: "T" }, children: [] } } });
		const block = `\`\`\`card\n${card}\n\`\`\``;
		const body = `앞\n${block}\n${block}`;
		// 카드 1은 앞선 이어 보내기에서 머리말을 달고 올라갔고, 카드 2는 올라가지 않은 채 5xx를 받는다.
		await deliver({ body, redelivered: true, sentParts: 1 });
		const card1 = transport.calls.find((c) => c.method === "createMessage" && c.content === REDELIVERED_PREFIX);
		if (card1?.method !== "createMessage") throw new Error("카드 1이 올라가지 않았다");
		transport.history.set(CH, [
			{
				id: String((BigInt(NOW - 1_420_070_400_000) << 22n) + 1n),
				channel_id: CH,
				author: { id: BOT, bot: true },
				content: REDELIVERED_PREFIX,
				embeds: card1.embeds as DiscordMessageEvent["embeds"],
				type: 0,
			},
		]);
		confirmed = [];
		transport.failNext.createMessage = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
		await deliver({ body, redelivered: true, sentParts: 2 });
		expect(confirmed).toEqual([]);
	});
});

describe("올린 파일 이름", () => {
	test("비밀값 모양이 든 이름은 가려서 어댑터로 넘기고 보통 이름은 그대로 둔다", async () => {
		const names: string[] = [];
		const port: Partial<ChannelPort> = {
			platform: "discord",
			uploadFile: async (_target, file) => {
				names.push(file.name);
				return { fileId: "1" };
			},
		};
		const registry = new ChannelRegistry();
		registry.register(port as ChannelPort);
		const upload = (name: string) =>
			registry.get("discord").uploadFile({ conversationId: CH }, { name, bytes: new Uint8Array([1]) });
		await upload("log-xoxb-TEST-0.txt");
		await upload("보고서 1.pdf");
		expect(names).toEqual(["log-[REDACTED].txt", "보고서 1.pdf"]);
	});
});
