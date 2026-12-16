// Five-field cron (`minute hour day-of-month month day-of-week`) evaluated in an IANA time zone. The matcher walks
// absolute UTC minutes and compares them with the zone's wall-clock fields (Intl), so a nonexistent spring-forward
// minute never fires and a repeated fall-back minute fires once per distinct UTC instant.

const MINUTE_MS = 60_000;
/** A schedule that never matches (e.g. `0 0 31 2 *`) stops searching after this long. */
const SEARCH_LIMIT_MS = 5 * 366 * 24 * 60 * MINUTE_MS;

export class CronError extends Error {
	override name = "CronError";
}

export interface CronSchedule {
	readonly source: string;
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly daysOfMonth: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	/** 0 = Sunday .. 6 = Saturday (a written 7 is folded onto 0). */
	readonly daysOfWeek: ReadonlySet<number>;
	// The field text starts with `*` (`*`, `*/N`): like Vixie cron, day-of-month and day-of-week are ORed only when
	// neither starts with `*`, otherwise ANDed. The value sets above still apply the step.
	readonly domWild: boolean;
	readonly dowWild: boolean;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface FieldSpec {
	label: string;
	min: number;
	max: number;
	names?: readonly string[];
	/** Value of the first name (month names start at 1). */
	nameBase?: number;
}

function parseValue(token: string, field: FieldSpec): number {
	const named = field.names?.indexOf(token.toLowerCase()) ?? -1;
	if (named !== -1) return named + (field.nameBase ?? 0);
	if (!/^\d+$/.test(token)) throw new CronError(`${field.label}: invalid value "${token}"`);
	return Number(token);
}

function parseField(text: string, field: FieldSpec): { values: Set<number>; wild: boolean } {
	const values = new Set<number>();
	// Vixie cron's DOM_STAR/DOW_STAR: decided by the field's first character, so `*/2` counts as a star field.
	const wild = text.startsWith("*");
	for (const item of text.split(",")) {
		if (item === "") throw new CronError(`${field.label}: empty list item`);
		const [range = "", stepText, extra] = item.split("/");
		if (extra !== undefined) throw new CronError(`${field.label}: invalid step in "${item}"`);
		const step = stepText === undefined ? 1 : Number(stepText);
		if (stepText !== undefined && (!/^\d+$/.test(stepText) || step < 1))
			throw new CronError(`${field.label}: invalid step "${stepText}"`);
		let from: number;
		let to: number;
		if (range === "*") {
			[from, to] = [field.min, field.max];
		} else if (range.includes("-")) {
			const [a = "", b = "", more] = range.split("-");
			if (more !== undefined) throw new CronError(`${field.label}: invalid range "${range}"`);
			[from, to] = [parseValue(a, field), parseValue(b, field)];
			if (from > to) throw new CronError(`${field.label}: range "${range}" runs backwards`);
		} else {
			from = parseValue(range, field);
			// `5/10` means "from 5, every 10" up to the field maximum.
			to = stepText === undefined ? from : field.max;
		}
		// Day-of-week accepts 7 as Sunday; the range check below uses 7 as the ceiling for it.
		if (from < field.min || to > field.max) {
			throw new CronError(`${field.label}: "${item}" is outside ${field.min}-${field.max}`);
		}
		for (let v = from; v <= to; v += step) values.add(v);
	}
	return { values, wild };
}

export function parseCron(source: string): CronSchedule {
	const fields = source.trim().split(/\s+/);
	if (fields.length !== 5)
		throw new CronError(`cron needs 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`);
	const [min, hour, dom, month, dow] = fields as [string, string, string, string, string];
	const minutes = parseField(min, { label: "minute", min: 0, max: 59 });
	const hours = parseField(hour, { label: "hour", min: 0, max: 23 });
	const days = parseField(dom, { label: "day-of-month", min: 1, max: 31 });
	const months = parseField(month, { label: "month", min: 1, max: 12, names: MONTH_NAMES, nameBase: 1 });
	const weekdays = parseField(dow, { label: "day-of-week", min: 0, max: 7, names: DOW_NAMES });
	if (weekdays.values.delete(7)) weekdays.values.add(0);
	return {
		source: fields.join(" "),
		minutes: minutes.values,
		hours: hours.values,
		daysOfMonth: days.values,
		months: months.values,
		daysOfWeek: weekdays.values,
		domWild: days.wild,
		dowWild: weekdays.wild,
	};
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Throws `CronError` for a name Intl does not know. */
export const assertTimezone = (timezone: string): void => {
	formatterFor(timezone);
};

function formatterFor(timezone: string): Intl.DateTimeFormat {
	const cached = formatters.get(timezone);
	if (cached !== undefined) return cached;
	try {
		const formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: timezone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			weekday: "short",
		});
		formatters.set(timezone, formatter);
		return formatter;
	} catch {
		throw new CronError(`unknown time zone "${timezone}"`);
	}
}

export interface WallClock {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	/** 0 = Sunday. */
	weekday: number;
}

export function wallClock(ms: number, timezone: string): WallClock {
	const out: Record<string, string> = {};
	for (const part of formatterFor(timezone).formatToParts(ms)) out[part.type] = part.value;
	return {
		year: Number(out.year),
		month: Number(out.month),
		day: Number(out.day),
		hour: Number(out.hour),
		minute: Number(out.minute),
		weekday: Math.max(0, DOW_NAMES.indexOf((out.weekday ?? "").toLowerCase())),
	};
}

function dayMatches(cron: CronSchedule, w: WallClock): boolean {
	const dom = cron.daysOfMonth.has(w.day);
	const dow = cron.daysOfWeek.has(w.weekday);
	return cron.domWild || cron.dowWild ? dom && dow : dom || dow;
}

/**
 * First matching minute strictly after `afterMs` (a UTC epoch in ms), or `undefined` when none exists within five
 * years. Returned values are always whole UTC minutes.
 */
export function nextFire(cron: CronSchedule, timezone: string, afterMs: number): number | undefined {
	let t = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
	const limit = t + SEARCH_LIMIT_MS;
	while (t < limit) {
		const w = wallClock(t, timezone);
		if (!cron.months.has(w.month) || !dayMatches(cron, w)) {
			// Jump to the next local midnight. A 25-hour day lands at 23:00 of the same date and the next round
			// finishes the jump; a 23-hour day overshoots into the new date, so step back to its midnight unless that
			// midnight does not exist (zones that spring forward at 24:00).
			const next = t + ((23 - w.hour) * 60 + (60 - w.minute)) * MINUTE_MS;
			const landed = wallClock(next, timezone);
			const back = next - (landed.hour * 60 + landed.minute) * MINUTE_MS;
			t = landed.day !== w.day && back < next && wallClock(back, timezone).day === landed.day ? back : next;
		} else if (!cron.hours.has(w.hour)) {
			t += (60 - w.minute) * MINUTE_MS;
		} else if (!cron.minutes.has(w.minute)) {
			// Jump to this hour's next listed minute, or to the hour's end. A clock change inside the hour that is not
			// a whole hour (a 30-minute shift) breaks the minute count: there the walk goes minute by minute.
			let step = 1;
			while (w.minute + step < 60 && !cron.minutes.has(w.minute + step)) step += 1;
			const uniform = step === 1 || wallClock(t + step * MINUTE_MS, timezone).minute === (w.minute + step) % 60;
			t += (uniform ? step : 1) * MINUTE_MS;
		} else {
			return t;
		}
	}
	return undefined;
}

/** Every match in `(fromMs, toMs]`, oldest first, at most `cap` of them. */
export function firesBetween(
	cron: CronSchedule,
	timezone: string,
	fromMs: number,
	toMs: number,
	cap: number,
): number[] {
	const out: number[] = [];
	let at = fromMs;
	while (out.length < cap) {
		const next = nextFire(cron, timezone, at);
		if (next === undefined || next > toMs) break;
		out.push(next);
		at = next;
	}
	return out;
}

/** The tail count stops here: a year-long minutely gap is ~527k `nextFire` calls (~2 s of blocked event loop per
 * stale monitor), while the count feeds only a summary and a log line — a capped count is enough there. */
const MAX_COUNTED_FIRES = 10_000;

/** Number of matches in `(fromMs, toMs]` without materializing them: the count behind a capped `firesBetween`. */
export function countFiresBetween(cron: CronSchedule, timezone: string, fromMs: number, toMs: number): number {
	let count = 0;
	let at = fromMs;
	while (count < MAX_COUNTED_FIRES) {
		const next = nextFire(cron, timezone, at);
		if (next === undefined || next > toMs) break;
		count += 1;
		at = next;
	}
	return count;
}
