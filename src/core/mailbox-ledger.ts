import { untagCursor } from "../omp/agy-fallback-parts";
import type { OmpSessionDriver, OmpTurnUsage } from "../omp/driver";
import {
	chargedCursorKey,
	EntryNotFoundError,
	formatChargedCursor,
	ledgerDay,
	parseChargedCursor,
	type SubAgentCostCache,
	sessionWindowCost,
	subAgentWindowCost,
	type WindowCost,
} from "../turn/cost-cap";
import { mainModelUsageCost } from "../turn/main-model-usage";
import type { ActiveTurn, MailboxDeps } from "./mailbox-types";

/** In-window sub-agent spend from a known session file, without asking the driver; 0 when the file is unknown. */
async function subAgentSpend(
	deps: MailboxDeps,
	opRef: string,
	input: { file: string | undefined; from: number; to: number; cache?: SubAgentCostCache },
): Promise<Omit<WindowCost, "lastEntryId">> {
	const onReadError = (file: string, error: unknown): void =>
		deps.log.warn("usage_daily_failed", { origin: deps.originKey, opRef, file, error: String(error) });
	if (input.file === undefined) return { cost: 0, calls: 0, byDay: [] };
	try {
		return await subAgentWindowCost({
			sessionFile: input.file,
			from: input.from,
			to: input.to,
			timezone: deps.timezone,
			cache: input.cache,
			onReadError,
		});
	} catch (error) {
		onReadError(input.file, error);
		return { cost: 0, calls: 0, byDay: [] };
	}
}

/** Priced spend of a running turn: its live total plus the file re-reads (sub-agent + `model_usage`). */
export function liveTurnCost(turn: ActiveTurn): number {
	return turn.costUsd + turn.subAgentUsd + turn.mainModelUsageUsd;
}

/**
 * Adds the finished turn's priced cost (its own session after the `charged:` cursor or start cursor plus in-window
 * sub-agent transcripts) to `usage_daily`. When the session file cannot be read the fallback is the turn's live
 * `costUsd` plus the sub-agent transcripts re-read from the cached session file when it is known (separate files,
 * bounded by the charged cursor's per-transcript record counts, so they cannot double-count the uncharged main
 * window); with no known file the sub-agent part is dropped and the miss is logged as `usage_daily_failed`.
 * A missing `sessionFile` (no session yet) is not error: there is no transcript to read and nothing was spent.
 * `wedged`: the child is being stopped as unresponsive, so its state is not asked again (another RPC timeout);
 * the live total is charged plus the sub-agent transcripts and the main session file's in-window `model_usage`
 * re-read from the cached file when known, and the cursor is still deleted.
 * `usage`: the final's own report from a driver without a session file (agy) — its calls are counted at cost 0 and
 * its tokens logged.
 */
export async function recordDailyCost(
	deps: MailboxDeps,
	driver: OmpSessionDriver,
	turn: ActiveTurn,
	wedged = false,
	usage?: OmpTurnUsage,
): Promise<void> {
	if (turn.costRecorded) return;
	turn.costRecorded = true;
	const { originKey, log } = deps;
	if (usage !== undefined) {
		addDailyUsage(deps, turn.opRef, 0, usage.calls);
		log.info("agy_usage", { origin: originKey, opRef: turn.opRef, ...usage });
		return;
	}
	if (wedged) {
		// The child is being stopped, so its state is not asked again — but the sub-agent transcripts and the
		// main session file are local files: charge their in-window spend too, or the wedged turn drops it for
		// good (no later turn re-charges a closed window). The live own total stays as pinned (mailbox.test.ts
		// AC-4). The main file is re-read fresh rather than trusting the in-memory `turn.mainModelUsageUsd`:
		// the refresh caches the session file on any turn, capped or not, but only after the turn's first
		// file-cost event — a turn wedged before one still has 0 there. The three sources are disjoint
		// (`mainModelUsageCost` excludes assistant messages; the sub-agent transcripts are separate files),
		// and the deleted cursor prevents any later re-charge.
		const sub = await subAgentSpend(deps, turn.opRef, {
			file: turn.subAgentSessionFile,
			from: turn.startedAt,
			to: deps.clock.now(),
			cache: turn.subAgentCache,
		});
		const main = await mainModelUsageCost({
			sessionFile: turn.subAgentSessionFile,
			from: turn.startedAt,
			to: deps.clock.now(),
			timezone: deps.timezone,
		});
		log.info("usage_daily_live", { origin: originKey, opRef: turn.opRef, reason: "child_stopped" });
		// File-derived parts land on their own ledger days (r72 F3); the live total lands on the charge day.
		chargeWindowDays(
			deps,
			turn.opRef,
			[sub.byDay, main.byDay, [{ day: ledgerDay(deps.clock.now(), deps.timezone), cost: turn.costUsd, calls: 1 }]],
			{ key: chargedCursorKey(originKey), value: null },
		);
		return;
	}
	await chargeSessionWindow(deps, {
		driver,
		opRef: turn.opRef,
		fallbackAfterEntryId: turn.entryCursor,
		from: turn.startedAt,
		fallbackCost: turn.costUsd,
		sessionFile: turn.subAgentSessionFile,
		subAgentCache: turn.subAgentCache,
	});
}

/**
 * Writes one `usage_daily` increment and logs `usage_daily_failed` instead of throwing so a ledger failure never
 * blocks an answer or queued work. Returns whether the write succeeded. With `cursor` the increment and the
 * charged-cursor move land in one transaction (`null` deletes it): a cursor write failing after the increment
 * landed would leave a stale cursor behind it, so the next charge counts the same window twice. With `day` the
 * increment lands on that ledger day (a midnight-spanning window's per-day split); otherwise it lands on today.
 */
export function addDailyUsage(
	deps: MailboxDeps,
	opRef: string,
	cost: number,
	calls: number,
	cursor?: { key: string; value: string | null },
	day?: string,
): boolean {
	const { store, originKey, log, clock } = deps;
	try {
		const input = { day: day ?? ledgerDay(clock.now(), deps.timezone), originKey, cost, calls };
		if (cursor === undefined) store.addDailyUsage(input);
		else store.chargeDailyUsage(input, cursor.key, cursor.value);
		return true;
	} catch (error) {
		log.warn("usage_daily_failed", { origin: originKey, opRef, cost, calls, error: String(error) });
		return false;
	}
}

/**
 * Charges day-split parts, earliest first: same-day buckets are summed, and the cursor moves with the first
 * day's write (the local tail) or is deleted with it (the remote window, whose cursor is not a position in the
 * file). A failed day stops the loop: charging a later day ahead of a failed earlier one would double-count it
 * when the next charge retries.
 */
function chargeWindowDays(
	deps: MailboxDeps,
	opRef: string,
	parts: ReadonlyArray<ReadonlyArray<{ day: string; cost: number; calls: number }>>,
	cursor?: { key: string; value: string | null },
): number {
	const merged = new Map<string, { day: string; cost: number; calls: number }>();
	for (const part of parts)
		for (const day of part) {
			const bucket = merged.get(day.day) ?? { day: day.day, cost: 0, calls: 0 };
			bucket.cost += day.cost;
			bucket.calls += day.calls;
			merged.set(day.day, bucket);
		}
	const days = [...merged.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
	for (const [index, day] of days.entries()) {
		if (!addDailyUsage(deps, opRef, day.cost, day.calls, index === 0 ? cursor : undefined, day.day)) return index;
	}
	return days.length;
}

/**
 * Reads the session file from the saved `charged:<originKey>` cursor (when its file matches and its entry id is
 * still in the file) or `fallbackAfterEntryId` (`turn.entryCursor` or pre-compact `leafId`) and adds the cost to
 * `usage_daily`. Advances the cursor only when both reading and `addDailyUsage` succeed and `lastEntryId` exists;
 * clears the cursor only after a fallback charge lands or the cached file re-read confirms the window is empty;
 * when a window-read or `driver.state()` failure leaves nothing read and nothing charged, the cursor is kept so
 * the next charge retries the window from it instead of losing the spend behind it. A window read that fails
 * because the cursor entry is gone re-reads the file timestamp-windowed in the fallback (r72 F2) instead of
 * charging the live total only. When
 * `driver.state()` succeeds but carries no session file (the agy fallback driver after its omp child exits), the
 * live total and the cached file's spend are charged through the fallback instead of dropped; a turn that never
 * started has neither and still charges nothing. A window straddling
 * midnight charges each day its own spend (`window.byDay`, earliest first): the cursor moves with the first day's
 * write, so a failure there leaves the whole window uncharged for a clean retry, and a later day failing loses only
 * that day's sliver, never double-counts the days already charged. Fallback and wedged charges split by day
 * the same way for timestamped parts (r72 F3); the live total lands on the charge day. A window with no spend
 * still advances the cursor. Usage past the last id-bearing record is settled by the same read (r71 F7): the
 * cursor then carries how many records past that id were settled, so the next charge skips them.
 */
export async function chargeSessionWindow(
	deps: MailboxDeps,
	input: {
		driver: OmpSessionDriver;
		opRef: string;
		fallbackAfterEntryId: string | null;
		from: number;
		fallbackCost?: number;
		/** The turn's cached session file, for the sub-agent read when `driver.state()` fails. */
		sessionFile?: string;
		/** The turn's sub-agent transcript cache: the charge reuses what the live total already read. */
		subAgentCache?: SubAgentCostCache;
	},
): Promise<void> {
	const { store, originKey, log, clock } = deps;
	const key = chargedCursorKey(originKey);
	// A sub-agent transcript the final charge cannot read counts $0: log it as `usage_daily_failed` (like the
	// live path's `turn_subagent_cost_failed`) so the under-charge is visible and auditable.
	const onReadError = (file: string, error: unknown): void =>
		log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, file, error: String(error) });
	// One session-file read, shared by the preferred read and the fallback re-read below.
	const readSession = (
		sessionFile: string,
		afterEntryId: string | null,
		afterEntryOffset: number | undefined,
		chargeTrailing: boolean,
		to: number,
		chargedSubAgent?: ReadonlyMap<string, number>,
	): Promise<WindowCost> =>
		sessionWindowCost({
			sessionFile,
			afterEntryId,
			...(afterEntryOffset === undefined ? {} : { afterEntryOffset }),
			from: input.from,
			to,
			timezone: deps.timezone,
			cache: input.subAgentCache,
			...(chargedSubAgent === undefined ? {} : { chargedSubAgent }),
			onReadError,
			chargeTrailing,
		});
	// The fallback wrapper tags the turn cursor with its side (`fallback:<id>`); the session file holds the bare
	// id, so strip the tag once here for every window read below (including the barrier's pre-compact leaf).
	const fallbackAfterEntryId =
		input.fallbackAfterEntryId === null
			? null
			: (untagCursor(input.fallbackAfterEntryId)?.id ?? input.fallbackAfterEntryId);
	const chargeFallback = async (windowError?: unknown): Promise<void> => {
		// The main window is uncharged, so the sub-agent transcripts (separate files, windowed by timestamp)
		// cannot double-count it: charge their in-window spend too when the file is known.
		const sub = await subAgentSpend(deps, input.opRef, {
			file: file ?? input.sessionFile,
			from: input.from,
			to: clock.now(),
			cache: input.subAgentCache,
		});
		const liveCost = (input.fallbackCost ?? 0) + sub.cost;
		// The file re-read, when one is possible: when driver.state() failed but the turn's session file is
		// cached, the durable record may hold priced model_usage the live total never accrued (compaction,
		// extension calls, a message whose message_end never arrived): prefer the file when it records more,
		// keep the live total when the file lags it (rotation, flush lag). When the window read itself failed
		// because the cursor entry is gone (compaction rewrote the file, the session rotated), the
		// driver-reported file is still readable: re-read it timestamp-windowed instead of charging
		// live-only (r72 F2). The cursor is still deleted either way — the next turn's entryCursor bounds
		// its window, so no double-count.
		const rereadFile =
			windowError instanceof EntryNotFoundError ? file : file === undefined ? input.sessionFile : undefined;
		if (rereadFile !== undefined) {
			// The charged cursor is the settled frontier (r74 F1): re-read from its entry, not the turn's cursor.
			const stored = parseChargedCursor(store.getCursor(key));
			const savedStart = stored !== undefined && stored.sessionFile === rereadFile ? stored : undefined;
			const fallbackStart = windowError instanceof EntryNotFoundError ? null : fallbackAfterEntryId;
			// The saved sub-agent marks skip records an earlier charge already took (r73 C2 F1).
			const storedMarks = new Map((stored?.subAgentCharged ?? []).map(({ file, records }) => [file, records] as const));
			try {
				const window = await (savedStart === undefined
					? readSession(rereadFile, fallbackStart, undefined, false, clock.now(), storedMarks)
					: readSession(rereadFile, savedStart.entryId, savedStart.endOffset, false, clock.now(), storedMarks).catch(
							(error: unknown) =>
								error instanceof EntryNotFoundError
									? readSession(rereadFile, fallbackStart, undefined, false, clock.now(), storedMarks)
									: Promise.reject(error),
						));
				const cost = Math.max(window.cost, liveCost);
				// Calls follow the same winner as cost: the file's main-session calls are not dropped just
				// because the live total is larger (the window already includes the sub-agent transcripts).
				const calls = window.cost >= liveCost ? window.calls : Math.max(window.calls, 1 + sub.calls);
				if (input.fallbackCost === undefined && cost === 0) store.deleteCursor(key);
				else if (window.cost >= liveCost && window.byDay.length > 0)
					// The file's own day split (r72 F3): the cursor moves with the first day's write.
					chargeWindowDays(deps, input.opRef, [window.byDay], { key, value: null });
				else addDailyUsage(deps, input.opRef, cost, calls, { key, value: null });
				return;
			} catch (error) {
				onReadError(rereadFile, error);
			}
		}
		if (input.fallbackCost === undefined && sub.cost === 0) {
			// Nothing was read and nothing was charged (no live total, no cached file, no sub-agent
			// spend): keep the cursor so the next charge retries the window from it. Deleting here
			// mistook "could not read" for "empty window" and lost the spend behind the cursor for
			// good — the next charge starts past it. Only a landed charge deletes the cursor.
			return;
		}
		// The sub-agent part lands on its own ledger days (r72 F3); the live total lands on the charge day.
		chargeWindowDays(
			deps,
			input.opRef,
			[sub.byDay, [{ day: ledgerDay(clock.now(), deps.timezone), cost: input.fallbackCost ?? 0, calls: 1 }]],
			{ key, value: null },
		);
	};
	let file: string | undefined;
	try {
		file = (await input.driver.state()).sessionFile;
	} catch (error) {
		log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, error: String(error) });
		await chargeFallback();
		return;
	}
	// An empty session file is no session file: normalize so the fallback charge below treats it the same.
	if (file === "") file = undefined;
	if (file === undefined) {
		// `driver.state()` succeeded but carries no session file (the agy fallback driver after its omp child
		// exits): the live total and the cached file's spend still belong in the ledger. A turn that never
		// started has neither, so the early return stays for it.
		if ((input.fallbackCost ?? 0) !== 0 || input.sessionFile !== undefined) await chargeFallback();
		return;
	}
	const to = clock.now();
	const saved = parseChargedCursor(store.getCursor(key));
	const preferred = saved !== undefined && saved.sessionFile === file ? saved : undefined;
	// The saved sub-agent marks ride into the window read, so a timestamp-less record charged by an earlier
	// turn is skipped (r73 C2 F1); a first charge starts from an empty map and establishes the marks.
	const chargedSubAgent = new Map(
		(preferred?.subAgentCharged ?? []).map(({ file, records }) => [file, records] as const),
	);
	// The preferred read settles usage past the last id (`chargeTrailing`, r71 F7): the cursor it advances to
	// already covers that usage. The fallback read (no saved cursor, or the preferred id is gone after a file
	// rewrite) must not: its window starts earlier, so settling there could charge spend an earlier charge
	// already settled. The no-saved-cursor read is the exception — nothing was settled before it, so it settles.
	const readWindow = (
		afterEntryId: string | null,
		afterEntryOffset?: number,
		chargeTrailing = false,
	): Promise<WindowCost> =>
		sessionWindowCost({
			sessionFile: file,
			afterEntryId,
			...(afterEntryOffset === undefined ? {} : { afterEntryOffset }),
			from: input.from,
			to,
			timezone: deps.timezone,
			cache: input.subAgentCache,
			chargedSubAgent,
			onReadError,
			chargeTrailing,
		});
	let window: WindowCost;
	try {
		window =
			preferred === undefined
				? await readWindow(fallbackAfterEntryId, undefined, true)
				: await readWindow(preferred.entryId, preferred.endOffset, true).catch((error: unknown) =>
						error instanceof EntryNotFoundError && preferred.entryId !== fallbackAfterEntryId
							? readWindow(fallbackAfterEntryId)
							: Promise.reject(error),
					);
	} catch (error) {
		log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, file, error: String(error) });
		await chargeFallback(error);
		return;
	}
	// A trailing settle moves the cursor to the file end: the settled records sit `endOffset` past the last id,
	// and the next charge skips them instead of charging them again when a later id covers them. The sub-agent
	// marks ride along, so a timestamp-less record is charged once (r73 C2 F1).
	const cursor =
		window.lastEntryId === undefined
			? undefined
			: { key, value: formatChargedCursor(file, window.lastEntryId, window.endOffset, window.subAgentCharged) };
	if (window.byDay.length === 0) {
		addDailyUsage(deps, input.opRef, 0, 0, cursor);
		return;
	}
	const landed = chargeWindowDays(deps, input.opRef, [window.byDay], cursor);
	if (landed === 0 && preferred === undefined && fallbackAfterEntryId !== null) {
		// The window was read but its charge landed nothing and no cursor existed (r74 F5): park the charged cursor at
		// the failed window's start with a $0 increment, so the retry re-reads it. The entries after it were never charged.
		addDailyUsage(deps, input.opRef, 0, 0, { key, value: formatChargedCursor(file, fallbackAfterEntryId) });
	}
}
