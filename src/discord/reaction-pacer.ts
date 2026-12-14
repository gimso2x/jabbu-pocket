// Paces reaction requests per Discord bucket (the destination channel): calls of one key run one at a time, and a key
// whose last answer said `remaining: 0` is waited out (up to `MAX_WAIT_MS`) instead of being refused. Errors pass through.
import type { AdapterClock } from "../channel/types";
import type { RateLimitInfo } from "./transport";

/** The longest a reaction waits for its bucket; a longer block is left to the caller's rate-limit path. */
export const REACTION_MAX_WAIT_MS = 5_000;

export class ReactionPacer {
	readonly #tails = new Map<string, Promise<unknown>>();
	readonly #blockedUntil = new Map<string, number>();

	constructor(
		private readonly clock: AdapterClock,
		private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	) {}

	run(key: string, fn: () => Promise<RateLimitInfo | undefined>): Promise<RateLimitInfo | undefined> {
		const task = (this.#tails.get(key) ?? Promise.resolve()).then(async () => {
			const waitMs = (this.#blockedUntil.get(key) ?? 0) - this.clock.now();
			if (waitMs > 0 && waitMs <= REACTION_MAX_WAIT_MS) await this.wait(waitMs);
			const info = await fn();
			const now = this.clock.now();
			for (const [other, until] of this.#blockedUntil) if (until <= now) this.#blockedUntil.delete(other);
			if (info && info.remaining === 0 && info.resetAfterMs) this.#blockedUntil.set(key, now + info.resetAfterMs);
			return info;
		});
		const tail = task.catch(() => undefined);
		this.#tails.set(key, tail);
		void tail.then(() => {
			if (this.#tails.get(key) === tail) this.#tails.delete(key);
		});
		return task;
	}
}
