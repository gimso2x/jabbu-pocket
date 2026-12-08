import { existsSync } from "node:fs";
import { type DriverFactory, openOriginSession, sessionToResume } from "../core/mailbox";
import { settleDeadProcessRows } from "../core/mailbox-sending";
import { AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { COMMAND_OP_REF, CONTINUE_ID_PREFIX, promptTextOf } from "../core/types";
import { isClosedLaneQuestion } from "../lanes/trigger";
import type { Logger } from "../log";
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import { finalAnswerParts, lastAnswerParts } from "../omp/agy-last-answer";
import { closingAnswer } from "../omp/answers";
import type { OmpSessionDriver } from "../omp/driver";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";
import { type CommittedTurn, flushDeadTurnHeads, sweepOrphanTurnHeads } from "../turn/turn-heads";
import { taskClosed } from "./daemon-task-resume";
import { indexLockOf } from "./index-lock";
import { type RemoteScopeDeps, reapRemoteScope, sweepRemoteScopes } from "./recovery-remote";
import { CONTINUE_NOTICE, continuePrompt, type RestartCutEntry, readRestartCut } from "./recovery-restart-cut";
import { settleBootToolFreeRows } from "./recovery-tool-free";

export const INTERRUPTED_NOTICE = "[turn failed] interrupted_by_restart — 다시 보내 주세요";
export const UNKNOWN_NOTICE =
	"[turn failed] unknown_after_restart — 완료 여부를 알 수 없습니다. 이미 끝났을 수 있으니 확인한 뒤 다시 보내 주세요";

export {
	CONTINUE_NOTICE,
	CONTINUE_PROMPT,
	continuePrompt,
	RESTART_CUT_FILE,
	RESTART_CUT_MAX_AGE_MS,
	type RestartCut,
	type RestartCutEntry,
	writeRestartCut,
} from "./recovery-restart-cut";

export interface RecoveryDeps extends RemoteScopeDeps {
	store: Store;
	driverFactory: DriverFactory;
	log: Logger;
	/** Test seam for the mutation check: which `get_entries.since` value a row is looked up with. Default: its `entry_cursor`. */
	cursorOf?: (row: InboundRow) => string | null | undefined;
	/** Home holding {@link RESTART_CUT_FILE}; absent, no turn is resumed (every unfinished one is interrupted). */
	homeDir?: string;
	now?: () => number;
	/** Repositories whose `.git/index.lock` a resumed turn of this origin is told about (its cwd). */
	lockRepos?: (originKey: string) => readonly string[];
	/** A dead turn's wiki turn note: the daemon's `recordTurn`; absent = the turn leaves no turn note. */
	recordDeadTurnHeads?: (turn: CommittedTurn) => Promise<void>;
}

export interface RecoveryResult {
	answered: number;
	interrupted: number;
	continued: number; // cut turns resumed with a `cut-<id>` row instead of the interrupted notice
	unknown?: number; // turns whose fate could not be known (no session view, no filed answer)
	toolFreeClosed?: number;
}

/** Startup rule (2): settle dead-process `sending`/`dispatched` rows and resume cut turns without resending prompts. */
export async function recoverDispatched(deps: RecoveryDeps): Promise<RecoveryResult> {
	const { store, log } = deps;
	const result: RecoveryResult = { answered: 0, interrupted: 0, continued: 0 };
	// Read on the first unfinished turn only: a boot with nothing to settle never looks at (or warns about) the file.
	let cutTurns: Map<string, RestartCutEntry> | undefined;
	const cutTurnsOf = (): Map<string, RestartCutEntry> => {
		cutTurns ??= deps.homeDir === undefined ? new Map() : readRestartCut(deps.homeDir, (deps.now ?? Date.now)(), log);
		return cutTurns;
	};
	result.toolFreeClosed = (await settleBootToolFreeRows(deps)) || undefined;
	settleDeadProcessRows(store, log, (deps.now ?? Date.now)());
	// Remote lanes first: a leaked ssh-omp scope must be stopped before any second omp starts on the same host dir.
	await sweepRemoteScopes(deps);
	sweepOrphanTurnHeads({ store, log });
	const byOrigin = new Map<string, Map<string, InboundRow[]>>();
	for (const row of store.listInbound({ state: "dispatched" })) {
		const opRef = row.opRef ?? `row:${row.platformMessageId}`;
		const ops = byOrigin.get(row.originKey) ?? new Map<string, InboundRow[]>();
		ops.set(opRef, [...(ops.get(opRef) ?? []), row]);
		byOrigin.set(row.originKey, ops);
	}
	for (const [originKey, ops] of byOrigin) {
		const origin = store.getOrigin(originKey);
		const lane = store.getLaneByOrigin(originKey);
		let driver: OmpSessionDriver | undefined;
		let openError: unknown;
		if (origin) {
			try {
				// A live remote scope is reaped (or refuses) before a second omp starts on this origin.
				await reapRemoteScope(deps, originKey);
				driver = deps.driverFactory(originKey, origin.sessionDir);
				await driver.start();
				const check = await openOriginSession(driver, origin, sessionToResume(origin));
				// Log only: every settled row below already gets its own answer or interrupted notice in the thread.
				if (check.mismatch)
					log.warn("session_resume_mismatch", { origin: originKey, expected: check.expected, actual: check.actual });
			} catch (error) {
				openError = error;
				log.warn("recovery_open_failed", { origin: originKey, error: String(error) });
				await driver?.stop().catch(() => undefined);
				driver = undefined;
			}
		}
		try {
			for (const [opRef, group] of ops) {
				const lead = group[0];
				if (!lead) continue;
				let parts: string[] | undefined;
				const cursor = (deps.cursorOf ?? ((row) => row.entryCursor))(lead);
				const monitor = originKey.startsWith(MONITOR_ORIGIN_PREFIX);
				const promptText = promptTextOf(lead.textRef);
				let cursorRead = false;
				let unknownReason = openError !== undefined ? "open_failed" : "no_cursor_no_file";
				if (driver && cursor) {
					try {
						parts = finalAnswerParts((await driver.entriesSince(cursor)).entries, promptText, monitor);
						cursorRead = true; // entriesSince succeeded
					} catch (error) {
						log.warn("recovery_cursor_failed", { origin: originKey, id: lead.platformMessageId, error: String(error) });
						unknownReason = "cursor_failed";
					}
				}
				// The durable last-answer file (op_ref-checked) is consulted whenever the cursor path left no answer:
				// a cursor failure of any kind, or entries compacted away after the turn finished. Not on a remote lane
				// (its answer is on the host).
				if (parts === undefined && origin !== undefined && lane?.meta.host === undefined)
					parts = lastAnswerParts(origin.sessionDir, opRef, promptText, monitor);
				const resumable =
					parts === undefined &&
					cursorRead &&
					!monitor &&
					lane?.meta.host === undefined &&
					!COMMAND_OP_REF.test(opRef) &&
					(lane?.status !== "closed" || isClosedLaneQuestion(lead.textRef)) &&
					!taskClosed(store.tasks, originKey) &&
					!group.some((row) => row.platformMessageId.startsWith(CONTINUE_ID_PREFIX));
				const resumed = resumable ? cutTurnsOf().get(opRef) : undefined;
				if (parts === undefined && resumed !== undefined) {
					const id = `${CONTINUE_ID_PREFIX}${lead.platformMessageId}`;
					const locks = [...new Set(deps.lockRepos?.(originKey) ?? [])].map(indexLockOf).filter(existsSync);
					const auto = lead.injected && lead.textRef.trimStart().startsWith(AUTO_FOLLOWUP_PREFIX);
					store.recordContinuation({
						originKey,
						opRef,
						threadRef: lead.threadRef,
						notice: CONTINUE_NOTICE,
						platformMessageId: id,
						textRef: `${auto ? `${AUTO_FOLLOWUP_PREFIX}] ` : ""}${continuePrompt(resumed.approval, locks)}`,
						peerUserId: lead.peerUserId,
						injected: lead.injected,
					});
					result.continued += 1;
					log.info("recovery_continued", { origin: originKey, opRef, id });
				} else if (parts === undefined && !cursorRead) {
					// Fate unknowable: no session view and no filed answer, so neither resume nor assert interrupted.
					store.recordTurnFailure({ originKey, opRef, threadRef: lead.threadRef, notice: UNKNOWN_NOTICE });
					result.unknown = (result.unknown ?? 0) + 1;
					log.info("recovery_unknown", { origin: originKey, id: lead.platformMessageId, opRef, reason: unknownReason });
				} else if (parts === undefined) {
					store.recordTurnFailure({ originKey, opRef, threadRef: lead.threadRef, notice: INTERRUPTED_NOTICE });
					result.interrupted += 1;
					log.info("recovery_interrupted", { origin: originKey, id: lead.platformMessageId, opRef });
				} else {
					// Like the live turn end: what the dead process already sent as interim deliveries is not sent again.
					const answer = monitor
						? { body: parts.join("\n\n"), whole: parts.join("\n\n") }
						: closingAnswer(parts, store.interimBodies(originKey, opRef));
					store.recordAnswer({
						originKey,
						opRef,
						threadRef: lead.threadRef,
						parts: [answer.body],
						answer: answer.whole,
					});
					result.answered += 1;
					log.info("recovery_answered", { origin: originKey, id: lead.platformMessageId, opRef });
				}
				// The dead turn's commits reach the wiki turn notes either way: a resumed turn starts after them,
				// so its own range starts at the resume HEAD and the dead range is disjoint from it. `answered` is
				// false for a resumed turn (its `parts` are undefined by construction).
				const heads = { endedAt: lead.dispatchedAt ?? lead.createdAt, answered: parts !== undefined };
				await flushDeadTurnHeads(deps, originKey, opRef, lead.threadRef, heads);
			}
		} catch (error) {
			// One origin's settle failure must not abort the boot: its rows stay dispatched for the next start.
			log.warn("recovery_origin_failed", { origin: originKey, error: String(error) });
		} finally {
			await driver?.stop().catch(() => undefined);
		}
	}
	return result;
}
