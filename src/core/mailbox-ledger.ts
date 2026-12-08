import { untagCursor } from "../omp/agy-fallback-parts";
import type { OmpSessionDriver, OmpTurnUsage } from "../omp/driver";
import {
	EntryNotFoundError,
	ledgerDay,
	type SubAgentCostCache,
	sessionWindowCost,
	subAgentWindowCost,
	type WindowCost,
} from "../turn/cost-cap";
import { mainModelUsageCost } from "../turn/main-model-usage";
import { chargedCursorKey, parseChargedCursor } from "./mailbox-helpers";
import { remoteSessionWindowCost } from "./mailbox-ledger-remote";
import type { ActiveTurn, MailboxDeps } from "./mailbox-types";

/** In-window sub-agent spend from a known session file, without asking the driver; 0 when the file is unknown. */
async function subAgentSpend(input: {
	file: string | undefined;
	from: number;
	to: number;
	cache?: SubAgentCostCache;
	onReadError: (file: string, error: unknown) => void;
}): Promise<{ cost: number; calls: number }> {
	if (input.file === undefined) return { cost: 0, calls: 0 };
	try {
		return await subAgentWindowCost({
			sessionFile: input.file,
			from: input.from,
			to: input.to,
			cache: input.cache,
			onReadError: input.onReadError,
		});
	} catch (error) {
		input.onReadError(input.file, error);
		return { cost: 0, calls: 0 };
	}
}

/**
 * Adds the finished turn's priced cost (its own session after the `charged:` cursor or start cursor plus in-window
 * sub-agent transcripts) to `usage_daily`. When the session file cannot be read the fallback is the turn's live
 * `costUsd` plus the sub-agent transcripts re-read from the cached session file when it is known (separate files,
 * windowed by timestamp, so they cannot double-count the uncharged main window); with no known file the sub-agent
 * part is dropped and the miss is logged as `usage_daily_failed`. A missing `sessionFile`
 * (no session yet) is not error: there is no transcript to read and nothing was spent. `wedged`: the child is being
 * stopped as unresponsive, so its state is not asked again (another RPC timeout); the live total is charged plus
 * the sub-agent transcripts and the main session file's in-window `model_usage` re-read from the cached file when
 * known, and the cursor is still deleted.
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
		log.info("agy_usage", {
			origin: originKey,
			opRef: turn.opRef,
			calls: usage.calls,
			input: usage.input,
			cacheRead: usage.cacheRead,
			output: usage.output,
			contextTokens: usage.contextTokens,
			rotated: usage.rotated,
		});
		return;
	}
	if (wedged) {
		// A remote lane's session file is a host path: nothing of it is read here, so its wedged charge is the
		// live total alone, with the cursor deleted.
		if (deps.remoteSessionTarget?.(originKey) !== undefined) {
			log.info("usage_daily_live", { origin: originKey, opRef: turn.opRef, reason: "child_stopped" });
			addDailyUsage(deps, turn.opRef, turn.costUsd, 1, { key: chargedCursorKey(originKey), value: null });
			return;
		}
		// The child is being stopped, so its state is not asked again — but the sub-agent transcripts and the
		// main session file are local files: charge their in-window spend too, or the wedged turn drops it for
		// good (no later turn re-charges a closed window). The live own total stays as pinned (mailbox.test.ts
		// AC-4). The main file is re-read fresh rather than trusting the in-memory `turn.mainModelUsageUsd`:
		// `refreshTurnFileCost` early-returns without a configured cost cap, so that value is 0 on uncapped
		// installs. The three sources are disjoint (`mainModelUsageCost` excludes assistant messages; the
		// sub-agent transcripts are separate files), and the deleted cursor prevents any later re-charge.
		const sub = await subAgentSpend({
			file: turn.subAgentSessionFile,
			from: turn.startedAt,
			to: deps.clock.now(),
			cache: turn.subAgentCache,
			onReadError: (path, error) =>
				log.warn("usage_daily_failed", { origin: originKey, opRef: turn.opRef, file: path, error: String(error) }),
		});
		const main =
			turn.subAgentSessionFile === undefined
				? { cost: 0, calls: 0 }
				: await mainModelUsageCost({
						sessionFile: turn.subAgentSessionFile,
						from: turn.startedAt,
						to: deps.clock.now(),
					});
		log.info("usage_daily_live", { origin: originKey, opRef: turn.opRef, reason: "child_stopped" });
		addDailyUsage(deps, turn.opRef, turn.costUsd + sub.cost + main.cost, 1 + sub.calls + main.calls, {
			key: chargedCursorKey(originKey),
			value: null,
		});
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
 * Charges one window split by ledger day, earliest first: the cursor moves with the first day's write (the local
 * tail) or is deleted with it (the remote window, whose cursor is not a position in the file). A failed day stops
 * the loop: charging a later day ahead of a failed earlier one would double-count it when the next charge retries.
 */
function chargeWindowDays(
	deps: MailboxDeps,
	opRef: string,
	byDay: Array<{ day: string; cost: number; calls: number }>,
	cursor?: { key: string; value: string | null },
): void {
	for (const [index, day] of byDay.entries()) {
		if (!addDailyUsage(deps, opRef, day.cost, day.calls, index === 0 ? cursor : undefined, day.day)) break;
	}
}

/**
 * Reads the session file from the saved `charged:<originKey>` cursor (when its file matches and its entry id is
 * still in the file) or `fallbackAfterEntryId` (`turn.entryCursor` or pre-compact `leafId`) and adds the cost to
 * `usage_daily`. Advances the cursor only when both reading and `addDailyUsage` succeed and `lastEntryId` exists;
 * clears the cursor only after a fallback charge lands or the cached file re-read confirms the window is empty;
 * when a window-read or `driver.state()` failure leaves nothing read and nothing charged, the cursor is kept so
 * the next charge retries the window from it instead of losing the spend behind it. When
 * `driver.state()` succeeds but carries no session file (the agy fallback driver after its omp child exits), the
 * live total and the cached file's spend are charged through the fallback instead of dropped; a turn that never
 * started has neither and still charges nothing. A window straddling
 * midnight charges each day its own spend (`window.byDay`, earliest first): the cursor moves with the first day's
 * write, so a failure there leaves the whole window uncharged for a clean retry, and a later day failing loses only
 * that day's sliver, never double-counts the days already charged. A window with no spend still advances the cursor.
 * When the origin is a remote lane (`deps.remoteSessionTarget`), the window is summed on the host over `[from, to]`
 * instead of the cursor, and the cursor is deleted with the charge so a later local read cannot recount it.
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
	// The fallback wrapper tags the turn cursor with its side (`fallback:<id>`); the session file holds the bare
	// id, so strip the tag once here for every window read below (including the barrier's pre-compact leaf).
	const fallbackAfterEntryId =
		input.fallbackAfterEntryId === null
			? null
			: (untagCursor(input.fallbackAfterEntryId)?.id ?? input.fallbackAfterEntryId);
	const chargeFallback = async (): Promise<void> => {
		// The main window is uncharged, so the sub-agent transcripts (separate files, windowed by timestamp)
		// cannot double-count it: charge their in-window spend too when the file is known.
		const sub = await subAgentSpend({
			file: file ?? input.sessionFile,
			from: input.from,
			to: clock.now(),
			cache: input.subAgentCache,
			onReadError: (path, error) =>
				log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, file: path, error: String(error) }),
		});
		const liveCost = (input.fallbackCost ?? 0) + sub.cost;
		// When driver.state() failed but the turn's session file is cached, the durable record may hold priced
		// model_usage the live total never accrued (compaction, extension calls, a message whose message_end
		// never arrived): prefer the file when it records more, keep the live total when the file lags it
		// (rotation, flush lag). The cursor is still deleted either way — the next turn's entryCursor bounds
		// its window, so no double-count. When the window read itself failed the file was already tried, so
		// this only runs on the state() failure path (`file === undefined`).
		if (file === undefined && input.sessionFile !== undefined) {
			try {
				const window = await sessionWindowCost({
					sessionFile: input.sessionFile,
					afterEntryId: fallbackAfterEntryId,
					from: input.from,
					to: clock.now(),
					timezone: deps.timezone,
					cache: input.subAgentCache,
					onReadError,
				});
				const cost = Math.max(window.cost, liveCost);
				// Calls follow the same winner as cost: the file's main-session calls are not dropped just
				// because the live total is larger (the window already includes the sub-agent transcripts).
				const calls = window.cost >= liveCost ? window.calls : Math.max(window.calls, 1 + sub.calls);
				if (input.fallbackCost === undefined && cost === 0) store.deleteCursor(key);
				else addDailyUsage(deps, input.opRef, cost, calls, { key, value: null });
				return;
			} catch (error) {
				log.warn("usage_daily_failed", {
					origin: originKey,
					opRef: input.opRef,
					file: input.sessionFile,
					error: String(error),
				});
			}
		}
		try {
			if (input.fallbackCost === undefined && sub.cost === 0) {
				// Nothing was read and nothing was charged (no live total, no cached file, no sub-agent
				// spend): keep the cursor so the next charge retries the window from it. Deleting here
				// mistook "could not read" for "empty window" and lost the spend behind the cursor for
				// good — the next charge starts past it. Only a landed charge deletes the cursor.
				return;
			}
			addDailyUsage(deps, input.opRef, liveCost, 1 + sub.calls, { key, value: null });
		} catch (error) {
			// Nothing was charged, so a stale cursor only re-reads the window next time; never abort the settlement.
			log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, error: String(error) });
		}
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
	const remote = deps.remoteSessionTarget?.(originKey);
	if (remote !== undefined) {
		// The session file is a host path: the window is summed on the host, never read locally. A host failure
		// falls back to the live total (the cached file is never a host path, so its sub-agent re-read is 0).
		let remoteWindow: WindowCost;
		try {
			remoteWindow = await remoteSessionWindowCost(deps, remote, file, input.from, to);
		} catch (error) {
			log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, file, error: String(error) });
			await chargeFallback();
			return;
		}
		if (remoteWindow.byDay.length === 0) {
			addDailyUsage(deps, input.opRef, 0, 0, { key, value: null });
			return;
		}
		chargeWindowDays(deps, input.opRef, remoteWindow.byDay, { key, value: null });
		return;
	}
	const saved = parseChargedCursor(store.getCursor(key));
	const preferred = saved !== undefined && saved.sessionFile === file ? saved.entryId : undefined;
	const readWindow = (afterEntryId: string | null): Promise<WindowCost> =>
		sessionWindowCost({
			sessionFile: file,
			afterEntryId,
			from: input.from,
			to,
			timezone: deps.timezone,
			cache: input.subAgentCache,
			onReadError,
		});
	let window: WindowCost;
	try {
		window =
			preferred === undefined
				? await readWindow(fallbackAfterEntryId)
				: await readWindow(preferred).catch((error: unknown) =>
						error instanceof EntryNotFoundError && preferred !== fallbackAfterEntryId
							? readWindow(fallbackAfterEntryId)
							: Promise.reject(error),
					);
	} catch (error) {
		log.warn("usage_daily_failed", { origin: originKey, opRef: input.opRef, file, error: String(error) });
		await chargeFallback();
		return;
	}
	const cursor = window.lastEntryId === undefined ? undefined : { key, value: `${file}\t${window.lastEntryId}` };
	if (window.byDay.length === 0) {
		addDailyUsage(deps, input.opRef, 0, 0, cursor);
		return;
	}
	chargeWindowDays(deps, input.opRef, window.byDay, cursor);
}
