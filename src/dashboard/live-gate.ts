import { join } from "node:path";
import type { LiveView } from "../core/live-turn";
import { ledgerVersion } from "./ledger-version";

/** An idle answer is asked again after this long even when the ledger did not move. */
export const IDLE_RECHECK_MS = 20_000;

type Outcome = { at: number; version: string };

const idle = new Map<string, Outcome>();

/** One daemon live read: the view, plus whether a turn runs even when the view is empty. */
export interface LiveRead {
	live: LiveView | null;
	running: boolean;
}

/**
 * One daemon read for a live subscriber, spared while nothing can have changed. A turn starting writes the ledger first,
 * so an idle answer (no turn, or no daemon) stays true until the ledger is committed to or {@link IDLE_RECHECK_MS} passes;
 * a running turn is always read — including one with nothing to show yet, whose empty view is never cached, because no
 * ledger write separates it from the turn's first event. The subscriber still reads every tick, but an idle tick costs
 * one `data_version` check instead of one round trip to the daemon. Errors are never cached: a daemon that recovers is
 * read again on the next tick.
 */
export async function gatedLive(
	homeDir: string,
	originKey: string,
	read: () => Promise<LiveRead>,
	now: () => number = Date.now,
): Promise<LiveView | null> {
	const key = `${homeDir}\0${originKey}`;
	const version = ledgerVersion(join(homeDir, "jabbu.db"));
	const last = idle.get(key);
	if (
		last !== undefined &&
		last.version === version &&
		version !== "none" &&
		now() - last.at < IDLE_RECHECK_MS &&
		now() >= last.at
	) {
		return null;
	}
	const { live: view, running } = await read();
	if (view === null && !running) idle.set(key, { at: now(), version });
	else idle.delete(key);
	return view;
}
