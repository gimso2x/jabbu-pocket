import type { OmpFinal } from "../omp/driver";
import { RunawayStreamWatch } from "../omp/repetition-guard";
import type { InboundRow } from "../store/db-rows";
import { createSubAgentCostCache } from "../turn/cost-cap";
import { LiveTurn } from "./live-turn";
import { turnPeerOf } from "./mailbox-notices";
import type { ActiveTurn, MailboxDeps, TurnSettledInfo } from "./mailbox-types";
import { createStuckDetector } from "./stuck";

/** The state of a turn at its start: nothing spent, seen or sent yet. */
export function newActiveTurn(
	clock: MailboxDeps["clock"],
	row: InboundRow,
	start: Pick<ActiveTurn, "opRef" | "entryCursor" | "headsBefore">,
): ActiveTurn {
	const { opRef, entryCursor, headsBefore } = start;
	return {
		opRef,
		threadRef: row.threadRef,
		rootId: row.platformMessageId,
		peer: turnPeerOf(row),
		startedAt: clock.now(),
		startedMono: clock.monoNow?.() ?? clock.now(),
		firstResponseAt: undefined,
		costUsd: 0,
		subAgentUsd: 0,
		mainModelUsageUsd: 0,
		subAgentCache: createSubAgentCostCache(),
		subAgentSessionFile: undefined,
		costSoftSent: false,
		costStopReason: undefined,
		costRecorded: false,
		entryCursor,
		finalArrived: false,
		completedFinalArrived: false,
		stallCount: 0,
		stallSilentMs: 0,
		stallShown: false,
		stallClearedAt: 0,
		stallEscalated: false,
		tailWaiting: false,
		providerLimitSeen: false,
		stuck: createStuckDetector(),
		repetitionText: new RunawayStreamWatch(),
		repetitionThinking: new RunawayStreamWatch(),
		repetitionAborting: false,
		progress: { tools: 0, recentTools: [], steers: 0, retries: 0 },
		live: new LiveTurn(clock, row.platformMessageId),
		interim: [],
		...(headsBefore === undefined ? {} : { headsBefore }),
		pendingAnswer: undefined,
		capDeferred: new Set(),
		lastInterimDeliveredAt: undefined,
		lastWorkAt: undefined,
	};
}

/** Builds the `onTurnSettled` payload emitted at turn end, preserving empty-answer and cursor metadata (`#468`). */
export function turnSettledInfo(
	originKey: string,
	turn: ActiveTurn,
	final: OmpFinal,
	answerEmpty: boolean | undefined,
	openDialogs: number,
): TurnSettledInfo {
	const error = final.status === "completed" && final.error === undefined ? undefined : (final.error ?? final.status);
	return {
		originKey,
		opRef: turn.opRef,
		text: final.text,
		openDialogs,
		...(error === undefined ? {} : { error }),
		...(answerEmpty === true ? { answerEmpty: true, startedAt: turn.startedAt, entryCursor: turn.entryCursor } : {}),
	};
}
