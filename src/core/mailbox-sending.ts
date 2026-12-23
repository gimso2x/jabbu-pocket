// The send write-ahead of an inbound row: `sending` is recorded right before a prompt or steer, so a send whose outcome
// never reached the ledger (a restart cut, kill -9, a `request_timeout` the child may have read) is parked as
// `uncertain` instead of being sent twice. Missing one input beats running it twice.
import { OmpDriverError, type OmpSessionDriver } from "../omp/driver";
import type { InboundRow } from "../store/db-rows";
import { isAutoFollowupRow, type MailboxDeps, sessionToResume } from "./mailbox-types";
import {
	notifyUncertainMissingNotice,
	notifyUncertainParked,
	parkUncertainNotified,
	UNCERTAIN_REASON_TEXT,
} from "./mailbox-uncertain";
import { tryCloseToolFreeFromFile } from "./tool-free-recovery";

export { UNCERTAIN_REASON_TEXT };

type SendDeps = Pick<MailboxDeps, "store" | "log" | "originKey">;

/** Op ref of a discarded row whose fresh-session first prompt `launchRefusal` refused (`refused:<id>`). */
export const REFUSED_OP_PREFIX = "refused:";

/**
 * `sending` rows of `originKey` (every origin without it) -> tool-free closure if proven, else `uncertain`
 * (`send_interrupted`). `evidence` (boot only) maps a row id to why the session file could not settle it, for the log.
 */
export function parkInterruptedSends(
	store: MailboxDeps["store"],
	log: MailboxDeps["log"],
	originKey?: string,
	evidence?: ReadonlyMap<string, string>,
): void {
	for (const row of store.listInbound({ originKey, state: "sending" })) {
		const origin = store.getOrigin(row.originKey);
		const sessionFile = origin === undefined ? undefined : sessionToResume(origin);
		tryCloseToolFreeFromFile(store, log, row, sessionFile, "boot_sending");
	}
	for (const row of store.parkSending(originKey)) {
		notifyUncertainParked(store, log, row, "send_interrupted");
		const proof = evidence?.get(row.platformMessageId);
		log.warn("inbound_uncertain", {
			origin: row.originKey,
			id: row.platformMessageId,
			reason: "send_interrupted",
			...(proof === undefined ? {} : { proof }),
		});
	}
}

/**
 * Boot recovery of the rows a dead process left half way: a `sending` row still here after the session-file proofs
 * (`settleBootSendingRows`) may have reached its child, so it is parked as `uncertain` (whether or not a cut record
 * names its turn); a launch-refused row left `dispatched` closes without a notice (it was told). `evidence`: see
 * {@link parkInterruptedSends}.
 */
export function settleDeadProcessRows(
	store: MailboxDeps["store"],
	log: MailboxDeps["log"],
	now?: number,
	evidence?: ReadonlyMap<string, string>,
): void {
	parkInterruptedSends(store, log, undefined, evidence);
	for (const row of notifyUncertainMissingNotice(store, log, now ?? Date.now())) {
		log.warn("inbound_uncertain_notice_late", { origin: row.originKey, id: row.platformMessageId });
	}
	for (const row of store.listInbound({ state: "dispatched" })) {
		if (!row.opRef?.startsWith(REFUSED_OP_PREFIX)) continue;
		store.discard(row.platformMessageId);
		log.info("recovery_discarded_refused", { origin: row.originKey, id: row.platformMessageId });
	}
}

/**
 * What the write-ahead says about the row: `claimed` (pending -> sending, send it), `taken` (another writer dispatched it
 * first, send nothing) or `failed` (the write itself failed, so nothing may be sent — the row stays pending).
 */
export type SendClaim = "claimed" | "taken" | "failed";

/** A cursor read that failed: nothing of the row reached the child. `cause` is the driver's error. */
export class EntryCursorError extends Error {}

/** Cursor read before anything is sent; a failure is logged as `event` and thrown as `EntryCursorError`. */
export async function readEntryCursor(
	deps: SendDeps,
	driver: OmpSessionDriver,
	row: InboundRow,
	event: "steer_failed" | "open_turn_cursor_failed",
) {
	try {
		return await driver.leafId();
	} catch (error) {
		// A steer that failed waits for the turn to end; an opening turn is retried on a new child.
		const action = event === "steer_failed" ? { action: "defer" } : {};
		deps.log.warn(event, { origin: deps.originKey, id: row.platformMessageId, ...action, error: String(error) });
		throw new EntryCursorError("entry cursor read failed", { cause: error });
	}
}

/**
 * Drops the rows still waiting behind a refused launch. Owner-written ones are linked to a `queue:` op per thread, so
 * that thread's one notice also ends its ⏳ status and 👀 as cancelled; the lane's own and peer rows stay silent.
 */
export function discardRefusedBacklog(deps: SendDeps, rows: readonly InboundRow[]): void {
	const { store, originKey } = deps;
	const owned = new Map<string, InboundRow[]>();
	for (const row of rows) {
		const id = row.platformMessageId;
		// `lane:` ids are the messages the core itself feeds a lane.
		if (row.peerUserId !== null || row.injected || id.startsWith("lane:") || isAutoFollowupRow(row)) {
			store.discard(id, `${REFUSED_OP_PREFIX}${id}`);
			continue;
		}
		const inThread = owned.get(row.threadRef);
		if (inThread === undefined) owned.set(row.threadRef, [row]);
		else inThread.push(row);
	}
	for (const [threadRef, inThread] of owned) {
		const opRef = `queue:launch_refused:${inThread[0]?.platformMessageId}`;
		for (const row of inThread) store.discard(row.platformMessageId, opRef);
		const text = `🚫 레인이 시작되지 않아 기다리던 메시지 ${inThread.length}개를 전달하지 않고 취소했습니다.`;
		store.recordAnswer({ originKey, opRef, threadRef, parts: [text] });
	}
}

/**
 * The claim and write-ahead in one statement: pending -> sending right before a prompt or steer, only while the row is
 * still pending. The conditional write is the only test a caller needs — a row a drain listed but another writer already
 * took (a nested drain, the drain `#onFinal` runs, another process) comes back `taken` instead of being sent twice, so
 * the drain no longer re-reads each listed row (mailbox.ts `#drain`).
 */
export function beginSend(deps: SendDeps, row: InboundRow, entryCursor: string | null): SendClaim {
	try {
		return deps.store.claimSending(row.platformMessageId, entryCursor) === undefined ? "taken" : "claimed";
	} catch (error) {
		deps.log.warn("send_write_ahead_failed", {
			origin: deps.originKey,
			id: row.platformMessageId,
			error: String(error),
		});
		return "failed";
	}
}

/**
 * `unsent`: nothing reached the child (`not_started`). `timeout_sending`: `request_timeout` after write-ahead; caller
 * stops the driver and runs `settleTimedOutSend`. `parked`: write-ahead settle failed. `failed`: other error.
 */
type FailedSend = "unsent" | "timeout_sending" | "parked" | "failed";

export function settleFailedSend(deps: SendDeps, row: InboundRow, error: unknown): FailedSend {
	const { store, log, originKey } = deps;
	const id = row.platformMessageId;
	if (store.getInbound(id)?.state !== "sending") return "unsent";
	const code = error instanceof OmpDriverError ? error.code : undefined;
	try {
		if (code === "not_started") {
			store.releaseSending(id);
			return "unsent";
		}
		if (code !== "request_timeout") return "failed";
		return "timeout_sending";
	} catch (writeError) {
		// Left `sending`: the next resumePending or restart parks it; it is never sent again.
		log.warn("send_settle_failed", { origin: originKey, id, error: String(writeError) });
		return "parked";
	}
}

/** `request_timeout` 뒤 드라이버를 멈춘 상태에서 세션 저널을 확인해 도구 미호출 실패면 닫고, 아니면 `uncertain`으로 보류한다. */
export function settleTimedOutSend(
	deps: Pick<MailboxDeps, "store" | "log" | "originKey" | "onQuotaError">,
	row: InboundRow,
	error: unknown,
	sessionFile?: string,
	model?: string,
): void {
	const { store, log, originKey } = deps;
	const id = row.platformMessageId;
	const current = store.getInbound(id);
	if (current?.state !== "sending") return;
	const proof = tryCloseToolFreeFromFile(store, log, current, sessionFile, "send_timeout");
	if (proof !== undefined) {
		if (proof.failureKind === "provider_limit") {
			deps.onQuotaError?.({
				originKey,
				threadRef: current.threadRef,
				...(model === undefined ? {} : { model }),
				reason: proof.reason,
			});
		}
		return;
	}
	try {
		parkUncertainNotified(store, log, current, "prompt_timeout");
		log.warn("inbound_uncertain", { origin: originKey, id, reason: "prompt_timeout", error: String(error) });
	} catch (writeError) {
		log.warn("send_settle_failed", { origin: originKey, id, error: String(writeError) });
	}
}
