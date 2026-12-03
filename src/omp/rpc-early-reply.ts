import type { Logger } from "../log";
import type { OmpEvent, OmpFinal, OmpState } from "./driver";
import { runFailure, type TurnEnd } from "./rpc-helpers";
import { applySettlementTextRead } from "./rpc-settle";

/** Pending foreground text read after `prompt_result(completed, sessionSettled:false)`. */
export interface EarlyReplyProbe {
	opRef: string;
	cancelled: boolean;
	settled: boolean;
	failed?: TurnEnd;
}

export type EarlyReplyOutcome =
	| { kind: "cancelled" }
	| { kind: "early"; final: OmpFinal }
	| { kind: "settled"; final: OmpFinal }
	| { kind: "failed"; failure: TurnEnd }
	| { kind: "fallback_tail" };

interface TailWait {
	opRef: string;
	silence?: NodeJS.Timeout;
	poll?: NodeJS.Timeout;
}

export interface UnsettledHooks {
	readText: () => Promise<string | null>;
	getState: () => Promise<Pick<OmpState, "settled" | "queuedMessageCount">>;
	isExited: () => boolean;
	isStopped: () => boolean;
	isAdmitted: (opRef: string) => boolean;
	isHoldOpen: () => string | undefined;
	tailWaitMs: number;
	tailPollMs: number;
	startEvent: string;
	endEvent: string;
	retryDelaysMs?: readonly number[];
	wait?: (ms: number) => Promise<void>;
	log?: Logger;
	emitEvent: (event: OmpEvent) => void;
	emitFinal: (opRef: string, final: OmpFinal) => void;
	endTurn: (opRef: string, end: TurnEnd) => void;
}

/**
 * Resolves a foreground reply once `prompt_result` completed while background work remains unsettled (`SA #63`).
 * Non-empty text emits `OmpFinal` immediately so `OriginMailbox` delivers it and drains the queued next prompt;
 * empty foreground text falls back to tail waiting unless the session already settled or failed meanwhile.
 */
export async function settleEarlyForegroundReply(
	probe: EarlyReplyProbe,
	deps: {
		readText: () => Promise<string | null>;
		isExited: () => boolean;
		isStopped: () => boolean;
		retryDelaysMs?: readonly number[];
		wait?: (ms: number) => Promise<void>;
		log?: Logger;
	},
): Promise<EarlyReplyOutcome> {
	const final: OmpFinal = { opRef: probe.opRef, status: "completed", text: "" };
	await applySettlementTextRead(final, {
		opRef: probe.opRef,
		readText: deps.readText,
		isExited: deps.isExited,
		isStopped: () => probe.cancelled || deps.isStopped(),
		retryDelaysMs: deps.retryDelaysMs,
		wait: deps.wait,
		log: deps.log,
	});
	if (probe.cancelled || deps.isStopped()) return { kind: "cancelled" };
	if (final.status === "error") {
		return {
			kind: "failed",
			failure: { status: "error", ...(final.error === undefined ? {} : { error: { message: final.error } }) },
		};
	}
	if (final.text.trim() !== "") {
		if (!probe.settled) final.backgroundPending = true;
		deps.log?.info("early_foreground_reply", {
			opRef: probe.opRef,
			chars: final.text.length,
			backgroundPending: final.backgroundPending === true,
		});
		return { kind: "early", final };
	}
	if (probe.failed !== undefined) return { kind: "failed", failure: probe.failed };
	if (probe.settled) return { kind: "settled", final };
	deps.log?.info("early_foreground_reply_empty", { opRef: probe.opRef });
	return { kind: "fallback_tail" };
}

/** Coordinates unsettled `prompt_result(completed, sessionSettled:false)` waits: early reply probe or tail polling. */
export class UnsettledTurnCoordinator {
	#probe: EarlyReplyProbe | undefined;
	#tail: TailWait | undefined;
	#hooks: UnsettledHooks | undefined;

	get active(): boolean {
		return this.#probe !== undefined || this.#tail !== undefined;
	}

	get probeActive(): boolean {
		return this.#probe !== undefined;
	}

	has(opRef: string): boolean {
		return this.#probe?.opRef === opRef || this.#tail?.opRef === opRef;
	}

	start(opRef: string, earlyEnabled: boolean, hooks: UnsettledHooks): void {
		this.#hooks = hooks;
		if (!earlyEnabled) {
			this.#beginTail(opRef, hooks);
			return;
		}
		const probe: EarlyReplyProbe = { opRef, cancelled: false, settled: false };
		this.#probe = probe;
		void settleEarlyForegroundReply(probe, hooks).then((outcome) => {
			if (this.#probe !== probe || probe.cancelled) return;
			this.#probe = undefined;
			if (outcome.kind === "cancelled") return;
			if (outcome.kind === "early" || outcome.kind === "settled") hooks.emitFinal(probe.opRef, outcome.final);
			else if (outcome.kind === "failed") hooks.endTurn(probe.opRef, outcome.failure);
			else if (hooks.isAdmitted(probe.opRef)) this.#beginTail(probe.opRef, hooks);
		});
	}

	onEvent(event: OmpEvent): void {
		const probe = this.#probe;
		if (probe !== undefined) {
			if (event.type === "session_settled") probe.settled = true;
			else if (event.type === "agent_end") {
				const failure = runFailure(event.messages);
				if (failure !== undefined) probe.failed = failure;
			}
		}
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
		const probe = this.#probe;
		if (probe !== undefined) {
			probe.cancelled = true;
			this.#probe = undefined;
			onDropOp?.(probe.opRef);
		}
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
