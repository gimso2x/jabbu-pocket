import type { DiscordTransport, EditMessageArgs } from "../../src/discord/transport";
import type { ApprovalTimers } from "../../src/safety/approval";
import { hasButtons } from "./bot-home";
import { FakeDiscordTransport } from "./discord-fake-transport";

/**
 * Timers the test fires by hand: `fireAll()` runs every armed callback, `delays` records each requested wait,
 * `armed(ms)` resolves with the id of an armed timer of that delay (now or once one is set), `fire(id)` runs one.
 */
export class ManualTimers implements ApprovalTimers {
	readonly callbacks = new Map<number, () => void>();
	readonly delays: number[] = [];
	readonly #delayOf = new Map<number, number>();
	readonly #waiters: Array<{ ms: number; resolve: (id: number) => void }> = [];
	#next = 1;
	set(fn: () => void, ms = 0): unknown {
		const id = this.#next++;
		this.delays.push(ms);
		this.callbacks.set(id, fn);
		this.#delayOf.set(id, ms);
		const waiter = this.#waiters.findIndex((w) => w.ms === ms);
		if (waiter !== -1) this.#waiters.splice(waiter, 1)[0]?.resolve(id);
		return id;
	}
	clear(handle: unknown): void {
		this.callbacks.delete(handle as number);
	}
	fireAll(): void {
		for (const fn of [...this.callbacks.values()]) fn();
	}
	armed(ms: number): Promise<number> {
		for (const id of this.callbacks.keys()) if (this.#delayOf.get(id) === ms) return Promise.resolve(id);
		const { promise, resolve } = Promise.withResolvers<number>();
		this.#waiters.push({ ms, resolve });
		return promise;
	}
	fire(id: number): void {
		const fn = this.callbacks.get(id);
		if (fn === undefined) throw new Error(`timer ${id} is not armed`);
		this.callbacks.delete(id);
		fn();
	}
}

/** Resolves `shown` with the card id once its buttons go up; assign a fresh `shown` to wait for the next card. */
export class CardTransport extends FakeDiscordTransport implements Pick<DiscordTransport, "editMessage"> {
	shown = Promise.withResolvers<string>();
	override async editMessage(args: EditMessageArgs): Promise<void> {
		await super.editMessage(args);
		if (hasButtons(args.components)) this.shown.resolve(args.messageId);
	}
}
