// The last loss of a chat adapter, kept after Daemon drops it: without a tombstone `status` and the heartbeat stamp
// are byte-identical to the platform being unconfigured, and a fatal gateway close leaves no user-facing trace.
import { errorText, oneLine } from "../channel/text";
import { DiscordGatewayFatalError } from "../discord/transport";

/** A chat adapter the daemon dropped: the loss stays visible after the adapter itself is gone. */
export interface DetachedAdapter {
	platform: string;
	/** ISO instant the adapter was dropped. */
	at: string;
	/** Fatal gateway close code when the loss came from one (e.g. 4004); absent otherwise. */
	code?: number;
	/** One-line loss reason. */
	reason: string;
}

/** One dropped platform adapter, as Daemon keeps it in memory (`at` is `clock.now()`). */
export interface AdapterLoss {
	at: number;
	code?: number;
	reason: string;
}

/** Builds the tombstone for a dropped adapter: a fatal gateway close keeps its code, anything else its one-line reason. */
export function lossOfAdapter(error: unknown, at: number): AdapterLoss {
	return {
		at,
		...(error instanceof DiscordGatewayFatalError ? { code: error.code } : {}),
		reason: oneLine(errorText(error), 120),
	};
}

/** The daemon's tombstones as the `detachedAdapters` field of a status report. */
export function toDetachedAdapters(losses: ReadonlyMap<string, AdapterLoss>): DetachedAdapter[] {
	return [...losses.entries()].map(([platform, loss]) => ({
		platform,
		at: new Date(loss.at).toISOString(),
		...(loss.code === undefined ? {} : { code: loss.code }),
		reason: loss.reason,
	}));
}
