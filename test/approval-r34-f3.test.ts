// R34 F3: a reply that arrives after the ledger deadline but while the waiter is still alive must be
// dropped, not routed as a fresh owner instruction. Before the fix `replyApproval`'s refusal fell through
// to the route fallback, which is only meant for the no-live-waiter restart case (pinned by AC-6).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordTransport, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, type ApprovalTimers } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

let dir: string;
let store: Store;
/** The fake clock; the test advances it past the ledger deadline without firing the waiter's timer. */
let now = 1_000;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f3-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	now = 1_000;
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Resolves `shown` with the card ts once its buttons go up. */
class CardTransport extends FakeDiscordTransport {
	readonly shown = Promise.withResolvers<string>();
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

function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
	return new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		store: store as unknown as ApprovalStore,
		clock: { now: () => now },
		timers,
		timeoutMs: 5_000,
	});
}

describe("r34 F3: late reply with a live waiter", () => {
	test("a reply past expiresAt but before the timer fires is dropped, not routed; the ask times out", async () => {
		const transport = new CardTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers);
		const origin = {
			originKey: `discord/dm/${OWNER_DM}`,
			channel: OWNER_DM,
			threadTs: "700000000000000001",
		};
		let finished = false;
		const result = broker.ask(OWNER_DM, "force push main", { origin }).finally(() => {
			finished = true;
		});
		const card = await transport.shown.promise;
		const approvalId = `${OWNER_DM}:${card}`;
		expect(store.getApproval(approvalId)).toMatchObject({ status: "pending", originKey: origin.originKey });

		// Past the ledger deadline (expiresAt = 1_000 + 5_000) with the waiter's timer still unfired.
		now = 7_000;
		expect(broker.handleCardReply({ approvalId, ts: "9.9", text: "해줘" })).toEqual({ kind: "duplicate" });
		expect(finished).toBe(false);
		expect(store.getApproval(approvalId)?.status).toBe("pending");

		timers.fireAll();
		expect(await result).toBe("timeout");
	});
});
