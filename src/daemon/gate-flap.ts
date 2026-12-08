import { GATE_FLAP_CYCLES, GATE_FLAP_WINDOW_MS } from "./daemon-constants";

/** What a gate closing would do: whether the gate is flapping, and whether this close enters flapping. */
export interface FlapClose {
	flapping: boolean;
	entered: boolean;
	/** Open→close cycles inside the window after this close. */
	cycles: number;
}

/**
 * Per-gate open→close cycle counts for flap detection. The caller records only cycles whose open period freshly
 * notified the owner (a suppressed reopen's close is already quiet), so the count is notification episodes, not
 * raw transitions. A gate that completes `GATE_FLAP_CYCLES` counted cycles inside `GATE_FLAP_WINDOW_MS` is
 * flapping: per-cycle notices stop until a full quiet window passes. State is in-memory only — a restart forgets
 * it, and the first post-restart open still notifies (R1).
 */
export class GateFlapTracker {
	/** Completed open→close cycle times per gate, pruned to the flap window on every read. */
	readonly #cycles = new Map<string, number[]>();
	/** Gates that entered flapping and have not had a full quiet window since. */
	readonly #flapping = new Set<string>();

	/** Whether the gate is flapping now (enough cycles still inside the window). */
	isFlapping(name: string, now: number): boolean {
		return this.#pruned(name, now).length >= GATE_FLAP_CYCLES;
	}

	/**
	 * What a close would do, without recording it: the caller posts the one flapping notice first and records
	 * the cycle only after it posts, so a failed notice retries on the next close.
	 */
	peekClose(name: string, now: number): FlapClose {
		const before = this.#pruned(name, now).length;
		const cycles = before + 1;
		const flapping = cycles >= GATE_FLAP_CYCLES;
		return { flapping, entered: flapping && before < GATE_FLAP_CYCLES, cycles };
	}

	/** Records one completed counted open→close cycle; marks the gate flapping once the window holds enough cycles. */
	noteClose(name: string, now: number): void {
		const cycles = this.#pruned(name, now);
		cycles.push(now);
		this.#cycles.set(name, cycles);
		if (cycles.length >= GATE_FLAP_CYCLES) this.#flapping.add(name);
	}

	/**
	 * Whether a flapping episode just ended: the gate flapped before and has had no cycle for a full window.
	 * A gate that never flapped returns false, so a quiet open that never alerted gets no recovery DM.
	 */
	flapEnded(name: string, now: number): boolean {
		return this.#pruned(name, now).length === 0 && this.#flapping.has(name);
	}

	/** Forgets a gate: an ended flapping episode, or one that stopped being evaluated. */
	forget(name: string): void {
		this.#cycles.delete(name);
		this.#flapping.delete(name);
	}

	/** The gate's cycles still inside the window; an empty result drops the entry. */
	#pruned(name: string, now: number): number[] {
		const cycles = (this.#cycles.get(name) ?? []).filter((at) => now - at < GATE_FLAP_WINDOW_MS);
		if (cycles.length === 0) this.#cycles.delete(name);
		else this.#cycles.set(name, cycles);
		return cycles;
	}
}
