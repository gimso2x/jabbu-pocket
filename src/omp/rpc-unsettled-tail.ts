import type { Logger } from "../log";
import type { OmpEvent, OmpState } from "./driver";
import { runFailure, type TurnEnd } from "./rpc-helpers";

interface TailWait {
	opRef: string;
	silence?: NodeJS.Timeout;
	poll?: NodeJS.Timeout;
}

export interface UnsettledHooks {
	getState: () => Promise<Pick<OmpState, "settled" | "queuedMessageCount">>;
	isStopped: () => boolean;
	isHoldOpen: () => string | undefined;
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

	start(opRef: string, hooks: UnsettledHooks): void {
		this.#hooks = hooks;
		this.#beginTail(opRef, hooks);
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
		this.#armSilence(tail, hooks);
	}

	clear(onDropOp?: (opRef: string) => void): void {
		const tail = this.#tail;
		if (tail !== undefined) {
			this.#tail = undefined;
			clearTimeout(tail.silence);
			clearTimeout(tail.poll);
			this.#hooks?.emitEvent({ type: this.#hooks.endEvent, opRef: tail.opRef });
			onDropOp?.(tail.opRef);
		}
	}

	#beginTail(opRef: string, hooks: UnsettledHooks): void {
		const tail: TailWait = { opRef };
		this.#tail = tail;
		hooks.log?.info("tail_wait_start", { opRef });
		hooks.emitEvent({ type: hooks.startEvent, opRef });
		this.#armSilence(tail, hooks);
		this.#poll(tail, hooks);
	}

	#armSilence(tail: TailWait, hooks: UnsettledHooks): void {
		clearTimeout(tail.silence);
		tail.silence = setTimeout(() => {
			if (this.#tail !== tail) return;
			const openReason = hooks.isHoldOpen();
			if (openReason !== undefined) {
				hooks.log?.info(openReason, { opRef: tail.opRef });
				this.#armSilence(tail, hooks);
				return;
			}
			hooks.log?.warn("tail_wait_timeout", { opRef: tail.opRef, silentMs: hooks.tailWaitMs });
			this.#finishTail(tail, { status: "completed" }, hooks);
		}, hooks.tailWaitMs);
	}

	#poll(tail: TailWait, hooks: UnsettledHooks): void {
		tail.poll = setTimeout(async () => {
			if (this.#tail !== tail || hooks.isStopped()) return;
			try {
				const state = await hooks.getState();
				if (this.#tail !== tail) return;
				if (state.settled && state.queuedMessageCount === 0) {
					hooks.log?.info("tail_wait_settled", { opRef: tail.opRef, by: "get_state" });
					this.#finishTail(tail, { status: "completed" }, hooks);
					return;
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
