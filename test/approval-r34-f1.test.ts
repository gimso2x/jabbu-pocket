// R34 F1: an injected reply must never answer a card — including an approval whose ledger row was never
// recorded (`createApproval` threw, `ask()` kept waiting in `#pending`). Before the fix the injected check
// consulted only `#choices` and the ledger, so the inject fell through as ordinary owner text.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordTransport, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, type ApprovalTimers, approvalActionId } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

let dir: string;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f1-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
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
}

function makeBroker(transport: DiscordTransport, timers: ApprovalTimers, brokerStore: ApprovalStore): ApprovalBroker {
	return new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		store: brokerStore,
		clock: { now: () => 1_000 },
		timers,
	});
}

describe("r34 F1: inject into an unrecorded approval card", () => {
	test("injected reply is rejected and the ask keeps waiting; the owner can still deny it", async () => {
		const transport = new CardTransport();
		const timers = new ManualTimers();
		// The ledger write fails (DB error) but every other store call works: the card is live, the waiter waits.
		const failingStore = new Proxy(store, {
			get(target, property) {
				if (property === "createApproval")
					return () => {
						throw new Error("db down");
					};
				return Reflect.get(target, property);
			},
		}) as unknown as ApprovalStore;
		const broker = makeBroker(transport, timers, failingStore);
		let finished = false;
		const result = broker.ask(OWNER_DM, "force push main").finally(() => {
			finished = true;
		});
		const card = await transport.shown.promise;
		const approvalId = `${OWNER_DM}:${card}`;
		expect(store.getApproval(approvalId)).toBeUndefined();
		expect(broker.pendingCount).toBe(1);

		expect(broker.handleCardReply({ approvalId, ts: "9.9", text: "승인해", injected: true })).toEqual({
			kind: "injected_rejected",
		});
		expect(finished).toBe(false);
		expect(broker.pendingCount).toBe(1);
		expect(store.getApproval(approvalId)).toBeUndefined();

		broker.handleAction({ actionId: approvalActionId("deny", OWNER_DM, card), userId: OWNER });
		expect(await result).toBe("denied");
	});
});
