// 7-day availability from the daemon's liveness ledger. Pure: rows and a clock in, a report out; the ledger itself
// (table, writes, reads) is `slo-store.ts` and the recorder the daemon drives is `slo-recorder.ts`.

/** The daemon writes one `alive` row this often (checked on the 15 s sweep). */
export const SLO_TICK_MS = 5 * 60_000;
/** Two consecutive liveness points further apart than this are a coverage gap: three ticks missed. */
export const SLO_GAP_MS = 15 * 60_000;
/** A planned restart (`apply`) excuses gaps this long from its start. */
export const SLO_RESTART_WINDOW_MS = 30 * 60_000;
/** The report spans this many days back from now. */
export const SLO_WINDOW_DAYS = 7;
const WINDOW_MS = SLO_WINDOW_DAYS * 24 * 60 * 60_000;

/** `alive`: a tick; `boot`: a daemon start; `restart`: the start of a planned restart window (`at` = its start). */
export type SloKind = "alive" | "boot" | "restart";

export interface SloRow {
	at: number;
	kind: SloKind;
}

/** Failed turns of the window by cause: provider limit, tool loop, interrupted by a restart, anything else. */
export interface FailedTurnsByCause {
	limit: number;
	loop: number;
	restart: number;
	other: number;
}

export interface SloReport {
	windowDays: number;
	/** Share of the observed span the daemon was up, planned restarts counted as up; null with no ledger rows yet. */
	availabilityPct: number | null;
	/** Coverage gaps outside every planned restart window. */
	unplannedGaps: number;
	/** The longest unplanned downtime, milliseconds. */
	maxGapMs: number;
	/** Daemon starts in the window that followed an earlier recorded run. */
	restarts: number;
	failedTurnsByCause: FailedTurnsByCause;
}

type Span = readonly [number, number];

/** `span` minus the union of `cuts`, as the spans left. */
function subtract(span: Span, cuts: readonly Span[]): Span[] {
	let left: Span[] = [span];
	for (const [from, to] of cuts) {
		left = left.flatMap(([a, b]): Span[] => {
			if (to <= a || from >= b) return [[a, b]];
			const out: Span[] = [];
			if (from > a) out.push([a, from]);
			if (to < b) out.push([to, b]);
			return out;
		});
	}
	return left;
}

/**
 * Availability of the window ending at `now` from the ledger rows (any order, older rows allowed). Downtime is the
 * stretch between liveness points (`alive`, `boot`) more than `SLO_GAP_MS` apart, from one tick after the earlier
 * point, plus the open stretch up to `now`; the part inside a planned restart window is not counted.
 */
export function evaluateSlo(rows: readonly SloRow[], now: number): Omit<SloReport, "failedTurnsByCause"> {
	const start = now - WINDOW_MS;
	const sorted = [...rows].sort((a, b) => a.at - b.at);
	const first = sorted[0];
	if (first === undefined) {
		return { windowDays: SLO_WINDOW_DAYS, availabilityPct: null, unplannedGaps: 0, maxGapMs: 0, restarts: 0 };
	}
	const windows: Span[] = sorted.filter((r) => r.kind === "restart").map((r) => [r.at, r.at + SLO_RESTART_WINDOW_MS]);
	const points = sorted.filter((r) => r.kind !== "restart");
	const observedFrom = Math.max(start, first.at);
	let unplannedMs = 0;
	let unplannedGaps = 0;
	let maxGapMs = 0;
	const addGap = (from: number, to: number): void => {
		const rest = subtract([Math.max(from, observedFrom), Math.min(to, now)], windows).filter(([a, b]) => b > a);
		const ms = rest.reduce((sum, [a, b]) => sum + (b - a), 0);
		if (ms === 0) return;
		unplannedMs += ms;
		unplannedGaps += 1;
		maxGapMs = Math.max(maxGapMs, ms);
	};
	for (let i = 1; i < points.length; i++) {
		const [a, b] = [points[i - 1]?.at ?? 0, points[i]?.at ?? 0];
		if (b - a > SLO_GAP_MS && b > observedFrom) addGap(a + SLO_TICK_MS, b);
	}
	const last = points.at(-1);
	if (last !== undefined && now - last.at > SLO_GAP_MS) addGap(last.at + SLO_TICK_MS, now);
	const observedMs = now - observedFrom;
	const restarts = points.filter((p, i) => p.kind === "boot" && i > 0 && p.at >= start).length;
	const availabilityPct =
		observedMs <= 0 ? 100 : Math.round((1 - Math.min(unplannedMs, observedMs) / observedMs) * 10_000) / 100;
	return { windowDays: SLO_WINDOW_DAYS, availabilityPct, unplannedGaps, maxGapMs, restarts };
}
