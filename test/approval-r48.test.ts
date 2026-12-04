// R48 F2: `settleCutWaits` landing while `cancelForRestart` is still cutting must not leave later approvals
// cut-but-never-settled: the cut stops at the generation change and the uncut card keeps its buttons.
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
	dir = mkdtempSync(join(tmpdir(), "jabbu-r48-"));
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	lines = [];
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Records every card shown; gates the first cut edit until the test releases it. */
class GatedCutTransport extends FakeDiscordTransport {
	shown: string[] = [];
	#waiters: Array<{ count: number; resolve: () => void }> = [];
	cutEntered = Promise.withResolvers<void>();
	cutRelease = Promise.withResolvers<void>();
	#cutGated = false;

	override async editMessage(args: EditMessageArgs): Promise<void> {
		if ((args.content ?? "").includes(RESTART_CUT_CARD_TEXT) && !this.#cutGated) {
			this.#cutGated = true;
			this.cutEntered.resolve();
			await this.cutRelease.promise;
		}
		await super.editMessage(args);
		if (args.components !== undefined && hasButtons(args.components)) {
			this.shown.push(args.messageId);
			for (const waiter of [...this.#waiters]) {
				if (this.shown.length >= waiter.count) {
					this.#waiters = this.#waiters.filter((w) => w !== waiter);
					waiter.resolve();
				}
			}
		}
	}

	waitShown(count: number): Promise<void> {
		if (this.shown.length >= count) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#waiters.push({ count, resolve });
		return promise;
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

describe("r48 approval: drain_cancel landing mid-cut", () => {
	test("F2: a cancel landing mid-cut settles the cut wait and stops cutting the rest", async () => {
		const transport = new GatedCutTransport();
		const timers = new ManualTimers();
		const broker = makeBroker(transport, timers);
		const asked1 = broker.ask(OWNER_DM, "force push main", { origin });
		await transport.waitShown(1);
		const asked2 = broker.ask(OWNER_DM, "delete branch x", { origin });
		await transport.waitShown(2);
		const [card1, card2] = transport.shown;
		if (card1 === undefined || card2 === undefined) throw new Error("cards not shown");
		const key1 = `${OWNER_DM}:${card1}`;
		const key2 = `${OWNER_DM}:${card2}`;
		expect(store.getApproval(key1)?.status).toBe("pending");
		expect(store.getApproval(key2)?.status).toBe("pending");

		// The cut starts and blocks on the first card edit; the cancel lands while it is in flight.
		const cutting = broker.cancelForRestart();
		await transport.cutEntered.promise;
		broker.settleCutWaits();
		transport.cutRelease.resolve();
		await cutting;

		// The first approval was cut, then settled as a timeout by the cancel: its wait ends at once, its row is
		// expired, and its card ends on the timeout line, not the restart-cancelled text.
		expect(await asked1).toBe("timeout");
		expect(store.getApproval(key1)?.status).toBe("expired");
		expect(editsOf(transport, card1).some((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toBe(true);
		expect(editsOf(transport, card1).at(-1)?.content ?? "").toContain("시간 초과");

		// The second approval was never cut: its card keeps its buttons, its row stays pending, and its wait stays
		// open instead of parking 30 minutes on a buttonless restart card.
		expect(editsOf(transport, card2).filter((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toEqual([]);
		expect(store.getApproval(key2)?.status).toBe("pending");
		// sleep-ok: the wait is still parked; the race only bounds a failure.
		expect(await Promise.race([asked2.then(() => "settled"), Bun.sleep(100).then(() => "parked")])).toBe("parked");
		// It can still settle normally afterwards (its timer, or an owner answer).
		timers.fireAll();
		expect(await asked2).toBe("timeout");
	});
});
