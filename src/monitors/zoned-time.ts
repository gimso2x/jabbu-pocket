// UTC instant of a local wall-clock time in an IANA time zone (used for `at` values written without an offset).
// Split out of `cron.ts`: the resolver below is long enough to push that file over its LOC baseline.
import { wallClock } from "../cron";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export interface ZonedLocal {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	ms: number;
}

/** Minute-truncated wall clock of `ms` in `timezone`, read back as a UTC epoch. */
function wallAsUtc(ms: number, timezone: string): number {
	const w = wallClock(ms, timezone);
	return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
}

/** The zone offset (whole minutes, in ms) in effect at `ms`. */
function offsetAt(ms: number, timezone: string): number {
	return wallAsUtc(ms, timezone) - Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

/**
 * UTC instant of a local wall-clock time in `timezone` (used for `at` values written without an offset). A local
 * time that does not exist (spring-forward gap) resolves forward by the shift, so 02:30 in a 02:00→03:00 gap
 * becomes 03:30; an ambiguous one takes the earlier instant.
 *
 * The old code refined a guess by fixed-point iteration (`guess += wanted - shown`), which has no fixed point
 * inside a gap and converges to either repeated instant for an ambiguous time — the side it lands on depends on
 * the shift size, so 30-minute shifts (Lord Howe) and 24-hour skips (Apia) resolved to the wrong side. This
 * instead probes the offsets in effect around the target, keeps every candidate that round-trips to the wanted
 * wall time, and takes the earliest; with no round-tripping candidate the time is in a gap, and the answer is
 * the pre-transition offset applied to the wanted wall time, i.e. the gap shifted forward by its own length.
 */
export function zonedToUtc(local: ZonedLocal, timezone: string): number {
	const wanted = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
	const tailMs = local.second * 1000 + local.ms;
	const offsets = new Set<number>();
	for (const probe of [wanted - DAY_MS, wanted - DAY_MS / 2, wanted, wanted + DAY_MS / 2, wanted + DAY_MS]) {
		offsets.add(offsetAt(probe, timezone));
	}
	let earliest: number | undefined;
	for (const offset of offsets) {
		const candidate = wanted - offset;
		if (wallAsUtc(candidate, timezone) === wanted && (earliest === undefined || candidate < earliest)) {
			earliest = candidate;
		}
	}
	if (earliest !== undefined) return earliest + tailMs;
	// No instant shows this wall time: it is inside a gap. The earliest candidate (largest offset) still lies
	// before the transition, so the offset in effect there is the pre-transition one — applying it shifts the
	// requested time forward by the gap length.
	const beforeGap = wanted - Math.max(...offsets);
	return wanted - offsetAt(beforeGap, timezone) + tailMs;
}
