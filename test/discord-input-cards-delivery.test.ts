import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelAdapter } from "../src/channel/adapter";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { DeliverySource } from "../src/channel/types";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonMorningBrief } from "../src/daemon/daemon-morning-brief";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs, DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const CH = "111111111111111111";
const DM = "123456789012345678";
const MIN = 60_000;

/** A channel that keeps what was posted: a nonce seen before returns the stored message, as `enforce_nonce` does. */
class ChannelTransport extends FakeDiscordTransport {
	/** Attempt number (1-based) → "lost": nothing stored; "stored": stored, then the answer is lost. */
	readonly failures = new Map<number, "lost" | "stored">();
	attempts = 0;
	readonly #nonces = new Map<string, string>();

	get channel(): string[] {
		return [...this.history.values()].flat().map((message) => message.content);
	}

	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		this.attempts += 1;
		const failure = this.failures.get(this.attempts);
		const error = new DiscordCallError("ambiguous", "502", 502);
		if (failure === "lost") throw error;
		let id = args.nonce === undefined ? undefined : this.#nonces.get(args.nonce);
		if (id === undefined) {
			id = (await super.createMessage(args)).id;
			if (args.nonce !== undefined) this.#nonces.set(args.nonce, id);
			const reference = args.messageReference;
			const message: DiscordMessageEvent = {
				id,
				channel_id: args.channelId,
				author: { id: BOT, bot: true },
				content: args.content ?? "",
				type: reference === undefined ? 0 : 19,
				...(reference === undefined ? {} : { message_reference: { message_id: reference.messageId } }),
			};
			this.history.set(args.channelId, [...(this.history.get(args.channelId) ?? []), message]);
		}
		if (failure === "stored") throw error;
		return { id };
	}
}

let dir: string;
let now: number;
let store: Store;
let transport: ChannelTransport;
let adapter: ChannelAdapter;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-delivery-parts-"));
	now = Date.parse("2026-12-02T00:00:00Z");
	store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => now }, redact });
	transport = new ChannelTransport({ botUserId: BOT });
	transport.idClock = () => now;
	const deliveries: DeliverySource = {
		claimDue: () => store.claimDue(undefined, "discord"),
		confirm: (id) => void store.confirmDelivery(id),
		fail: (id, error, outcome, sentParts, replyTs) => {
			if (outcome === "definitive") store.failDelivery(id, error);
			else store.markAmbiguous(id, error, sentParts, replyTs);
		},
		recordAutoResend: (id, sentParts, replyTs) => void store.markAutoResend(id, sentParts, replyTs),
		recordProgress: (id, sentParts, replyTs) => void store.markDeliveryProgress(id, sentParts, replyTs),
		defer: (id, error, retry) => void store.deferDelivery(id, error, retry),
	};
	const binding = new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }));
	adapter = binding.createAdapter({
		core: { onInbound: () => undefined, onCommand: () => undefined, onAction: () => {} },
		deliveries,
		clock: { now: () => now },
		log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		config: { homeDir: dir, channels: { discord: { ownerUserId: OWNER } } } as Parameters<
			typeof binding.createAdapter
		>[0]["config"],
		store,
		detach: () => {},
	});
	await adapter.start();
});

afterEach(async () => {
	await adapter.stop();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("같은 글의 앞선 전달과 이력 대조", () => {
	let turn = 0;
	const answer = async (body: string): Promise<number> => {
		const opRef = `op-${++turn}`;
		const row = store.recordInterim({
			originKey: `discord/dm/${DM}`,
			opRef,
			threadRef: `${DM}:700000000000000001`,
			index: 0,
			body,
		});
		await adapter.pumpDeliveries();
		return row.deliveryId;
	};
	const longBody = Array.from({ length: 80 }, (_, i) => `${String(i).padStart(3, "0")} ${"가".repeat(44)}`).join("\n");
	const state = (id: number) => store.getDelivery(id)?.state;

	test("2분 전 확인된 같은 답이 있으면 502로 잃은 답을 확인됨으로 치지 않는다", async () => {
		const first = await answer("처리했습니다");
		expect(state(first)).toBe("confirmed");
		now += 2 * MIN;
		transport.failures.set(transport.attempts + 1, "lost");
		const second = await answer("처리했습니다");
		expect(state(second)).toBe("failed_ambiguous");
		expect(transport.channel).toEqual(["처리했습니다"]);
	});

	test("여러 조각 답에서도 앞 답의 같은 조각을 이번 조각으로 치지 않는다", async () => {
		await answer(longBody);
		const parts = transport.channel.length;
		expect(parts).toBeGreaterThan(1);
		now += 2 * MIN;
		transport.failures.set(transport.attempts + 1, "lost");
		const second = await answer(longBody);
		expect(state(second)).toBe("failed_ambiguous");
		expect(transport.channel).toHaveLength(parts);
	});

	test("같은 글의 앞선 전달이 없으면 이력에서 찾은 답을 확인됨으로 둔다", async () => {
		await answer("다른 답");
		now += 2 * MIN;
		transport.failures.set(transport.attempts + 1, "stored");
		expect(state(await answer("처리했습니다"))).toBe("confirmed");
		expect(transport.channel).toEqual(["다른 답", "처리했습니다"]);
	});

	test("대조 창 밖의 같은 글은 확인에 영향을 주지 않는다", async () => {
		await answer("처리했습니다");
		now += 30 * MIN;
		transport.failures.set(transport.attempts + 1, "stored");
		expect(state(await answer("처리했습니다"))).toBe("confirmed");
	});
});

describe("여러 조각 아침 브리핑의 재시도", () => {
	const SLOT = Date.parse("2026-12-02T23:00:00Z");
	let brief: DaemonMorningBrief;
	let sent: number;

	beforeEach(() => {
		// Enough held deliveries to push the rendered brief past two messages.
		for (let i = 0; i < 40; i++) {
			const { deliveryId } = store.recordInterim({
				originKey: `discord/dm/${DM}`,
				opRef: `held-${i}`,
				threadRef: `${DM}:700000000000000001`,
				index: 0,
				body: "b",
			});
			store.claimDue(undefined, "discord");
			store.markAmbiguous(deliveryId, `${String(i).padStart(2, "0")} ${"타임아웃 ".repeat(30)}`);
		}
		sent = 0;
		const ctx = {
			options: {
				config: { homeDir: dir, timezone: "UTC", morningBrief: { cron: "0 23 * * *", channel: CH } },
				statfs: ROOMY_STATFS,
				hostLoad: IDLE_HOST_LOAD,
			} as unknown as DaemonOptions,
			clock: { now: () => now },
			log: createLogger({
				sink: (line) => {
					if (line.includes("morning_brief_sent")) sent += 1;
				},
				clock: { now: () => now },
				redact,
			}),
			adapters: new Map([["discord", adapter]]),
		} as unknown as DaemonContext;
		brief = new DaemonMorningBrief(ctx);
		transport.setChannel({ id: CH, type: 0, guildId: "300000000000000001" });
	});

	async function tick(at: number): Promise<void> {
		now = at;
		brief.maybeTick();
		await brief.idle();
	}

	/** The parts of one unbroken send, to compare a retried one against. */
	async function wholeBrief(): Promise<string[]> {
		await tick(SLOT - 60 * MIN);
		await tick(SLOT);
		return transport.channel;
	}

	for (const failure of ["lost", "stored"] as const)
		test(`2번째 조각이 두 번 실패해도(${failure}) 세 조각이 한 번씩 순서대로 올라간다`, async () => {
			transport.failures.set(2, failure);
			transport.failures.set(3, failure);
			await wholeBrief();
			expect(sent).toBe(0);
			await tick(SLOT + MIN);
			expect(sent).toBe(0);
			await tick(SLOT + 2 * MIN);
			expect(sent).toBe(1);
			const posted = transport.channel;
			expect(posted.length).toBeGreaterThanOrEqual(3);
			expect(new Set(posted).size).toBe(posted.length);
			const order: string[] = [...(posted.join("\n").match(/전달 불명 #\d+/g) ?? [])];
			expect(order).toEqual([...order].sort((a, b) => Number(a.split("#")[1]) - Number(b.split("#")[1])));
		});

	test("날짜가 바뀌면 옛 브리핑의 남은 조각을 버리고 새 글을 처음부터 올린다", async () => {
		transport.failures.set(2, "lost");
		await wholeBrief();
		await tick(SLOT + 24 * 60 * MIN);
		expect(sent).toBe(1);
		expect(transport.channel.join("\n").match(/전달 불명 #1\b/g)).toHaveLength(2);
	});
});
