import type { DiscordTransport, EditMessageArgs } from "../../src/discord/transport";
import type { ApprovalTimers } from "../../src/safety/approval";
import { hasButtons } from "./bot-home";
import { FakeDiscordTransport } from "./discord-fake-transport";

/** Approval timers the test fires by hand: `fireAll()` runs every armed callback, `delays` records each requested wait. */
export class ManualTimers implements ApprovalTimers {
	readonly callbacks = new Map<number, () => void>();
	readonly delays: number[] = [];
	#next = 1;
	set(fn: () => void, ms = 0): unknown {
		const id = this.#next++;
		this.delays.push(ms);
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

/** Resolves `shown` with the card id once its buttons go up; assign a fresh `shown` to wait for the next card. */
export class CardTransport extends FakeDiscordTransport implements Pick<DiscordTransport, "editMessage"> {
	shown = Promise.withResolvers<string>();
	override async editMessage(args: EditMessageArgs): Promise<void> {
		await super.editMessage(args);
		if (hasButtons(args.components)) this.shown.resolve(args.messageId);
	}
}
