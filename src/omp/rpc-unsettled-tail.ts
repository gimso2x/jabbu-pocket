import type { Logger } from "../log";
import { hasWorkLeft, type OmpEvent, type OmpState } from "./driver";
import { runFailure, type TurnEnd } from "./rpc-helpers";

/** Longest a wait or an idle child is kept for work omp still has, counted from the last event or activity. */
export const TAIL_HOLD_MAX_MS = 90 * 60 * 1000;

/** How old the last answered `get_state` may be when the silence cap is judged; older means omp stopped answering. */
export const TAIL_STATE_FRESH_MS = 2 * 60 * 1000;

interface TailWait {
	opRef: string;
	/** The start event went out, so the end event must follow. */
	announced: boolean;
	silence?: NodeJS.Timeout;
	poll?: NodeJS.Timeout;
	/** The last event, or the last time an open question or host tool was seen: the hold cap counts from here. */
	quietSince: number;
	/** Events seen so far: a `get_state` answer that crossed one is out of date. */
	events: number;
	/** The last answered `get_state` and when. */
	read?: { at: number; workLeft: boolean };
}

export interface UnsettledHooks {
	getState: () => Promise<Pick<OmpState, "settled" | "queuedMessageCount" | "idle" | "pendingWork">>;
	isStopped: () => boolean;
	isHoldOpen: () => string | undefined;
	/** Whether work left in omp holds the wait past the silence cap. */
	holdForWork: boolean;
	now: () => number;
	tailWaitMs: number;
	tailPollMs: number;
	startEvent: string;
	endEvent: string;
	log?: Logger;
	emitEvent: (event: OmpEvent) => void;
	endTurn: (opRef: string, end: TurnEnd) => void;
}

/** Coordinates unsettled `prompt_result(completed, sessionSettled:false)` waits: the tail wait polls until the session settles. */
export class UnsettledTurnCoordinator {
	#tail: TailWait | undefined;
	#hooks: UnsettledHooks | undefined;

	get active(): boolean {
		return this.#tail !== undefined;
	}

	has(opRef: string): boolean {
		return this.#tail?.opRef === opRef;
	}

	/**
	 * `announceLater`: the wait runs from now on, but its start event goes out a macrotask later, when the caller of
	 * `prompt()` holds the turn (an event about a turn it does not know yet is dropped). A wait over by then sends neither.
	 */
	start(opRef: string, hooks: UnsettledHooks, announceLater = false): void {
		this.#hooks = hooks;
		this.#beginTail(opRef, hooks, announceLater);
	}

	onEvent(event: OmpEvent): void {
		const tail = this.#tail;
		const hooks = this.#hooks;
		if (tail === undefined || hooks === undefined) return;
		if (event.type === "session_settled") {
			hooks.log?.info("tail_wait_settled", { opRef: tail.opRef, by: "session_settled" });
			this.#finishTail(tail, { status: "completed" }, hooks);
			return;
		}
		const failure = event.type === "agent_end" ? runFailure(event.messages) : undefined;
		if (failure !== undefined) {
			hooks.log?.warn("tail_run_failed", { opRef: tail.opRef, status: failure.status });
			this.#finishTail(tail, failure, hooks);
			return;
		}
		tail.events += 1;
		tail.quietSince = hooks.now();
		this.#armSilence(tail, hooks);
	}

	clear(onDropOp?: (opRef: string) => void): void {
		const tail = this.#tail;
		if (tail !== undefined) {
			this.#tail = undefined;
			clearTimeout(tail.silence);
			clearTimeout(tail.poll);
			if (tail.announced) this.#hooks?.emitEvent({ type: this.#hooks.endEvent, opRef: tail.opRef });
			onDropOp?.(tail.opRef);
		}
	}

	#beginTail(opRef: string, hooks: UnsettledHooks, announceLater: boolean): void {
		const tail: TailWait = { opRef, announced: false, quietSince: hooks.now(), events: 0 };
		this.#tail = tail;
		hooks.log?.info("tail_wait_start", { opRef });
		const announce = (): void => {
			if (this.#tail !== tail) return;
			tail.announced = true;
			hooks.emitEvent({ type: hooks.startEvent, opRef });
		};
		if (announceLater) setImmediate(announce);
		else announce();
		this.#armSilence(tail, hooks);
		this.#poll(tail, hooks);
	}

	/** Judges the wait after `tailWaitMs` of silence, or when the hold cap is reached if that comes first. */
	#armSilence(tail: TailWait, hooks: UnsettledHooks): void {
		clearTimeout(tail.silence);
		const holdLeftMs = tail.quietSince + TAIL_HOLD_MAX_MS - hooks.now();
		tail.silence = setTimeout(
			() => {
				if (this.#tail !== tail) return;
				const openReason = hooks.isHoldOpen();
				if (openReason !== undefined) {
					hooks.log?.info(openReason, { opRef: tail.opRef });
					tail.quietSince = hooks.now();
					this.#armSilence(tail, hooks);
					return;
				}
				const silentMs = hooks.now() - tail.quietSince;
				if (hooks.holdForWork && silentMs < TAIL_HOLD_MAX_MS && this.#workLeft(tail, hooks)) {
					hooks.log?.info("tail_wait_pending", { opRef: tail.opRef, silentMs });
					this.#armSilence(tail, hooks);
					return;
				}
				hooks.log?.warn("tail_wait_timeout", { opRef: tail.opRef, silentMs });
				this.#finishTail(tail, { status: "completed" }, hooks);
			},
			Math.min(hooks.tailWaitMs, Math.max(holdLeftMs, 0)),
		);
	}

	/** By the last state the poll read; one too old means omp stopped answering, so nothing is known to be left. */
	#workLeft(tail: TailWait, hooks: UnsettledHooks): boolean {
		return tail.read?.workLeft === true && hooks.now() - tail.read.at <= TAIL_STATE_FRESH_MS;
	}

	#poll(tail: TailWait, hooks: UnsettledHooks): void {
		tail.poll = setTimeout(async () => {
			if (this.#tail !== tail || hooks.isStopped()) return;
			if (hooks.isHoldOpen() !== undefined) tail.quietSince = hooks.now();
			const { events } = tail;
			try {
				const state = await hooks.getState();
				if (this.#tail !== tail || hooks.isStopped()) return;
				if (tail.events === events) {
					if (state.settled && state.queuedMessageCount === 0) {
						hooks.log?.info("tail_wait_settled", { opRef: tail.opRef, by: "get_state" });
						this.#finishTail(tail, { status: "completed" }, hooks);
						return;
					}
					tail.read = { at: hooks.now(), workLeft: hasWorkLeft(state) };
				}
			} catch (error) {
				hooks.log?.warn("tail_poll_failed", { opRef: tail.opRef, error: String(error) });
			}
			if (this.#tail === tail) this.#poll(tail, hooks);
		}, hooks.tailPollMs);
	}

	#finishTail(tail: TailWait, end: TurnEnd, hooks: UnsettledHooks): void {
		if (this.#tail !== tail) return;
		this.clear();
		hooks.endTurn(tail.opRef, end);
	}
}
