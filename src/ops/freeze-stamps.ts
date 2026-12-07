import { join } from "node:path";
import { readRegularText } from "./stamp";

/**
 * `<home>/unfrozen-at`: ISO instant of the last `clearFreeze`. FROZEN itself is gone by then, so this is how
 * `monitors_stalled` knows the monitors the freeze held back have only just been let go.
 */
export function unfrozenAtPath(homeDir: string): string {
	return join(homeDir, "unfrozen-at");
}

/** `<home>/unfrozen-from`: ISO instant the lifted freeze started — the lower bound of the unfreeze grace. */
export function unfrozenFromPath(homeDir: string): string {
	return join(homeDir, "unfrozen-from");
}

/** ms epoch of an ISO stamp file; `undefined` without a readable stamp. */
const readStamp = (path: string): number | undefined => {
	try {
		const at = Date.parse(readRegularText(path).trim());
		return Number.isNaN(at) ? undefined : at;
	} catch {
		return undefined;
	}
};

/** When the last freeze was lifted (ms epoch); `undefined` without a readable stamp. */
export function readUnfrozenAt(homeDir: string): number | undefined {
	return readStamp(unfrozenAtPath(homeDir));
}

/** When the lifted freeze started (ms epoch); `undefined` without a readable stamp. */
export function readUnfrozenFrom(homeDir: string): number | undefined {
	return readStamp(unfrozenFromPath(homeDir));
}

/**
 * Monotonic age of a freeze lift this process observed (r50 F6). The scheduler polls FROZEN every tick, so a
 * frozen→unfrozen transition it sees is the lift: its age runs on the monotonic clock from then on, and a wall step
 * between the lift and the next tick cannot void the grace. A restart has no in-memory lift and falls back to the
 * `<home>/unfrozen-at` wall stamp.
 */
export class FreezeLiftClock {
	#liftMono: number | undefined;
	#wasFrozen = false;
	readonly #monoNow: () => number;

	constructor(monoNow: (() => number) | undefined = undefined) {
		this.#monoNow = monoNow ?? (() => performance.now());
	}

	/** Call once per tick with the freeze switch's current state; records a lift on frozen→unfrozen. */
	observe(frozen: boolean): void {
		if (this.#wasFrozen && !frozen) this.#liftMono = this.#monoNow();
		this.#wasFrozen = frozen;
	}

	/**
	 * Age of the observed lift in ms; the wall stamp's age when this process observed no lift (a restart), and
	 * `Number.POSITIVE_INFINITY` when neither exists, so the grace never applies without lift evidence.
	 */
	ageMs(unfrozenAt: number | undefined, now: number): number {
		if (this.#liftMono !== undefined) return this.#monoNow() - this.#liftMono;
		return unfrozenAt === undefined ? Number.POSITIVE_INFINITY : now - unfrozenAt;
	}
}
