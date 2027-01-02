// 공급자 한도 오류가 알려 준 초기화 시각(상대 기간·시각 문자열)을 epoch ms로 읽는다: 모니터 재시도 간격이 쓴다.
import { attempt } from "../attempt";
import { num } from "../omp/type-guards";

const MAX_FUTURE_RESET_MS = 30 * 86_400_000;

const UNIT_MS: Record<string, number> = Object.fromEntries(
	"ms:1,s:1e3,sec:1e3,secs:1e3,second:1e3,seconds:1e3,m:6e4,min:6e4,mins:6e4,minute:6e4,minutes:6e4,h:36e5,hr:36e5,hrs:36e5,hour:36e5,hours:36e5,d:864e5,day:864e5,days:864e5"
		.split(",")
		.map((e) => [e.slice(0, e.indexOf(":")), Number(e.slice(e.indexOf(":") + 1))]),
);

/** A clock reading: year, month (1..12), day, hour, minute, second. */
type Wall = [number, number, number, number, number, number];

const WALL_FIELDS = ["year", "month", "day", "hour", "minute", "second"] as const;

const utcOf = ([year, month, ...rest]: Wall): number => Date.UTC(year, month - 1, ...rest);

function wallInZone(utcMs: number, timezone: string): Wall | undefined {
	return attempt(
		() => {
			const fmt = new Intl.DateTimeFormat("en-US", {
				timeZone: timezone,
				hourCycle: "h23",
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			});
			const parts = new Map<string, number>(
				fmt.formatToParts(new Date(utcMs)).map((part) => [part.type, Number(part.value)]),
			);
			return WALL_FIELDS.map((field) => parts.get(field) ?? Number.NaN) as Wall;
		},
		() => undefined,
	);
}

const ZONE_SUFFIX_RE = /^(.*?)\s*\(([A-Za-z][A-Za-z0-9_+\-/]{0,63})\)$/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_DAY_TIME_RE =
	/^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:,\s*|\s+)(?:at\s+)?(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i;
const TIME_ONLY_RE = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i;
const PAST_RESET_GRACE_MS = 86_400_000;

/** The hour, minute and second of `H[:MM[:SS]] [am|pm]` parts; undefined when out of range or a bare hour. */
function clockTime(parts: readonly (string | undefined)[]): [number, number, number] | undefined {
	const [hourText, minuteText, secondText, meridiem] = parts;
	const [hour, minute, second] = [Number(hourText), Number(minuteText ?? 0), Number(secondText ?? 0)];
	if (minute > 59 || second > 59) return undefined;
	if (meridiem === undefined) return minuteText === undefined || hour > 23 ? undefined : [hour, minute, second];
	if (hour < 1 || hour > 12) return undefined;
	return [(hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0), minute, second];
}

function zonedWallTimeToUtcMs(wall: Wall, timezone: string): number | undefined {
	const guess = utcOf(wall);
	const guessDate = new Date(guess);
	if (guessDate.getUTCMonth() + 1 !== wall[1] || guessDate.getUTCDate() !== wall[2]) return undefined;
	const seen = wallInZone(guess, timezone);
	if (seen === undefined) return undefined;
	const refined = guess - (utcOf(seen) - guess);
	const seenAgain = wallInZone(refined, timezone);
	return seenAgain === undefined ? refined : refined - (utcOf(seenAgain) - guess);
}

/** `"3h51m29s"` in ms; undefined when it holds anything but durations. */
function durationMs(body: string): number | undefined {
	const tokenRe =
		/(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?![a-z])/gi;
	let totalMs = 0;
	const leftover = body.replace(tokenRe, (_all, count: string, unit: string) => {
		totalMs += (num(Number(count)) ?? 0) * (UNIT_MS[unit.toLowerCase()] ?? 0);
		return " ";
	});
	return totalMs <= 0 || leftover.replace(/[,and\s]/gi, "") !== "" ? undefined : Math.round(totalMs);
}

/** A wall time in `timezone`: with a date, with a month and day (this year's, or next year's once that is over a day
 * past), or the next time the clock shows it. */
function wallTimeMs(text: string, now: number, timezone: string): number | undefined {
	// The ranges are checked by the pattern or by clockTime and zonedWallTimeToUtcMs rejects impossible days:
	// Date.UTC would silently normalize ("25:00" → next-day 01:00, 2월 31일 → 3월 3일) instead.
	const dated = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[ T]([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(
		text,
	);
	if (dated !== null) return zonedWallTimeToUtcMs(dated.slice(1).map((part) => Number(part ?? 0)) as Wall, timezone);
	const monthDay = MONTH_DAY_TIME_RE.exec(text);
	const clock = clockTime(monthDay?.slice(3) ?? TIME_ONLY_RE.exec(text)?.slice(1) ?? []);
	const today = clock === undefined ? undefined : wallInZone(now, timezone);
	if (clock === undefined || today === undefined) return undefined;
	const [year, month, day] = today;
	if (monthDay !== null) {
		const [, name = "", date] = monthDay;
		const inYear = (y: number): number | undefined =>
			zonedWallTimeToUtcMs([y, MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1, Number(date), ...clock], timezone);
		const thisYear = inYear(year);
		return thisYear !== undefined && thisYear >= now - PAST_RESET_GRACE_MS ? thisYear : inYear(year + 1);
	}
	const sameDay = zonedWallTimeToUtcMs([year, month, day, ...clock], timezone);
	if (sameDay === undefined || sameDay > now) return sameDay;
	const next = new Date(Date.UTC(year, month - 1, day + 1));
	return zonedWallTimeToUtcMs([next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), ...clock], timezone);
}

/** `extractResetAt`이 뽑은 상대 기간(`"3h51m29s 뒤"`) 또는 시각 문자열을 epoch ms로 변환한다. */
export function parseResetAtMs(resetAt: string | undefined, now: number, timezone: string): number | undefined {
	const text = resetAt?.trim() ?? "";
	let target: number | undefined;
	if (text.endsWith(" 뒤")) {
		const wait = durationMs(text.slice(0, -" 뒤".length));
		target = wait === undefined ? undefined : now + wait;
	} else {
		// A trailing `(Zone/Name)` names the zone the time is in; one that does not exist makes it unreadable.
		const named = ZONE_SUFFIX_RE.exec(text);
		const [, body = text, zone = timezone] = named ?? [];
		if (named !== null && wallInZone(now, zone) === undefined) return undefined;
		target = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(body)
			? num(Date.parse(body.replace(" ", "T")))
			: wallTimeMs(body, now, zone);
	}
	return target === undefined || target > now + MAX_FUTURE_RESET_MS ? undefined : target;
}
