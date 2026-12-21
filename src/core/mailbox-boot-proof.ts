// Boot recovery of the rows a dead process left in `sending` (I1): the write-ahead said "about to send", nothing said
// whether the child got it. The session file does, when its evidence is complete: the cursor stored with the row is the
// session leaf read right before the send, so what follows that entry is exactly what this send (and nothing earlier)
// put there. No marker is added to the prompt; `uncertain` stays the answer to everything the file cannot settle.
import type { Logger } from "../log";
import type { OmpEntry } from "../omp/driver";
import type { SessionLeaseCheck } from "../omp/session-lease";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";
import { sessionToResume } from "./mailbox-types";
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

export interface BootSendDeps {
	store: Pick<Store, "listInbound" | "getOrigin" | "markDispatched" | "resendSending">;
	log: Logger;
	/** The daemon's session lease check; absent, no row is ever proven `not_reached`. */
	checkSessionLease?: (originKey: string, sessionFile: string) => Promise<SessionLeaseCheck>;
}

/**
 * Boot: settles the `sending` rows the session file proves — `reached` -> `dispatched` (the dead-turn recovery that
 * follows answers it or posts the interrupted notice, nothing is sent again), `not_reached` -> `pending` with the resend
 * recorded in the same write. Returns the proof reason of every row left `sending`; the caller parks those `uncertain`.
 */
export async function settleBootSendingRows(deps: BootSendDeps): Promise<Map<string, string>> {
	const { store, log } = deps;
	const left = new Map<string, string>();
	const rows = store.listInbound({ state: "sending" });
	const holders = new Map<string, number>();
	for (const row of rows) {
		const key = `${row.originKey}\n${row.entryCursor}`;
		holders.set(key, (holders.get(key) ?? 0) + 1);
	}
	for (const row of rows) {
		const id = row.platformMessageId;
		try {
			const proof = await proveRow(deps, row, (holders.get(`${row.originKey}\n${row.entryCursor}`) ?? 0) > 1);
			if (proof.verdict === "reached") {
				store.markDispatched(id, { opRef: `row:${id}`, entryCursor: row.entryCursor });
				log.info("boot_send_reached", { origin: row.originKey, id });
				continue;
			}
			if (proof.verdict === "not_reached") {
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
	return left;
}

async function proveRow(deps: BootSendDeps, row: InboundRow, sharedCursor: boolean): Promise<BootSendProof> {
	const { store, log } = deps;
	const origin = store.getOrigin(row.originKey);
	const sessionFile = origin === undefined ? undefined : sessionToResume(origin);
	if (sessionFile === undefined) return unproven("no_session_file");
	const readEntries = (): OmpEntry[] | undefined => {
		try {
			return readSessionEntriesSince(sessionFile, row.entryCursor);
		} catch (error) {
			log.warn("boot_send_probe_failed", { origin: row.originKey, id: row.platformMessageId, error: String(error) });
			return undefined;
		}
	};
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
