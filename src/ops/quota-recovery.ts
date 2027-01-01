// 공급자 한도 오류로 멈춘 대화방 대기열을 `omp usage --json` 실제 여유 회복 확인 뒤 자동 해제한다.

import { attempt } from "../attempt";
import { defined, list, num, rec, str } from "../omp/type-guards";
import { chatUsageLimits, type UsageReport, type UsageResponse } from "../omp/usage-json";
import {
	FALLBACK_QUOTA_RELEASE_MS,
	holdResetFormat,
	isLifted,
	providerKey,
	type QuotaLiftEntry,
	usedPercentOfLimit,
} from "./quota-gate";
import { loadJsonTextState, type StateLoadResult } from "./state-load";

export const QUOTA_RECOVERY_CURSOR = "quota_recovery:holds";
export const UNMETERED_QUOTA_HOLD_MS = 5 * 60_000;
export const RECOVERY_PROBE_MAX_MS = 2 * 60_000;
const MAX_FUTURE_RESET_MS = 30 * 86_400_000;

export interface RuntimeQuotaHold {
	provider: string;
	reason: string;
	hitAt: number;
	/** Last quota error against this hold; the 5h window arms off it, or `hitAt` when absent. */
	lastErrorAt?: number;
	resetAt?: number;
	origins: string[];
}

export interface QuotaReleaseEvent {
	provider: string;
	origins: string[];
	reason: "headroom_recovered" | "manual_lift" | "unmetered_elapsed" | "safety_timeout";
}

type InternalHold = Omit<RuntimeQuotaHold, "origins"> & { origins: Set<string> };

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

/** omp answers `usage` from a cache that lives 5 minutes (`USAGE_REPORT_TTL_MS`); an older report is not a fresh look. */
export const RECOVERY_REPORT_MAX_AGE_MS = 5 * 60_000;

/** A report read after the hold's last failure, not in the future and at most 5 minutes old (a cached report from
 * before the failure must not reopen the queue straight into the same limit). A report without `fetchedAt` is no
 * evidence (fail-closed). */
function freshAfterFailure(failedAt: number, now: number): (report: UsageReport) => boolean {
	return (report) =>
		report.headerDerived !== true &&
		report.fetchedAt !== undefined &&
		report.fetchedAt > failedAt &&
		report.fetchedAt <= now &&
		now - report.fetchedAt <= RECOVERY_REPORT_MAX_AGE_MS;
}

/**
 * `omp usage --json` 응답에서 특정 프로바이더의 실제 여유 회복 여부를 판정한다. `counts`를 통과한 보고만 여유의
 * 근거가 된다: 통과하지 못한 보고는 "exhausted"(회복 아님, 다음 폴링 대기)로 남고 "unmetered"가 되지 않는다.
 */
export function providerHeadroomStatus(
	response: UsageResponse,
	provider: string,
	holdPct: number,
	counts: (report: UsageReport) => boolean,
): "recovered" | "exhausted" | "unmetered" {
	const key = providerKey(provider);
	const reports =
		key === "*" ? response.reports : response.reports.filter((report) => providerKey(report.provider) === key);
	if (reports.length === 0) return "unmetered";
	// A report shows headroom when it counts, a computable limit exists and every computable limit is under the hold
	// pct. An uncomputable limit is no evidence either way; a report with no computable limit stays exhausted.
	const hasHeadroom = (report: UsageReport): boolean => {
		if (!counts(report)) return false;
		const usable = chatUsageLimits(report.limits)
			.map((limit) => (limit.status === "exhausted" ? Number.POSITIVE_INFINITY : usedPercentOfLimit(limit)))
			.filter((used): used is number => used !== undefined);
		return usable.length > 0 && usable.every((used) => used < holdPct);
	};
	// A wildcard hold names no provider, so the limited one is one of these reports: every report must show
	// headroom (fail-closed). A named provider recovers when any of its reports (accounts) has headroom.
	return (key === "*" ? reports.every(hasHeadroom) : reports.some(hasHeadroom)) ? "recovered" : "exhausted";
}

function toSnapshot({ provider, reason, hitAt, lastErrorAt, resetAt, ...hold }: InternalHold): RuntimeQuotaHold {
	return defined({ provider, reason, hitAt, lastErrorAt, resetAt, origins: [...hold.origins].sort() });
}

// A hold blocks until the later of the 5h safety window (armed off the last recorded error, not the first)
// and a known reset: a weekly hold is not retried every 5h, while a hold past its reset still waits for a poll.
function holdBlocks(hold: InternalHold, now: number): boolean {
	const sinceLastError = now - (hold.lastErrorAt ?? hold.hitAt);
	return sinceLastError < FALLBACK_QUOTA_RELEASE_MS || (hold.resetAt !== undefined && now < hold.resetAt);
}

/**
 * Re-anchors a hold stamped while the host clock ran fast so no safety window or reset exceeds one budget window
 * after a backward clock correction. Relative resets (`resetAt > failedAt`) shift back with the skew; absolute
 * server UTC resets (`<= failedAt`) stay intact, and far-future resets clamp to `now + MAX_FUTURE_RESET_MS`.
 */
function rebaseHold(hold: InternalHold, now: number): boolean {
	const failedAt = hold.lastErrorAt ?? hold.hitAt;
	let changed = false;
	if (failedAt > now) {
		const skew = failedAt - now;
		if (hold.resetAt !== undefined && hold.resetAt > failedAt) hold.resetAt -= skew;
		if (hold.lastErrorAt !== undefined && hold.lastErrorAt > now) hold.lastErrorAt = now;
		if (hold.hitAt > now) hold.hitAt = now;
		changed = true;
	} else if (hold.hitAt > now) {
		hold.hitAt = now;
		changed = true;
	}
	const maxReset = now + MAX_FUTURE_RESET_MS;
	if (hold.resetAt !== undefined && hold.resetAt > maxReset) {
		hold.resetAt = maxReset;
		changed = true;
	}
	return changed;
}

/** 공급자 한도 오류로 보류된 대화방과 복구 감시 상태를 추적한다. */
export class QuotaRecoveryTracker {
	readonly #holds = new Map<string, InternalHold>();
	#rebased = false;

	get hasHolds(): boolean {
		return this.#holds.size > 0;
	}

	/** Returns true once when a hold was rebased by a backward clock correction since the last call. */
	takeRebased(): boolean {
		const dirty = this.#rebased;
		this.#rebased = false;
		return dirty;
	}

	#rebase(hold: InternalHold, now: number): void {
		if (rebaseHold(hold, now)) this.#rebased = true;
	}

	listHolds(): RuntimeQuotaHold[] {
		return [...this.#holds.values()].sort((a, b) => a.provider.localeCompare(b.provider)).map(toSnapshot);
	}

	recordQuotaError(input: { provider: string; originKey: string; reason: string; resetAt?: number; now: number }): {
		opened: boolean;
		originAdded: boolean;
		hold: RuntimeQuotaHold;
	} {
		const provider = providerKey(input.provider) || "*";
		const existing = this.#holds.get(provider);
		const hold: InternalHold = {
			provider,
			reason: input.reason,
			hitAt: existing?.hitAt ?? input.now,
			lastErrorAt: existing === undefined ? undefined : input.now, // a repeat error re-arms the 5h window; `hitAt` stays the notice key.
			// The latest error's reset is the freshest observation, so it replaces a stale one even when shorter.
			resetAt: input.resetAt ?? existing?.resetAt,
			origins: new Set([...(existing?.origins ?? []), input.originKey]),
		};
		this.#holds.set(provider, hold);
		return {
			opened: existing === undefined,
			originAdded: existing?.origins.has(input.originKey) !== true,
			hold: toSnapshot(hold),
		};
	}

	holdForProvider(
		provider: string | undefined,
		now: number,
		lifts?: ReadonlyMap<string, QuotaLiftEntry>,
		originKey?: string,
	): RuntimeQuotaHold | undefined {
		const waits = (hold: InternalHold | undefined): hold is InternalHold => {
			if (hold === undefined) return false;
			this.#rebase(hold, now);
			return !isLifted(hold.provider, now, lifts) && holdBlocks(hold, now);
		};
		const exact = this.#holds.get(providerKey(provider ?? ""));
		if (waits(exact)) return toSnapshot(exact);
		const wild = this.#holds.get("*");
		const covers = wild?.origins.size === 0 || (originKey !== undefined && wild?.origins.has(originKey) === true);
		return covers && waits(wild) ? toSnapshot(wild) : undefined;
	}

	formatOriginHold(hold: RuntimeQuotaHold, timezone: string): string {
		const resetSuffix =
			hold.resetAt === undefined ? "" : ` (예상 초기화 ${holdResetFormat(timezone).format(new Date(hold.resetAt))})`;
		const target = hold.provider === "*" ? "현재 모델" : hold.provider;
		return `공급자 한도(${target}) 복구 대기 중${resetSuffix} — 여유 회복 확인 시 자동 재개 (\`!model\`로 즉시 전환)`;
	}

	/** Drops every hold `reasonOf` names a release reason for, and reports them. */
	#release(reasonOf: (hold: InternalHold) => QuotaReleaseEvent["reason"] | undefined): QuotaReleaseEvent[] {
		return [...this.#holds.values()].flatMap((hold) => {
			const reason = reasonOf(hold);
			if (reason === undefined) return [];
			this.#holds.delete(hold.provider);
			return [{ provider: hold.provider, origins: toSnapshot(hold).origins, reason }];
		});
	}

	evaluateUsageRecovery(response: UsageResponse, holdPct: number, now: number): QuotaReleaseEvent[] {
		return this.#release((hold) => {
			this.#rebase(hold, now);
			const failedAt = hold.lastErrorAt ?? hold.hitAt;
			const status = providerHeadroomStatus(response, hold.provider, holdPct, freshAfterFailure(failedAt, now));
			if (status === "recovered") return "headroom_recovered";
			const releasedAt = Math.max(hold.resetAt ?? 0, failedAt + UNMETERED_QUOTA_HOLD_MS);
			return status === "unmetered" && now >= releasedAt ? "unmetered_elapsed" : undefined;
		});
	}

	checkLiftsAndExpiry(now: number, lifts?: ReadonlyMap<string, QuotaLiftEntry>): QuotaReleaseEvent[] {
		return this.#release((hold) => {
			this.#rebase(hold, now);
			if (isLifted(hold.provider, now, lifts)) return "manual_lift";
			return holdBlocks(hold, now) ? undefined : "safety_timeout";
		});
	}

	shouldProbeNow(now: number, lastPollAt: number, pollMs: number): boolean {
		if (!this.hasHolds) return false;
		if (now < lastPollAt) return true;
		for (const hold of this.#holds.values()) {
			if (hold.resetAt !== undefined && hold.resetAt <= now && lastPollAt < hold.resetAt) return true;
		}
		return now - lastPollAt >= Math.min(pollMs, RECOVERY_PROBE_MAX_MS);
	}

	serialize(): string {
		return JSON.stringify({ version: 1, holds: this.listHolds() });
	}

	restore(raw: string | undefined, now: number = Date.now()): StateLoadResult<number> {
		this.#holds.clear();
		this.#rebased = false;
		const loaded = loadJsonTextState(raw, (value) => {
			const { version, holds } = rec(value);
			return version === 1 && Array.isArray(holds) ? holds : undefined;
		});
		if (loaded.kind === "missing") return loaded;
		if (loaded.kind === "unreadable") {
			this.#holds.set("*", {
				provider: "*",
				reason: `quota recovery cursor unreadable: ${loaded.detail}`,
				hitAt: now,
				origins: new Set(),
			});
			return loaded;
		}
		for (const item of loaded.value) {
			const saved = rec(item);
			const provider = str(saved.provider);
			const reason = str(saved.reason);
			const hitAt = num(saved.hitAt);
			const resetAt = num(saved.resetAt);
			if (provider === undefined || reason === undefined || hitAt === undefined) continue;
			if (saved.resetAt !== undefined && resetAt === undefined) continue;
			const key = providerKey(provider) || "*";
			const origins = list(saved.origins).filter(
				(origin): origin is string => typeof origin === "string" && origin !== "",
			);
			const hold: InternalHold = {
				provider: key,
				reason,
				hitAt,
				lastErrorAt: num(saved.lastErrorAt),
				resetAt,
				origins: new Set(origins),
			};
			this.#rebase(hold, now);
			this.#holds.set(key, hold);
		}
		return { kind: "ok", value: this.#holds.size };
	}
}
