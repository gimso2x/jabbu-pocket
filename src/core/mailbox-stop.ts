import type { Logger } from "../log";
import { hasWorkLeft, type OmpSessionDriver } from "../omp/driver";
import type { InboundRow } from "../store/db-rows";
import { CUT_TURN_ENDED_TEXT } from "./mailbox-notices";
import { type MailboxDeps, originalIdOf } from "./mailbox-types";
import { parseThreadRef, TOP_LEVEL_TS, threadRefOf } from "./normalize";
import { CONTINUE_ID_PREFIX, type ParsedCommand, parseCommand } from "./types";

/** The raw Discord snowflake inside a plain `<channel>:<snowflake>` id (a resumed `cut-` row by its original id); `undefined` for handoffs, lanes, web ids — and for edited rows, whose `#edit:` time is not a snowflake. */
function snowflakeOf(platformMessageId: string): bigint | undefined {
	const [, flake] = /^(?:cut-)?\d+:(\d+)$/.exec(platformMessageId) ?? [];
	if (flake === undefined) return undefined;
	try {
		return BigInt(flake);
	} catch {
		return undefined;
	}
}

/**
 * Rows whose id carries no Discord snowflake, so `sentAt` can never know when they were sent: web (`w_<hex>:<rowid>`),
 * lane steer/parent (`lane:<name>:…`) and slash commands (`slash:<channel>:<hex>`). Their only time is ingest time
 * (`inbound.created_at`). Discord-derived ids (`<channel>:<snowflake>`, `cut-…`, `#edit:…`, `#handoff`) are excluded:
 * their send time comes from the snowflake, or stays unknown by design — never from ingest time.
 */
function liveOnlyId(platformMessageId: string): boolean {
	return (
		platformMessageId.startsWith("w_") ||
		platformMessageId.startsWith("lane:") ||
		platformMessageId.startsWith("slash:")
	);
}

/**
 * Whether a row was sent after the `!stop` (both send times known and strictly later); unknown times never count as
 * later. A row with no send time but a live-only id falls back to its ingest time (`createdAtOf`), so a web/lane/slash
 * turn is not killed by a stop sent before it. The stop's own time NEVER falls back: a late-read stop's arrival time
 * would make it look fresh and resurrect the #1412 bug — an unknown stop time means the stop applies.
 */
export function sentAfterOf(
	sentAt: MailboxDeps["sentAt"],
	stopId: string,
	createdAtOf?: (platformMessageId: string) => number | undefined,
): (platformMessageId: string) => boolean {
	const stopAt = sentAt?.(stopId);
	const stopFlake = snowflakeOf(stopId);
	return (id) => {
		// Snowflakes order within a millisecond too: comparing truncated ms would call a steer sent in the same
		// millisecond as the stop "not after" and discard it with the stopped turn. Fall back to ms when either
		// side is not a plain Discord id (an edited row is judged by its edit time, as before).
		if (stopFlake !== undefined) {
			const flake = snowflakeOf(id);
			if (flake !== undefined) return flake > stopFlake;
		}
		return (
			stopAt !== undefined &&
			(sentAt?.(id) ?? (liveOnlyId(id) ? createdAtOf?.(id) : undefined) ?? Number.NEGATIVE_INFINITY) > stopAt
		);
	};
}

/**
 * Pending rows a late-read `!stop` cancels: by send time across all pending when the stop's send time is known
 * (a row sent before the stop but recorded after it — a slow attachment download, a drain-held row — still counts),
 * else the rows recorded before the stop. A row a later `!queue retry` asked for again is not one of them.
 */
function earlierPendingIds(
	sentAt: MailboxDeps["sentAt"],
	pendingIds: readonly string[],
	stopId: string,
	createdAtOf?: (platformMessageId: string) => number | undefined,
	watermark?: CancelWatermark,
): Set<string> {
	if (sentAt?.(stopId) === undefined) {
		return new Set(pendingIds.slice(0, Math.max(pendingIds.indexOf(stopId), 0)));
	}
	const askedAfterStop = askedAfterOf(watermark, sentAfterOf(sentAt, stopId, createdAtOf));
	return new Set(pendingIds.filter((id) => id !== stopId && !askedAfterStop(id)));
}

/** What a late-read `!stop` acts on: the rows asked for after it (spared, a running turn's root too) and the earlier pending ids it cancels. */
export function stopScopeOf(
	sentAt: MailboxDeps["sentAt"],
	pendingIds: readonly string[],
	stopId: string,
	createdAtOf?: (platformMessageId: string) => number | undefined,
	watermark?: CancelWatermark,
): { askedAfterStop: (platformMessageId: string) => boolean; earlier: Set<string> } {
	return {
		askedAfterStop: askedAfterOf(watermark, sentAfterOf(sentAt, stopId, createdAtOf)),
		earlier: earlierPendingIds(sentAt, pendingIds, stopId, createdAtOf, watermark),
	};
}

/** Whether a pending row is an owner `!stop` or `!new` cancel command. */
export function isPendingCancelRow(row: Pick<InboundRow, "peerUserId" | "textRef">): boolean {
	if (row.peerUserId !== null) return false;
	const kind = parseCommand(row.textRef)?.kind;
	return kind === "stop" || kind === "new";
}

/**
 * Where a row was written: its thread, or the conversation's top level (a DM or channel message that is its own root).
 * A row the bot made itself (a lane's follow-up) answers under some message of the conversation and is where that one is.
 */
function placeOf(store: Pick<MailboxDeps["store"], "getInbound">, row: InboundRow): string {
	const id = originalIdOf(row.platformMessageId);
	const ref = parseThreadRef(row.threadRef);
	const own = id.split("#")[0] === row.threadRef;
	return ref !== undefined && (own || (row.injected && store.getInbound(row.threadRef)?.originKey === row.originKey))
		? threadRefOf(ref.channel, TOP_LEVEL_TS)
		: row.threadRef;
}

/** Whether two rows of the same origin belong to the same thread or top-level conversation place. */
export function sameCancelPlace(
	store: Pick<MailboxDeps["store"], "getInbound">,
	a: InboundRow,
	b: InboundRow,
): boolean {
	return a.threadRef === b.threadRef || placeOf(store, a) === placeOf(store, b);
}

/**
 * Returns the first pending owner `!stop`/`!new` row in `pending` that cancels `target`:
 * same thread/place, and `target` falls within its cancel scope (not sent or `!queue retry`'d after the cancel;
 * when send time is unavailable for the cancel row, only rows recorded ahead of it).
 */
export function findPendingCancelFor(
	deps: Pick<MailboxDeps, "store" | "sentAt">,
	target: InboundRow,
	pending: readonly InboundRow[],
	watermark?: CancelWatermark,
): { row: InboundRow; command: ParsedCommand } | undefined {
	let targetIndex = -1;
	let createdAtOf: ((id: string) => number | undefined) | undefined;
	for (let i = 0; i < pending.length; i += 1) {
		const row = pending[i];
		if (row === undefined || row.platformMessageId === target.platformMessageId) continue;
		if (row.peerUserId !== null) continue;
		const command = parseCommand(row.textRef);
		if (command?.kind !== "stop" && command?.kind !== "new") continue;
		if (!sameCancelPlace(deps.store, row, target)) continue;
		const hasTime =
			command.kind === "stop"
				? deps.sentAt?.(row.platformMessageId) !== undefined
				: hasPlatformSendTime(deps.sentAt, row.platformMessageId);
		if (hasTime) {
			createdAtOf ??= (id) =>
				id === target.platformMessageId ? target.createdAt : deps.store.getInbound(id)?.createdAt;
			const askedAfterCancel = askedAfterOf(watermark, sentAfterOf(deps.sentAt, row.platformMessageId, createdAtOf));
			if (askedAfterCancel(target.platformMessageId)) continue;
			return { row, command };
		}
		if (targetIndex === -1) targetIndex = pending.findIndex((p) => p.platformMessageId === target.platformMessageId);
		if (targetIndex !== -1 && targetIndex < i) return { row, command };
	}
	return undefined;
}

/**
 * Aborts the running turn before the caller stops the child: a child whose abort worked still answers what the turn
 * cost, a `wedged` one is not asked. `droppedSteers` = steers the model never saw.
 */
export async function abortForStop(
	driver: OmpSessionDriver,
	turn: { opRef: string },
	log: Logger,
	originKey: string,
): Promise<{ wedged: boolean; droppedSteers: number }> {
	let wedged = false,
		droppedSteers = 0;
	try {
		if (driver.abortAndClearQueue !== undefined) await driver.abortAndClearQueue();
		else {
			const off = driver.onFinal((final) => {
				if (final.opRef === turn.opRef) droppedSteers = final.droppedSteers ?? 0;
			});
			await driver.abort().finally(off);
		}
	} catch (error) {
		wedged = true;
		log.warn("owner_stop_abort_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
	}
	return { wedged, droppedSteers };
}

/** Whether a child with no turn of ours still works, as far as it says; an unreadable state counts as nothing. */
export async function workLeftOf(driver: OmpSessionDriver, log: Logger, originKey: string): Promise<boolean> {
	try {
		return hasWorkLeft(await driver.state());
	} catch (error) {
		log.warn("owner_stop_state_failed", { origin: originKey, error: String(error) });
		return false;
	}
}

/** `/new`'s answer when the running turn was asked for after it (a `/new` read late, by backfill). */
const STALE_NEW_TEXT = "이 새 대화 요청은 지금 작업보다 먼저 보낸 것이라 지금 작업과 대화는 그대로 둡니다.";

/**
 * What a `/new` read late (backfill), or a `!resume`, may not touch, judged like `!stop`: `turnLater` when the running turn's root was
 * sent or retried after the `/new`, and `keep` = such pending rows, which move to the new epoch instead of being discarded.
 */
export function lateNewScope(
	deps: Pick<MailboxDeps, "store" | "originKey" | "sentAt">,
	row: InboundRow,
	turnRootId: string | undefined,
): { turnLater: boolean; keep: Set<string> } {
	// Rows with no send time (web, lane steer, slash) fall back to ingest time, like `!stop` — never the `/new`'s own.
	const createdAtOf = (id: string): number | undefined => deps.store.getInbound(id)?.createdAt;
	const askedAfterNew = askedAfterOf(
		readCancelWatermark(deps.store, deps.originKey),
		sentAfterOf(deps.sentAt, row.platformMessageId, createdAtOf),
	);
	const pending = deps.store.listInbound({ originKey: deps.originKey, state: "pending" });
	return {
		turnLater: turnRootId !== undefined && askedAfterNew(turnRootId),
		keep: new Set(
			pending.map((p) => p.platformMessageId).filter((id) => id !== row.platformMessageId && askedAfterNew(id)),
		),
	};
}

/** A stale `/new` changes nothing but its own row, which is consumed so it is never dispatched again. */
export function settleStaleNew(deps: MailboxDeps, row: InboundRow, opRef: string, threadRef: string): void {
	const { store, originKey } = deps;
	const recovered = store.discardedThreadsOfOp(originKey, opRef).length > 0;
	store.discard(row.platformMessageId, opRef);
	deps.log.info("owner_new_stale", { origin: originKey });
	const text = recovered ? `${CUT_TURN_ENDED_TEXT}${STALE_NEW_TEXT}` : STALE_NEW_TEXT;
	store.recordAnswer({ originKey, opRef, threadRef, parts: [text] });
}

/** `store.newEpoch`, except that the pending rows in `keep` stay pending in the new epoch. `sessionFile` is resumed in it (`!resume`). */
export function newEpochKeeping(
	deps: MailboxDeps,
	sessionDir: string,
	opRef: string,
	keep: Set<string>,
	sessionFile?: string,
): void {
	const { store, originKey } = deps;
	if (keep.size === 0) {
		store.newEpoch(originKey, sessionDir, opRef, sessionFile);
		return;
	}
	for (const pending of store.listInbound({ originKey, state: "pending" })) {
		if (!keep.has(pending.platformMessageId)) store.discard(pending.platformMessageId, opRef);
	}
	store.rotateEpochKeepPending(originKey, sessionDir);
	if (sessionFile !== undefined) store.pinSessionFile(originKey, sessionFile);
}

/** One row the watermark does not cancel although it was sent before it. */
interface CancelExemption {
	/** The row's original id: the exemption covers its `cut-` resume row too, whichever of the two it was given to. */
	id: string;
	/** The `!queue retry` that asked for the row again; absent: the `!stop` itself spared a row the freeze held. */
	retryId?: string;
}

/**
 * Durable pre-admission cancellation watermark recorded by `!stop` / `!new` (`slack_cursors`). `id` and `opRef` are
 * empty when only a `!queue retry` was recorded so far: such a record cancels nothing.
 */
export interface CancelWatermark {
	id: string;
	opRef: string;
	exempt?: CancelExemption[];
}

/** Ledger cursor key holding an origin's latest monotonic `!stop` / `!new` cancellation watermark. */
const cancelWatermarkKey = (originKey: string): string => `cancel:${originKey}`;

/** True when `platformMessageId` carries a platform send timestamp (Discord snowflake or `sentAt` result). */
function hasPlatformSendTime(sentAt: MailboxDeps["sentAt"], platformMessageId: string): boolean {
	return snowflakeOf(platformMessageId) !== undefined || sentAt?.(platformMessageId) !== undefined;
}

/** Reads the persisted cancel watermark for `originKey`; malformed entries degrade to `undefined`. */
export function readCancelWatermark(
	store: Pick<MailboxDeps["store"], "getCursor">,
	originKey: string,
): CancelWatermark | undefined {
	const raw = store.getCursor(cancelWatermarkKey(originKey));
	if (raw === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const { id, opRef, exempt: stored } = parsed as Record<string, unknown>;
		const exempt = exemptionsOf(stored);
		if (typeof id !== "string" || typeof opRef !== "string") return undefined;
		if ((id === "" || opRef === "") && exempt.length === 0) return undefined;
		return { id, opRef, ...(exempt.length === 0 ? {} : { exempt }) };
	} catch {
		return undefined;
	}
}

function exemptionsOf(stored: unknown): CancelExemption[] {
	if (!Array.isArray(stored)) return [];
	return stored.flatMap((entry: unknown): CancelExemption[] => {
		if (typeof entry !== "object" || entry === null) return [];
		const { id, retryId } = entry as Record<string, unknown>;
		if (typeof id !== "string" || id === "") return [];
		// A record written before exemptions were kept by the original id may name the `cut-` row itself.
		return [{ id: originalIdOf(id), ...(typeof retryId === "string" ? { retryId } : {}) }];
	});
}

/** Whether a row was asked for again (`!queue retry`) after the cancel command `sentAfterCancel` compares with. */
function retriedAfter(
	watermark: CancelWatermark | undefined,
	sentAfterCancel: (platformMessageId: string) => boolean,
): (platformMessageId: string) => boolean {
	const ids = new Set(
		(watermark?.exempt ?? [])
			.filter(({ retryId }) => retryId !== undefined && sentAfterCancel(retryId))
			.map(({ id }) => id),
	);
	return (id) => ids.has(originalIdOf(id));
}

/** Whether a row was sent, or asked for again, after the cancel command `sentAfterCancel` compares with. */
function askedAfterOf(
	watermark: CancelWatermark | undefined,
	sentAfterCancel: (platformMessageId: string) => boolean,
): (platformMessageId: string) => boolean {
	const retriedLater = retriedAfter(watermark, sentAfterCancel);
	return (id) => sentAfterCancel(id) || retriedLater(id);
}

const LIVE_STATES: ReadonlySet<string> = new Set(["pending", "sending", "uncertain", "dispatched"]);

/** `!queue retry` (`retryId`) asked for `id` again: no cancel sent before the retry touches that row any more. */
export function exemptRetried(
	deps: Pick<MailboxDeps, "store" | "originKey">,
	id: string,
	retryId: string,
	current: CancelWatermark | undefined,
): CancelWatermark {
	const { store, originKey } = deps;
	const original = originalIdOf(id);
	const live = (rowId: string): boolean => LIVE_STATES.has(store.getInbound(rowId)?.state ?? "");
	const others = (current?.exempt ?? []).filter(
		(entry) => entry.id !== original && (live(entry.id) || live(`${CONTINUE_ID_PREFIX}${entry.id}`)),
	);
	const exempt = [...others, { id: original, retryId }];
	const next = { id: current?.id ?? "", opRef: current?.opRef ?? "", exempt };
	store.setCursor(cancelWatermarkKey(originKey), JSON.stringify(next));
	return next;
}

/**
 * Persists `(cancelId, opRef)` when it has a platform send time and strictly advances past any existing watermark,
 * so a backfilled older `!stop`/`!new` never regresses a newer boundary and live-only commands never block future turns.
 * An advance keeps only the exemptions that outrank it: rows retried after it, and `spared` (the rows it leaves alone).
 */
export function recordCancelWatermark(
	deps: Pick<MailboxDeps, "store" | "originKey" | "sentAt">,
	cancelId: string,
	opRef: string,
	current?: CancelWatermark,
	spared: readonly string[] = [],
): CancelWatermark | undefined {
	if (!hasPlatformSendTime(deps.sentAt, cancelId)) return current;
	const prev = current ?? readCancelWatermark(deps.store, deps.originKey);
	if (prev !== undefined && prev.id !== "" && !sentAfterOf(deps.sentAt, prev.id)(cancelId)) return prev;
	const sentAfterCancel = sentAfterOf(deps.sentAt, cancelId, (id) => deps.store.getInbound(id)?.createdAt);
	const retriedLater = retriedAfter(prev, sentAfterCancel);
	const exempt = [
		...(prev?.exempt ?? []).filter(({ id }) => retriedLater(id)),
		...spared.filter((id) => !retriedLater(id)).map((id) => ({ id: originalIdOf(id) })),
	];
	const next: CancelWatermark = { id: cancelId, opRef, ...(exempt.length === 0 ? {} : { exempt }) };
	deps.store.setCursor(cancelWatermarkKey(deps.originKey), JSON.stringify(next));
	return next;
}

/**
 * True when `platformMessageId` carries a platform send time and was NOT sent strictly after `watermark.id`.
 * Live-only rows without platform send times (`lane:`, `w_`, `slash:`, `monitor:`, `inject`) are never dropped, nor is
 * an exempt row or its `cut-` resume after a restart.
 */
export function isCancelledByWatermark(
	sentAt: MailboxDeps["sentAt"],
	watermark: CancelWatermark | undefined,
	platformMessageId: string,
): boolean {
	if (watermark === undefined || platformMessageId === watermark.id) return false;
	if (!hasPlatformSendTime(sentAt, watermark.id) || !hasPlatformSendTime(sentAt, platformMessageId)) return false;
	const original = originalIdOf(platformMessageId);
	if (watermark.exempt?.some(({ id }) => id === original)) return false;
	return !sentAfterOf(sentAt, watermark.id)(platformMessageId);
}

/** Control commands that remain eligible even when their send time precedes a cancel watermark. */
export function isExemptFromCancelWatermark(text: string): boolean {
	const kind = parseCommand(text)?.kind;
	return kind === "restart" || kind === "status" || kind === "stop" || kind === "new";
}
