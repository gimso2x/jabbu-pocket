import { existsSync } from "node:fs";
import { INTERRUPTED_NOTICE } from "../channel/failure-notice";
import type { DriverFactory } from "../core/mailbox";
import { settleBootSendingRows } from "../core/mailbox-boot-proof";
import { settleDeadProcessRows } from "../core/mailbox-sending";
import { AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { markRestartCheck } from "../core/restart-check";
import { readSessionEntriesSince } from "../core/tool-free-recovery";
import { COMMAND_OP_REF, CONTINUE_ID_PREFIX, promptTextOf } from "../core/types";
import { isClosedLaneQuestion } from "../lanes/trigger";
import type { Logger } from "../log";
import { finalAnswerParts, lastAnswerParts } from "../omp/agy-last-answer";
import { closingAnswer } from "../omp/answers";
import type { OmpEntry, OmpSessionDriver } from "../omp/driver";
import type { SessionLeaseCheck } from "../omp/session-lease";
import {
	CONTINUE_NOTICE,
	continuePrompt,
	type RestartCutEntry,
	readRestartCut,
	unansweredToolCalls,
} from "../ops/recovery-restart-cut";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";
import { type CommittedTurn, flushDeadTurnHeads, sweepOrphanTurnHeads } from "../turn/turn-heads";
import { indexLockOf } from "./index-lock";
import { settleBootToolFreeRows } from "./recovery-tool-free";

export const UNKNOWN_NOTICE =
	"[turn failed] unknown_after_restart — 완료 여부를 알 수 없습니다. 이미 끝났을 수 있으니 확인한 뒤 다시 보내 주세요";

export interface RecoveryDeps {
	store: Store;
	driverFactory: DriverFactory;
	log: Logger;
	/** Test seam for the mutation check: which `get_entries.since` value a row is looked up with. Default: its `entry_cursor`. */
	cursorOf?: (row: InboundRow) => string | null | undefined;
	/** Home holding {@link RESTART_CUT_FILE}; absent, no turn is resumed (every unfinished one is interrupted). */
	homeDir?: string;
	now?: () => number;
	/** The daemon's session lease check; absent, no `sending` row is proven never sent (only proven sent); recovery opens the session (and switches a fresh mismatch back) only on a `free` answer, else it reads the file alone. */
	checkSessionLease?: (originKey: string, sessionFile: string) => Promise<SessionLeaseCheck>;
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
	const cutTurnsOf = (): Map<string, RestartCutEntry> =>
		(cutTurns ??= deps.homeDir === undefined ? new Map() : readRestartCut(deps.homeDir, (deps.now ?? Date.now)(), log));
	result.toolFreeClosed = (await settleBootToolFreeRows(deps)) || undefined;
	// After the tool-free closure above, before the park: a `sending` row the session file proves reached its child goes
	// back to `dispatched` (answered or interrupted below), one it proves never did goes back to `pending` once.
	let unproven: Map<string, string>;
	try {
		unproven = await settleBootSendingRows({
			store,
			log,
			...(deps.checkSessionLease === undefined ? {} : { checkSessionLease: deps.checkSessionLease }),
		});
	} catch (error) {
		// A failed proof stage must not block parking the rows or recovering dispatched turns below.
		log.warn("boot_send_proof_failed", { error: String(error) });
		unproven = new Map();
	}
	settleDeadProcessRows(store, log, (deps.now ?? Date.now)(), unproven);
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
		// Set when the lease is not free: the turn is judged from this file, and no second omp opens the session.
		let journal: string | undefined;
		let held = false;
		if (origin) {
			try {
				const { openOriginSession, sessionToResume } = require("../core/mailbox") as typeof import("../core/mailbox");
				const expected = sessionToResume(origin);
				const lease = expected === undefined ? undefined : await deps.checkSessionLease?.(originKey, expected);
				if (lease !== undefined && lease.status !== "free") {
					journal = expected;
					held = lease.status === "held";
					log.warn("recovery_session_not_opened", { origin: originKey, status: lease.status, detail: lease.detail });
				} else {
					driver = deps.driverFactory(originKey, origin.sessionDir);
					await driver.start();
					const check = await openOriginSession(driver, origin, expected, { leaseFree: lease !== undefined });
					if (check.healed === true && check.skipped !== undefined)
						log.info("session_resume_healed", { origin: originKey, expected: check.expected, skipped: check.skipped });
					// Log only: every settled row below already gets its own answer or interrupted notice in the thread.
					if (check.mismatch)
						log.warn("session_resume_mismatch", {
							origin: originKey,
							expected: check.expected,
							actual: check.actual,
							...(check.heal === undefined ? {} : { heal: check.heal }),
						});
				}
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
				let turnEntries: readonly OmpEntry[] | undefined;
				let unknownReason = openError !== undefined ? "open_failed" : "no_cursor_no_file";
				if (cursor && (driver !== undefined || journal !== undefined)) {
					try {
						turnEntries =
							driver !== undefined
								? (await driver.entriesSince(cursor)).entries
								: readSessionEntriesSince(journal ?? "", cursor);
						if (turnEntries !== undefined) parts = finalAnswerParts(turnEntries, promptText, monitor);
						// A turn without an answer yet may still be running in the omp that holds the session: neither cut nor resumable.
						cursorRead = turnEntries !== undefined && !held;
						if (!cursorRead) unknownReason = held ? "session_held" : "session_unreadable";
					} catch (error) {
						log.warn("recovery_cursor_failed", { origin: originKey, id: lead.platformMessageId, error: String(error) });
						unknownReason = "cursor_failed";
					}
				}
				// The durable last-answer file (op_ref-checked) is consulted whenever the cursor path left no answer:
				// a cursor failure of any kind, or entries compacted away after the turn finished.
				if (parts === undefined && origin !== undefined)
					parts = lastAnswerParts(origin.sessionDir, opRef, promptText, monitor);
				const markable =
					!monitor &&
					!COMMAND_OP_REF.test(opRef) &&
					(lane?.status !== "closed" || isClosedLaneQuestion(lead.textRef)) &&
					!isTaskOrigin(originKey); // a leftover task-worker origin is never resumed
				const resumable =
					parts === undefined &&
					cursorRead &&
					markable &&
					!group.some((row) => row.platformMessageId.startsWith(CONTINUE_ID_PREFIX));
				const resumed = resumable ? cutTurnsOf().get(opRef) : undefined;
				const failed = { originKey, opRef, threadRef: lead.threadRef }; // closed as failed: the dialog line, its notice below
				if (parts === undefined && resumed !== undefined) {
					const id = `${CONTINUE_ID_PREFIX}${lead.platformMessageId}`;
					const locks = [...new Set(deps.lockRepos?.(originKey) ?? [])].map(indexLockOf).filter(existsSync);
					const auto = lead.injected && lead.textRef.trimStart().startsWith(AUTO_FOLLOWUP_PREFIX);
					const unanswered = turnEntries === undefined ? undefined : unansweredToolCalls(turnEntries, promptText);
					store.recordContinuation({
						originKey,
						opRef,
						threadRef: lead.threadRef,
						notice: CONTINUE_NOTICE,
						platformMessageId: id,
						textRef: `${auto ? `${AUTO_FOLLOWUP_PREFIX}] ` : ""}${continuePrompt(resumed.approval, locks, unanswered)}`,
						peerUserId: lead.peerUserId,
						injected: lead.injected,
					});
					result.continued += 1;
					log.info("recovery_continued", { origin: originKey, opRef, id });
				} else if (parts === undefined && !cursorRead) {
					// Fate unknowable: no session view and no filed answer, so neither resume nor assert interrupted.
					if (markable) markRestartCheck(store, originKey, opRef); // before the close: a crash in between re-marks
					store.recordTurnFailure({ ...failed, notice: UNKNOWN_NOTICE }, unknownReason);
					result.unknown = (result.unknown ?? 0) + 1;
					log.info("recovery_unknown", { origin: originKey, id: lead.platformMessageId, opRef, reason: unknownReason });
				} else if (parts === undefined) {
					if (markable) markRestartCheck(store, originKey, opRef);
					store.recordTurnFailure({ ...failed, notice: INTERRUPTED_NOTICE }, "interrupted");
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
