// The per-method Retry-After blocking the adapters share: a 429 parks its Discord route until
// Retry-After passes, so later callers fail fast instead of hammering the API. The parking log line
// (`discord_rate_limited`) stays with the adapter, whose callback writes it.
import type { AdapterClock } from "./types";

export class RetryAfterGate {
	readonly #until = new Map<string, number>();
	/** The adapter clock the blocks are measured against (a deferred sender reads it for its retry time). */
	readonly clock: AdapterClock;
	readonly #park: (key: string, retryAfterMs: number) => void;

	constructor(options: { clock: AdapterClock; park: (key: string, retryAfterMs: number) => void }) {
		this.clock = options.clock;
		this.#park = options.park;
	}

	isBlocked(key: string): boolean {
		const until = this.#until.get(key);
		const now = this.clock.now();
		if (until !== undefined && now >= until) this.#until.delete(key);
		return until !== undefined && now < until;
	}

	/** When the current block on `key` ends; undefined when it was never blocked. */
	untilOf(key: string): number | undefined {
		return this.#until.get(key);
	}

	/** Parks `key` for `retryAfterMs` (logged via the adapter). A running block is never shortened: in-flight 429s arrive in any order. */
	park(key: string, retryAfterMs: number): void {
		const now = this.clock.now();
		for (const [parked, until] of this.#until) {
			if (now >= until) this.#until.delete(parked);
		}
		const running = this.#until.get(key);
		if (running === undefined || running <= now || now + retryAfterMs > running)
			this.#until.set(key, now + retryAfterMs);
		this.#park(key, retryAfterMs);
	}

	/**
	 * One platform call under the gate. A parked key fails fast with `blocked(remainingMs)`; an error `rateLimited`
	 * recognizes parks the key and rethrows. `blocked` is the platform's own (Discord rethrows its
	 * rate-limited error), so the callers' catch blocks keep their meaning.
	 */
	async call<T>(
		key: string,
		fn: () => Promise<T>,
		blocked: (remainingMs: number) => Error,
		rateLimited: (err: unknown) => number | undefined,
	): Promise<T> {
		if (this.isBlocked(key)) throw blocked((this.untilOf(key) ?? this.clock.now()) - this.clock.now());
		try {
			return await fn();
		} catch (err) {
			const retryAfterMs = rateLimited(err);
			if (retryAfterMs !== undefined) this.park(key, retryAfterMs);
			throw err;
		}
	}
}
