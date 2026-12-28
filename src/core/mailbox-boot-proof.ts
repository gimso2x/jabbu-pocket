// Boot recovery of the rows a dead process left in `sending` (I1): the write-ahead said "about to send", nothing said
// whether the child got it. The session file does, when its evidence is complete: the cursor stored with the row is the
// session leaf read right before the send, so what follows that entry is exactly what this send (and nothing earlier)
// put there. No marker is added to the prompt; `uncertain` stays the answer to everything the file cannot settle.
import type { Logger } from "../log";
import { finalAnswerParts } from "../omp/agy-last-answer";
import { alreadySent, closingAnswer } from "../omp/answers";
import type { OmpEntry } from "../omp/driver";
import type { SessionLeaseCheck } from "../omp/session-lease";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";
import { sessionToResume } from "./mailbox-types";
import { isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { readSessionEntriesSince } from "./tool-free-recovery";
import { isTurnEntryFor, isUserInput } from "./turn-entry";
import { composeTurnPrompt, promptTextOf } from "./types";

/** `reached`: the child persisted this send. `not_reached`: proven absent, so it may go once more. `unknown`: park it. */
export type BootSendVerdict = "reached" | "not_reached" | "unknown";

export interface BootSendProof {
	verdict: BootSendVerdict;
	/** A fixed word (never row text) for the log and the `/queue` evidence: why this verdict. */
	reason: string;
}

/** What the file and the process table said about one `sending` row. */
export interface BootSendEvidence {
	/** Entries after the row's cursor; `undefined` = file unreadable, cursor entry absent, or a cut/corrupt line. */
	entries: readonly OmpEntry[] | undefined;
	/** The omp lease on the session file; `undefined` = not asked. */
	lease: SessionLeaseCheck | undefined;
	/** Another `sending` row of the same origin holds the same cursor: which entry is whose cannot be told. */
	sharedCursor: boolean;
}

const unproven = (reason: string): BootSendProof => ({ verdict: "unknown", reason });

/**
 * A `/…` text omp gets as is (context blocks never go in front of it) and may run as a command that leaves no user entry,
 * so a missing entry proves nothing. `/skill:` is not one: omp records it as user input (`isUserInput`).
 */
const isRawCommand = (text: string): boolean =>
	/^\s*\/(?!skill:)/.test(text) && composeTurnPrompt(["-"], text) === text;

/**
 * Whether a `sending` row's input reached the session, from the entries after its cursor.
 *
 * `reached`: the first user entry after the cursor is this row's prompt (a steer's entry follows its cursor directly)
 * and no model or tool message sits between (with one between, the user entry may belong to another turn: `unknown`).
 * `not_reached`: all of — the file read through to its end after the cursor entry, the lease says no other omp process
 * holds it, no user entry at all follows the cursor (a mutated steer text must not read as absent), the text is no omp
 * command that may run without a user entry (`isRawCommand`), and the row was not parked or resent before (`uncertainReason`: the one automatic resend per row, shared with the owner's `/queue retry`).
 * Everything else is `unknown`.
 */
export function proveBootSend(row: InboundRow, evidence: BootSendEvidence): BootSendProof {
	if (row.entryCursor === null || row.entryCursor === "") return unproven("no_cursor");
	if (evidence.sharedCursor) return unproven("shared_cursor");
	const { entries, lease } = evidence;
	if (entries === undefined) return unproven("session_unreadable");
	const prompt = promptTextOf(row.textRef);
	const firstUser = entries.findIndex(isUserInput);
	if (firstUser !== -1) {
		const entry = entries[firstUser];
		if (entry === undefined || !isTurnEntryFor(entry, prompt)) return unproven("other_user_entry");
		const midTurn = entries
			.slice(0, firstUser)
			.some((before) => before.type === "message" && before.message?.role !== "developer");
		return midTurn ? unproven("mid_turn_entry") : { verdict: "reached", reason: "user_entry_found" };
	}
	if (isRawCommand(prompt)) return unproven("omp_command");
	if (lease === undefined) return unproven("lease_not_checked");
	if (lease.status !== "free") return unproven(`lease_${lease.status}`);
	// `free` without a probe (an omp without `session lease`) proves nothing about another holder.
	if (lease.detail !== undefined) return unproven("lease_unprobed");
	if (row.uncertainReason !== null) return unproven("already_resent");
	return { verdict: "not_reached", reason: "no_user_entry_lease_free" };
}

export type BootSendStore = Pick<
	Store,
	| "listInbound"
	| "getOrigin"
	| "markDispatched"
	| "resendSending"
	| "releaseSending"
	| "discard"
	| "listDeliveries"
	| "recordAnswer"
	| "interimBodies"
>;

export interface BootSendDeps {
	store: BootSendStore;
	log: Logger;
	/** The daemon's session lease check; absent, no row is ever proven `not_reached`. */
	checkSessionLease?: (originKey: string, sessionFile: string) => Promise<SessionLeaseCheck>;
	/** Finds a held `!stop` or `!new` cancelling `row` in the same thread; prevents boot resend of a cancelled send. */
	findHeldCancel?: (row: InboundRow) => { kind: "stop" | "new"; opRef: string } | undefined;
}

export interface BootSendSettleResult {
	unproven: Map<string, string>;
	uncertainAnswered: number;
}

/**
 * Extracts completed answer parts strictly belonging to `promptText`'s turn, stopping before any later user input
 * so a subsequent turn's answer is never mixed into an earlier `uncertain` row.
 */
function boundedUncertainAnswer(
	entries: readonly OmpEntry[],
	promptText: string,
	monitor: boolean,
): { parts: string[] | undefined; hasLaterUser: boolean } {
	const promptAt = entries.findIndex((entry) => isTurnEntryFor(entry, promptText));
	if (promptAt === -1) return { parts: undefined, hasLaterUser: false };
	const promptEntry = entries[promptAt];
	if (promptEntry === undefined) return { parts: undefined, hasLaterUser: false };
	const after = entries.slice(promptAt + 1);
	const nextUserAt = after.findIndex(isUserInput);
	const ownTurn = nextUserAt === -1 ? after : after.slice(0, nextUserAt);
	return {
		parts: finalAnswerParts([promptEntry, ...ownTurn], promptText, monitor),
		hasLaterUser: nextUserAt !== -1,
	};
}

function isSteerUncertainReason(reason: InboundRow["uncertainReason"]): boolean {
	return reason === "steer_threw" || reason === "turn_ended_after_steer";
}

function isAlreadyDelivered(store: Pick<Store, "listDeliveries">, row: InboundRow, answerText: string): boolean {
	const existing = store
		.listDeliveries({ originKey: row.originKey })
		.filter((delivery) => delivery.opRef !== `uncertain:${row.platformMessageId}`)
		.map((delivery) => delivery.body);
	return alreadySent(answerText, existing) || alreadySent(redact(answerText), existing);
}

function readEntriesSafe(log: Logger, event: string, row: InboundRow, sessionFile: string): OmpEntry[] | undefined {
	try {
		return readSessionEntriesSince(sessionFile, row.entryCursor);
	} catch (error) {
		log.warn(event, { origin: row.originKey, id: row.platformMessageId, error: String(error) });
		return undefined;
	}
}

/**
 * Reconciles an `uncertain` row against its original session journal strictly from positive receipt evidence
 * (`verdict === "reached"` plus a stop-ended assistant reply within its own turn). Never replays a prompt.
 */
export function trySettleReachedUncertainFromFile(
	store: Pick<Store, "getOrigin" | "listDeliveries" | "discard" | "markDispatched" | "interimBodies" | "recordAnswer">,
	log: Logger,
	row: InboundRow,
	sessionFile: string,
	sharedCursor: boolean,
	stage: "boot" | "post_turn",
): "answered" | "confirmed_duplicate" | undefined {
	const origin = store.getOrigin(row.originKey);
	if (origin === undefined || row.epoch !== origin.epoch) return undefined;
	const entries = readEntriesSafe(log, "uncertain_receipt_probe_failed", row, sessionFile);
	if (entries === undefined) return undefined;
	if (proveBootSend(row, { entries, lease: undefined, sharedCursor }).verdict !== "reached") return undefined;
	const monitor = row.originKey.startsWith(MONITOR_ORIGIN_PREFIX);
	const { parts } = boundedUncertainAnswer(entries, promptTextOf(row.textRef), monitor);
	if (parts === undefined) return undefined;
	const whole = parts.join("\n\n");
	if (isSteerUncertainReason(row.uncertainReason) && !monitor && isAlreadyDelivered(store, row, whole)) {
		store.discard(row.platformMessageId, `confirmed:${row.platformMessageId}`);
		log.info("uncertain_confirmed_duplicate", { stage, origin: row.originKey, id: row.platformMessageId });
		return "confirmed_duplicate";
	}
	const opRef = `row:${row.platformMessageId}`;
	store.markDispatched(row.platformMessageId, { opRef, entryCursor: row.entryCursor });
	const answer = monitor ? { body: whole, whole } : closingAnswer(parts, store.interimBodies(row.originKey, opRef));
	store.recordAnswer({
		originKey: row.originKey,
		opRef,
		threadRef: row.threadRef,
		parts: [answer.body],
		answer: answer.whole,
	});
	log.info("uncertain_receipt_settled", { stage, origin: row.originKey, id: row.platformMessageId });
	return "answered";
}

/**
 * Boot: settles `sending` rows proven by the session file — `reached` -> `dispatched` (answered or interrupted below,
 * never replayed), `not_reached` -> discarded when a held `!stop`/`!new` cancels it, otherwise `pending` once with
 * `boot_resend`. Then reconciles `uncertain` rows that carry positive receipt evidence in their original session file
 * (never replaying them). Returns unproven `sending` reasons and the count of `uncertain` rows answered directly.
 */
export async function settleBootSendingRows(deps: BootSendDeps): Promise<BootSendSettleResult> {
	const { store, log } = deps;
	const left = new Map<string, string>();
	let uncertainAnswered = 0;
	const rows = store.listInbound({ state: "sending" });
	const uncertainRows = store.listInbound({ state: "uncertain" });
	const holders = new Map<string, number>();
	for (const row of [...rows, ...uncertainRows]) {
		if (row.entryCursor === null || row.entryCursor === "") continue;
		const key = `${row.originKey}\n${row.entryCursor}`;
		holders.set(key, (holders.get(key) ?? 0) + 1);
	}
	for (const row of rows) {
		const id = row.platformMessageId;
		try {
			const sharedCursor =
				row.entryCursor !== null &&
				row.entryCursor !== "" &&
				(holders.get(`${row.originKey}\n${row.entryCursor}`) ?? 0) > 1;
			const proof = await proveRow(deps, row, sharedCursor);
			if (proof.verdict === "reached") {
				store.markDispatched(id, { opRef: `row:${id}`, entryCursor: row.entryCursor });
				log.info("boot_send_reached", { origin: row.originKey, id });
				continue;
			}
			if (proof.verdict === "not_reached") {
				const cancel = deps.findHeldCancel?.(row);
				if (cancel !== undefined) {
					store.releaseSending(id);
					store.discard(id, cancel.opRef);
					log.info("boot_send_cancelled", { origin: row.originKey, id, by: cancel.opRef });
					continue;
				}
				store.resendSending(id);
				log.info("boot_send_resend", { origin: row.originKey, id });
				continue;
			}
			left.set(id, proof.reason);
		} catch (error) {
			log.warn("boot_send_settle_failed", { origin: row.originKey, id, error: String(error) });
			left.set(id, "settle_failed");
		}
	}
	for (const row of uncertainRows) {
		const id = row.platformMessageId;
		try {
			if (isTaskOrigin(row.originKey)) continue;
			const origin = store.getOrigin(row.originKey);
			const sessionFile = origin === undefined ? undefined : sessionToResume(origin);
			if (origin === undefined || sessionFile === undefined || row.epoch !== origin.epoch) continue;
			const sharedCursor =
				row.entryCursor !== null &&
				row.entryCursor !== "" &&
				(holders.get(`${row.originKey}\n${row.entryCursor}`) ?? 0) > 1;
			const entries = readEntriesSafe(log, "boot_uncertain_probe_failed", row, sessionFile);
			if (entries === undefined) continue;
			if (proveBootSend(row, { entries, lease: undefined, sharedCursor }).verdict !== "reached") continue;
			const monitor = row.originKey.startsWith(MONITOR_ORIGIN_PREFIX);
			const { parts, hasLaterUser } = boundedUncertainAnswer(entries, promptTextOf(row.textRef), monitor);
			if (parts !== undefined) {
				const duplicate =
					isSteerUncertainReason(row.uncertainReason) && !monitor && isAlreadyDelivered(store, row, parts.join("\n\n"));
				if (hasLaterUser || duplicate) {
					const settled = trySettleReachedUncertainFromFile(store, log, row, sessionFile, sharedCursor, "boot");
					if (settled === "answered") uncertainAnswered += 1;
				} else {
					store.markDispatched(id, { opRef: `row:${id}`, entryCursor: row.entryCursor });
					log.info("boot_uncertain_reached", { origin: row.originKey, id });
				}
				continue;
			}
			if (hasLaterUser || isSteerUncertainReason(row.uncertainReason)) continue;
			if (deps.checkSessionLease !== undefined && sessionFile.endsWith(".jsonl")) {
				let lease: SessionLeaseCheck;
				try {
					lease = await deps.checkSessionLease(row.originKey, sessionFile);
				} catch (error) {
					log.warn("boot_uncertain_probe_failed", { origin: row.originKey, id, error: String(error) });
					continue;
				}
				if (lease.status !== "free") {
					log.info("boot_uncertain_held", { origin: row.originKey, id, status: lease.status });
					continue;
				}
			}
			store.markDispatched(id, { opRef: `row:${id}`, entryCursor: row.entryCursor });
			log.info("boot_uncertain_reached", { origin: row.originKey, id });
		} catch (error) {
			log.warn("boot_uncertain_settle_failed", { origin: row.originKey, id, error: String(error) });
		}
	}
	return { unproven: left, uncertainAnswered };
}

async function proveRow(deps: BootSendDeps, row: InboundRow, sharedCursor: boolean): Promise<BootSendProof> {
	const { store, log } = deps;
	const origin = store.getOrigin(row.originKey);
	const sessionFile = origin === undefined ? undefined : sessionToResume(origin);
	if (sessionFile === undefined) return unproven("no_session_file");
	const readEntries = (): OmpEntry[] | undefined => readEntriesSafe(log, "boot_send_probe_failed", row, sessionFile);
	const entries = readEntries();
	if (entries === undefined) return unproven("session_unreadable");
	const withoutLease = proveBootSend(row, { entries, lease: undefined, sharedCursor });
	// A reached or other-user-entry verdict comes from the file alone; only the no-user-entry path needs the lease.
	if (withoutLease.verdict !== "unknown" || withoutLease.reason !== "lease_not_checked") return withoutLease;
	let lease: SessionLeaseCheck | undefined;
	if (deps.checkSessionLease !== undefined && sessionFile.endsWith(".jsonl")) {
		try {
			lease = await deps.checkSessionLease(row.originKey, sessionFile);
		} catch (error) {
			log.warn("boot_send_probe_failed", { origin: row.originKey, id: row.platformMessageId, error: String(error) });
			lease = { status: "unknown", detail: "check_threw" };
		}
	}
	if (lease?.status === "free" && lease.detail === undefined) {
		// Read after the lease proves no other omp process holds the session: entries read before it can be stale when
		// a writer appended a user entry and released the lease in between (TOCTOU would look like no send).
		const fresh = readEntries();
		if (fresh === undefined) return unproven("session_unreadable");
		return proveBootSend(row, { entries: fresh, lease, sharedCursor });
	}
	return proveBootSend(row, { entries, lease, sharedCursor });
}
