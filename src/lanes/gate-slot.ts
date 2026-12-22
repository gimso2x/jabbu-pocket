/** Waits for one of the slot's `limit` places; the returned release is idempotent. */
export type GateSlot = () => Promise<() => void>;

/** `limit` runs at once, in arrival order (default one). */
export function createGateSlot(limit = 1): GateSlot {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async () => {
		if (active >= limit) {
			const turn = Promise.withResolvers<void>();
			waiting.push(turn.resolve);
			await turn.promise;
		} else active += 1;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			if (waiting.length !== 0) waiting.shift()?.();
			else active -= 1;
		};
	};
}
