import { join } from "node:path";
import type { LiveView } from "../core/live-turn";
import { ledgerVersion } from "./ledger-version";

/** An idle answer is asked again after this long even when the ledger did not move. */
export const IDLE_RECHECK_MS = 20_000;

type Outcome = { at: number; version: string; error: unknown } | { at: number; version: string; error?: undefined };

const idle = new Map<string, Outcome>();

/**
 * One daemon read for a live subscriber, spared while nothing can have changed. A turn starting writes the ledger first,
 * so an idle answer (no turn, or no daemon) stays true until the ledger is committed to or {@link IDLE_RECHECK_MS} passes;
 * a running turn is always read. The subscriber still reads every tick, but an idle tick costs one `data_version` check
 * instead of one round trip to the daemon.
 */
export async function gatedLive(
	homeDir: string,
	originKey: string,
	read: () => Promise<LiveView | null>,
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
		if ("error" in last && last.error !== undefined) throw last.error;
		return null;
	}
	try {
		const view = await read();
		if (view === null) idle.set(key, { at: now(), version });
		else idle.delete(key);
		return view;
	} catch (error) {
		idle.set(key, { at: now(), version, error });
		throw error;
	}
}
