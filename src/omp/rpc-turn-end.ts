/** Callers of an accepted abort waiting for the aborted turn's end. */
export class TurnEndWaiters {
	readonly #waiting = new Set<(ended: boolean) => void>();

	get waiting(): boolean {
		return this.#waiting.size > 0;
	}

	/** `true` once the turn ended; `false` when `ms` passed or the child went first. */
	wait(ms: number): Promise<boolean> {
		const done = Promise.withResolvers<boolean>();
		const settle = (ended: boolean): void => {
			clearTimeout(timer);
			this.#waiting.delete(settle);
			done.resolve(ended);
		};
		const timer = setTimeout(settle, ms, false);
		this.#waiting.add(settle);
		return done.promise;
	}

	/** Returns whether anyone was waiting. */
	release(ended: boolean): boolean {
		const waiting = [...this.#waiting];
		for (const settle of waiting) settle(ended);
		return waiting.length > 0;
	}
}
