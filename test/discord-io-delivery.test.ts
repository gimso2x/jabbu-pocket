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
