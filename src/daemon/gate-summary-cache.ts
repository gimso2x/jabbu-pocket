import { join } from "node:path";
import { type Gate, gateOptionsFromConfig } from "../ops/gates";
import { type OpenGateSummary, openGateSummary } from "../ops/status";
import type { DaemonContext } from "./daemon-context";

/** How long a `status` call reuses the last gate evaluation, in monotonic ms; the gate sweep refreshes it too. */
export const GATE_STATUS_CACHE_MS = 60_000;

/** The open gates of one `collectGates` result: the same projection `openGateSummary` serves the `gates` command. */
export function openGatesOf(gates: readonly Gate[]): OpenGateSummary[] {
	return gates.filter((gate) => gate.state === "open").map((gate) => ({ name: gate.name, detail: gate.detail }));
}

/**
 * Open gates with the monotonic stamp of the evaluation that produced them. The gate sweep records its own
 * `collectGates` result after every evaluation — the daemon's live judgement, heartbeat observer and jump-guarded
 * window included — and a `status` call serves that projection while it is younger than `cacheMs` instead of
 * re-running `collectGates` (a SQLite open plus a dozen queries) per call. A call after `cacheMs` collects fresh and
 * becomes the new entry, so the line never lags by more than one window; a sweep that has not judged yet and an
 * evaluation that threw leave nothing to reuse and the next call collects (the pre-cache path).
 */
export class GateSummaryCache {
	readonly #collect: (now: number) => OpenGateSummary[];
	readonly #mono: () => number;
	readonly #cacheMs: number;
	#latest: { gates: OpenGateSummary[]; mono: number } | undefined;

	constructor(collect: (now: number) => OpenGateSummary[], mono: () => number, cacheMs = GATE_STATUS_CACHE_MS) {
		this.#collect = collect;
		this.#mono = mono;
		this.#cacheMs = cacheMs;
	}

	/** Records one evaluation (the sweep's `collectGates` result) with its monotonic stamp. */
	record(gates: readonly Gate[]): void {
		this.#latest = { gates: openGatesOf(gates), mono: this.#mono() };
	}

	/** The open gates for a status report at wall `now`: the last evaluation while fresh, else a fresh collect. */
	open(now: number): OpenGateSummary[] {
		const latest = this.#latest;
		if (latest !== undefined && this.#mono() - latest.mono < this.#cacheMs) return [...latest.gates];
		const gates = this.#collect(now);
		this.#latest = { gates, mono: this.#mono() };
		return [...gates];
	}
}

/** The cache over one daemon's home: `openGateSummary` collects (the `gates` command's own projection) on the daemon's monotonic clock. The context comes through a getter because the daemon's field initializer runs before its constructor stores the context. */
export function gateSummaryCacheFor(context: () => DaemonContext, cacheMs = GATE_STATUS_CACHE_MS): GateSummaryCache {
	const collect = (now: number): OpenGateSummary[] => {
		const { config, hostLoad, statfs } = context().options;
		return openGateSummary(join(config.homeDir, "jabbu.db"), now, gateOptionsFromConfig(config), hostLoad, statfs);
	};
	return new GateSummaryCache(collect, () => context().options.monoNow?.() ?? performance.now(), cacheMs);
}
