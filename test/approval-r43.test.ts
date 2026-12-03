// R43: approval cut/expiry fixes — F1 `settleCutWaits` ends cut choice dialogs, F2 a due-but-unswept reply
// routes, F3 a sweep survives an unresolvable channel, F4 the sweep rewrite keeps the request summary.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordTransport, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, type ApprovalTimers, RESTART_CUT_CARD_TEXT } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

let dir: string;
let store: Store;
let lines: string[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-r43-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	lines = [];
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Resolves `shown` with the card ts once its buttons go up; resettable between cards. */
class CardTransport extends FakeDiscordTransport {
	shown = Promise.withResolvers<string>();
	override async editMessage(args: EditMessageArgs): Promise<void> {
		await super.editMessage(args);
		if (args.components !== undefined && hasButtons(args.components)) this.shown.resolve(args.messageId);
	}
}

class ManualTimers implements ApprovalTimers {
	readonly callbacks = new Map<number, () => void>();
	#next = 1;
	set(fn: () => void): unknown {
		const id = this.#next++;
		this.callbacks.set(id, fn);
		return id;
	}
	clear(handle: unknown): void {
		this.callbacks.delete(handle as number);
	}
	fireAll(): void {
		for (const fn of [...this.callbacks.values()]) fn();
	}
}

const THREAD = "9001";
const origin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM, threadTs: THREAD };

function makeBroker(
	transport: DiscordTransport,
	timers: ApprovalTimers,
	now: () => number = () => 1_000,
): ApprovalBroker {
	return new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		log: createLogger({
			sink: (line: string) => {
				lines.push(line);
			},
			clock: { now: () => 0 },
			redact,
		}),
		store: store as unknown as ApprovalStore,
		clock: { now },
		timers,
	});
}

function editsOf(
	transport: FakeDiscordTransport,
	messageId: string,
): Extract<FakeDiscordCall, { method: "editMessage" }>[] {
	return transport.calls.filter(
		(call): call is Extract<FakeDiscordCall, { method: "editMessage" }> =>
			call.method === "editMessage" && call.messageId === messageId,
	);
}

describe("r43 approval: cut choice wake-up, late-reply routing, sweep robustness", () => {
	test("F1: a cut choice dialog ends as timeout when the drain is cancelled, without waiting for its timer", async () => {
		const transport = new CardTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers);
		const choice = await broker.choose(origin, {
			text: "❓ 어느 쪽?",
			buttons: ["왼쪽", "오른쪽"],
			fallback: "왼쪽",
		});
		const choiceTs = await transport.shown.promise;
		const next = choice.next();
		// sleep-ok: the wait is still parked before the cut; the race only bounds a failure.
		expect(await Promise.race([next.then(() => "ended"), Bun.sleep(100).then(() => "parked")])).toBe("parked");
		expect(await broker.cancelForRestart()).toBe(1);
		expect(broker.openDialogs(origin.originKey)).toBe(0);
		expect(editsOf(transport, choiceTs).at(-1)?.content ?? "").toContain(RESTART_CUT_CARD_TEXT);
		broker.settleCutWaits();
		// sleep-ok: the wait ends on the queued terminal result; the race only bounds a failure.
		expect(await Promise.race([next.then((result) => result.kind), Bun.sleep(100).then(() => "parked")])).toBe(
			"timeout",
		);
		await choice.close("⌛ 시간 초과: 왼쪽으로 처리됨");
		const last = editsOf(transport, choiceTs).at(-1);
		expect(last).toBeDefined();
		expect(last?.content ?? "").toContain("시간 초과");
		expect(hasButtons(last?.components)).toBe(false);
	});

	test("F2: a reply after the deadline but before the sweep routes to the asking conversation", async () => {
		let now = 1_000;
		const transport = new CardTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers, () => now);
		const asked = broker.ask(OWNER_DM, "force push main", { origin });
		const cardTs = await transport.shown.promise;
		const key = `${OWNER_DM}:${cardTs}`;
		expect(store.getApproval(key)?.status).toBe("pending");
		now = 1_802_000; // past expires_at (1_000 + 30 min)
		expect(broker.handleCardReply({ approvalId: key, ts: "9.9", text: "승인해" })).toEqual({
			kind: "route",
			originKey: origin.originKey,
		});
		expect(store.getApproval(key)?.status).toBe("pending");
		expect(store.getApproval(key)?.replyTs).toBeNull();
		// sleep-ok: the late reply settled nothing; the wait only ends on its timer.
		expect(await Promise.race([asked.then(() => "settled"), Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
		timers.fireAll();
		expect(await asked).toBe("timeout");
	});

	test("F3: a sweep with an unresolvable channel still rewrites the other cards and retries the bad ref", async () => {
		const transport = new CardTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers);
		const bad = "slack/C1234567:123456789012345678";
		const goodTs = "900000000000000101";
		store.createApproval({
			approvalId: bad,
			channel: "slack/C1234567",
			messageTs: "123456789012345678",
			summary: "legacy approval",
			createdAt: 1_000,
			expiresAt: 999_000,
		});
		store.createApproval({
			approvalId: `${OWNER_DM}:${goodTs}`,
			channel: OWNER_DM,
			messageTs: goodTs,
			summary: "force push main",
			createdAt: 1_000,
			expiresAt: 999_000,
			originKey: origin.originKey,
			originThreadRef: `${OWNER_DM}:${THREAD}`,
		});
		expect(await broker.expireStale(false)).toBe(2);
		expect(store.getApproval(bad)?.status).toBe("expired");
		expect(store.getApproval(`${OWNER_DM}:${goodTs}`)?.status).toBe("expired");
		const goodEdits = editsOf(transport, goodTs);
		expect(goodEdits).toHaveLength(1);
		expect(goodEdits[0]?.content ?? "").toContain("만료됨");
		expect(
			lines.some((line) => line.includes("event=approval_expire_card_failed") && line.includes("slack/C1234567")),
		).toBe(true);
		// The bad ref is queued for retry: a later sweep re-attempts it instead of forgetting it.
		const failedBefore = lines.filter((line) => line.includes("event=approval_expire_card_failed")).length;
		expect(await broker.expireStale(false)).toBe(0);
		expect(lines.filter((line) => line.includes("event=approval_expire_card_failed")).length).toBe(failedBefore + 1);
	});

	test("F4: the sweep rewrite keeps the request summary on the card", async () => {
		const transport = new CardTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers);
		const cardTs = "900000000000000102";
		const choiceTs = "900000000000000103";
		store.createApproval({
			approvalId: `${OWNER_DM}:${cardTs}`,
			channel: OWNER_DM,
			messageTs: cardTs,
			summary: "force push main",
			createdAt: 1_000,
			expiresAt: 999_000,
			originKey: origin.originKey,
			originThreadRef: `${OWNER_DM}:${THREAD}`,
		});
		store.createApproval({
			approvalId: `${OWNER_DM}:${choiceTs}`,
			channel: OWNER_DM,
			messageTs: choiceTs,
			summary: "❓ 어느 쪽?",
			createdAt: 1_000,
			expiresAt: 999_000,
		});
		expect(await broker.expireStale(false)).toBe(2);
		const edit = editsOf(transport, cardTs).at(-1);
		expect(edit).toBeDefined();
		expect(edit?.content ?? "").toContain("force push main");
		expect(edit?.content ?? "").toContain("만료됨");
		const embed = (edit?.embeds?.[0] ?? {}) as { title?: string; description?: string };
		expect(embed.title).toBe("🔐 승인 요청");
		expect(embed.description ?? "").toContain("force push main");
		expect(embed.description ?? "").toContain("만료됨");
		const choiceEdit = editsOf(transport, choiceTs).at(-1);
		expect(choiceEdit).toBeDefined();
		const choiceEmbed = (choiceEdit?.embeds?.[0] ?? {}) as { title?: string; description?: string };
		expect(choiceEmbed.title).toBe("❓ 질문");
		expect(choiceEmbed.description ?? "").toContain("❓ 어느 쪽?");
	});
});
