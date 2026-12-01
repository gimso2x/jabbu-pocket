// R34 F4: `cancelForRestart` must withdraw open choice dialogs like approval cards. Before the fix it
// iterated only `#pending`: a choice card stayed live with its row `pending`, and an answer given in the
// cut window was consumed by a turn about to die.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordTransport, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	ApprovalBroker,
	type ApprovalStore,
	type ApprovalTimers,
	CHOICE_ACTION_PREFIX,
	RESTART_CUT_CARD_TEXT,
} from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

let dir: string;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f4-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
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

function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
	return new ApprovalBroker({
		timezone: "Asia/Seoul",
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		ownerUserId: OWNER,
		log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
		store: store as unknown as ApprovalStore,
		clock: { now: () => 1_000 },
		timers,
	});
}

describe("r34 F4: restart cut withdraws choice dialogs", () => {
	test("an open choice and a pending approval are both expired and rewritten; late answers are not taken", async () => {
		const transport = new CardTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers);

		let askFinished = false;
		const askResult = broker.ask(OWNER_DM, "force push main", { origin }).finally(() => {
			askFinished = true;
		});
		const approvalTs = await transport.shown.promise;
		transport.shown = Promise.withResolvers<string>();
		const choice = await broker.choose(origin, { text: "❓ 어느 쪽?", buttons: ["왼쪽", "오른쪽"], fallback: "왼쪽" });
		const choiceTs = await transport.shown.promise;
		expect(broker.openDialogs(origin.originKey)).toBe(1);

		expect(await broker.cancelForRestart()).toBe(2);
		expect(store.getApproval(`${OWNER_DM}:${approvalTs}`)?.status).toBe("expired");
		expect(store.getApproval(`${OWNER_DM}:${choiceTs}`)?.status).toBe("expired");
		expect(broker.openDialogs(origin.originKey)).toBe(0);

		for (const ts of [approvalTs, choiceTs]) {
			const edits = transport.calls.filter(
				(call): call is Extract<FakeDiscordCall, { method: "editMessage" }> =>
					call.method === "editMessage" && call.messageId === ts,
			);
			const last = edits.at(-1);
			expect(last).toBeDefined();
			if (last === undefined) throw new Error("no card edit");
			expect(last.content ?? "").toContain(RESTART_CUT_CARD_TEXT);
			expect(hasButtons(last.components)).toBe(false);
		}
		// A late click on the withdrawn choice is ignored, and a late reply is not taken as its answer.
		expect(broker.handleAction({ actionId: `${CHOICE_ACTION_PREFIX}:0:${OWNER_DM}:${choiceTs}`, userId: OWNER })).toBe(
			false,
		);
		expect(broker.handleCardReply({ approvalId: `${OWNER_DM}:${choiceTs}`, ts: "9.9", text: "왼쪽" })).toEqual({
			kind: "route",
			originKey: origin.originKey,
		});
		expect(choice).toBeDefined();

		// The waiting approval still ends with its timer (the restart ends the turn); the choice handle is
		// left to the dying turn and is not closed here, so its card keeps the restart line.
		timers.fireAll();
		expect(await askResult).toBe("timeout");
		expect(askFinished).toBe(true);
	});
});
