/** One teardown step still waiting to settle, with its elapsed monotonic time in ms. */
export interface PendingTeardown {
	readonly label: string;
	readonly ms: number;
}

/**
 * Tracks in-flight shutdown steps so `stop_timeout` and `stop_forced` can name what kept the daemon alive.
 * Instance-scoped so concurrent daemons (tests) never share entries, and backed by a monotonic clock (I23).
 */
export class TeardownTracker {
	readonly #now: () => number;
	readonly #entries = new Set<{ readonly label: string; readonly since: number }>();

	constructor(now: () => number = () => performance.now()) {
		this.#now = now;
	}

	/** Records pending teardown work; the returned disposer is idempotent. */
	track(label: string): () => void {
		const entry = { label, since: this.#now() };
		this.#entries.add(entry);
		return () => {
			this.#entries.delete(entry);
		};
	}

	/** Pending steps, oldest first, with elapsed ms clamped to non-negative integers. */
	pending(): PendingTeardown[] {
		const now = this.#now();
		return Array.from(this.#entries, (entry) => ({
			label: entry.label,
			ms: Math.max(0, Math.round(now - entry.since)),
		}));
	}
}
