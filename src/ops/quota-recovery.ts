// 공급자 한도 오류로 멈춘 대화방 대기열을 `omp usage --json` 실제 여유 회복 확인 뒤 자동 해제한다.
import type { UsageReport, UsageResponse } from "../omp/usage-json";
import { FALLBACK_QUOTA_RELEASE_MS, holdResetFormat, type QuotaLiftEntry, usedPercentOfLimit } from "./quota-gate";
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

interface InternalHold {
	provider: string;
	reason: string;
	hitAt: number;
	lastErrorAt?: number;
	resetAt?: number;
	origins: Set<string>;
}

const UNIT_MS: Record<string, number> = Object.fromEntries(
	"ms:1,s:1e3,sec:1e3,secs:1e3,second:1e3,seconds:1e3,m:6e4,min:6e4,mins:6e4,minute:6e4,minutes:6e4,h:36e5,hr:36e5,hrs:36e5,hour:36e5,hours:36e5,d:864e5,day:864e5,days:864e5"
		.split(",")
		.map((e) => [e.slice(0, e.indexOf(":")), Number(e.slice(e.indexOf(":") + 1))]),
);

function wallPartsInZone(
	utcMs: number,
	timezone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } | undefined {
	try {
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
		const map: Record<string, number> = {};
		for (const part of fmt.formatToParts(new Date(utcMs))) {
			if (part.type !== "literal") map[part.type] = Number(part.value);
		}
		if (
			map.year === undefined ||
			map.month === undefined ||
			map.day === undefined ||
			map.hour === undefined ||
			map.minute === undefined ||
			map.second === undefined
		) {
			return undefined;
		}
		return {
			year: map.year,
			month: map.month,
			day: map.day,
			hour: map.hour === 24 ? 0 : map.hour,
			minute: map.minute,
			second: map.second,
		};
	} catch {
		return undefined;
	}
}

const ZONE_SUFFIX_RE = /^(.*?)\s*\(([A-Za-z][A-Za-z0-9_+\-/]{0,63})\)$/;
const MONTH_NUMBERS: Record<string, number> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};
const MONTH_DAY_TIME_RE =
	/^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:,\s*|\s+)(?:at\s+)?(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i;
const TIME_ONLY_RE = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?$/i;
const PAST_RESET_GRACE_MS = 86_400_000;

function resolveClockTime(
	hourStr: string,
	minuteStr: string | undefined,
	secondStr: string | undefined,
	meridiem: string | undefined,
): { hour: number; minute: number; second: number } | undefined {
	let hour = Number(hourStr);
	const minute = minuteStr === undefined ? 0 : Number(minuteStr);
	const second = secondStr === undefined ? 0 : Number(secondStr);
	if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) return undefined;
	if (minute < 0 || minute > 59 || second < 0 || second > 59) return undefined;
	if (meridiem !== undefined) {
		if (hour < 1 || hour > 12) return undefined;
		hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
	} else {
		if (minuteStr === undefined || hour < 0 || hour > 23) return undefined;
	}
	return { hour, minute, second };
}

function zonedWallTimeToUtcMs(
	wall: { year: number; month: number; day: number; hour: number; minute: number; second: number },
	timezone: string,
): number | undefined {
	const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
	const guessDate = new Date(guess);
	if (guessDate.getUTCMonth() + 1 !== wall.month || guessDate.getUTCDate() !== wall.day) return undefined;
	const p1 = wallPartsInZone(guess, timezone);
	if (p1 === undefined) return undefined;
	const apparent1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second);
	const refined = guess - (apparent1 - guess);
	const p2 = wallPartsInZone(refined, timezone);
	if (p2 === undefined) return refined;
	const apparent2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second);
	return refined - (apparent2 - guess);
}

/** `extractResetAt`이 뽑은 상대 기간(`"3h51m29s 뒤"`) 또는 시각 문자열을 epoch ms로 변환한다. */
export function parseResetAtMs(resetAt: string | undefined, now: number, timezone: string): number | undefined {
	if (resetAt === undefined) return undefined;
	const trimmed = resetAt.trim();
	if (trimmed === "") return undefined;

	let target: number | undefined;
	if (trimmed.endsWith(" 뒤")) {
		const body = trimmed.slice(0, -" 뒤".length).trim();
		const tokenRe =
			/(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)(?![a-z])/gi;
		let totalMs = 0;
		let matched = false;
		const leftover = body.replace(tokenRe, (_all, numStr: string, unit: string) => {
			const n = Number(numStr);
			const factor = UNIT_MS[unit.toLowerCase()];
			if (Number.isFinite(n) && factor !== undefined) {
				totalMs += n * factor;
				matched = true;
			}
			return " ";
		});
		if (!matched || totalMs <= 0 || leftover.replace(/[,and\s]/gi, "") !== "") return undefined;
		target = now + Math.round(totalMs);
	} else {
		let body = trimmed;
		let effectiveTz = timezone;
		const zoneMatch = ZONE_SUFFIX_RE.exec(trimmed);
		if (zoneMatch?.[1] !== undefined && zoneMatch[2] !== undefined) {
			if (wallPartsInZone(now, zoneMatch[2]) === undefined) return undefined;
			body = zoneMatch[1].trim();
			effectiveTz = zoneMatch[2];
		}

		if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(body)) {
			const parsed = Date.parse(body.includes(" ") ? body.replace(" ", "T") : body);
			if (Number.isFinite(parsed)) target = parsed;
		} else {
			// The hour/minute/second ranges are part of the patterns and zonedWallTimeToUtcMs rejects impossible
			// days: Date.UTC would silently normalize ("25:00" → next-day 01:00, 2월 31일 → 3월 3일) instead.
			const dtMatch =
				/^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[ T]([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(body);
			if (dtMatch !== null) {
				target = zonedWallTimeToUtcMs(
					{
						year: Number(dtMatch[1]),
						month: Number(dtMatch[2]),
						day: Number(dtMatch[3]),
						hour: Number(dtMatch[4]),
						minute: Number(dtMatch[5]),
						second: Number(dtMatch[6] ?? "0"),
					},
					effectiveTz,
				);
			} else {
				const mdMatch = MONTH_DAY_TIME_RE.exec(body);
				if (mdMatch !== null) {
					const month = MONTH_NUMBERS[(mdMatch[1] ?? "").slice(0, 3).toLowerCase()];
					const day = Number(mdMatch[2]);
					const clock = resolveClockTime(mdMatch[3] ?? "", mdMatch[4], mdMatch[5], mdMatch[6]);
					const nowWall = wallPartsInZone(now, effectiveTz);
					if (month !== undefined && day >= 1 && day <= 31 && clock !== undefined && nowWall !== undefined) {
						const candidate = zonedWallTimeToUtcMs({ year: nowWall.year, month, day, ...clock }, effectiveTz);
						if (candidate !== undefined && candidate >= now - PAST_RESET_GRACE_MS) {
							target = candidate;
						} else {
							target = zonedWallTimeToUtcMs({ year: nowWall.year + 1, month, day, ...clock }, effectiveTz);
						}
					}
				} else {
					const hmMatch = TIME_ONLY_RE.exec(body);
					const clock =
						hmMatch === null ? undefined : resolveClockTime(hmMatch[1] ?? "", hmMatch[2], hmMatch[3], hmMatch[4]);
					const nowWall = clock === undefined ? undefined : wallPartsInZone(now, effectiveTz);
					if (clock !== undefined && nowWall !== undefined) {
						const sameDay = zonedWallTimeToUtcMs(
							{ year: nowWall.year, month: nowWall.month, day: nowWall.day, ...clock },
							effectiveTz,
						);
						if (sameDay !== undefined) {
							if (sameDay > now) target = sameDay;
							else {
								const next = new Date(Date.UTC(nowWall.year, nowWall.month - 1, nowWall.day + 1));
								target = zonedWallTimeToUtcMs(
									{
										year: next.getUTCFullYear(),
										month: next.getUTCMonth() + 1,
										day: next.getUTCDate(),
										...clock,
									},
									effectiveTz,
								);
							}
						}
					}
				}
			}
		}
	}

	if (target === undefined || !Number.isFinite(target) || target > now + MAX_FUTURE_RESET_MS) return undefined;
	return target;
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
	const key = provider.trim().toLowerCase();
	const reports =
		key === "*" ? response.reports : response.reports.filter((report) => report.provider.trim().toLowerCase() === key);
	if (reports.length === 0) return "unmetered";
	// A report shows headroom when it counts, a computable limit exists and every computable limit is under the hold
	// pct. An uncomputable limit is no evidence either way; a report with no computable limit stays exhausted.
	const hasHeadroom = (report: UsageReport): boolean => {
		if (!counts(report)) return false;
		const usable = report.limits
			.map((limit) => (limit.status === "exhausted" ? Number.POSITIVE_INFINITY : usedPercentOfLimit(limit)))
			.filter((used): used is number => used !== undefined);
		return usable.length > 0 && usable.every((used) => used < holdPct);
	};
	// A wildcard hold names no provider, so the limited one is one of these reports: every report must show
	// headroom (fail-closed). A named provider recovers when any of its reports (accounts) has headroom.
	return (key === "*" ? reports.every(hasHeadroom) : reports.some(hasHeadroom)) ? "recovered" : "exhausted";
}

function isLifted(provider: string, now: number, lifts?: ReadonlyMap<string, QuotaLiftEntry>): boolean {
	if (lifts === undefined) return false;
	const all = lifts.get("*");
	if (all !== undefined && all.untilMs > now) return true;
	const own = lifts.get(provider);
	return own !== undefined && own.untilMs > now;
}

function toSnapshot(hold: InternalHold): RuntimeQuotaHold {
	return {
		provider: hold.provider,
		reason: hold.reason,
		hitAt: hold.hitAt,
		...(hold.lastErrorAt === undefined ? {} : { lastErrorAt: hold.lastErrorAt }),
		...(hold.resetAt === undefined ? {} : { resetAt: hold.resetAt }),
		origins: [...hold.origins].sort(),
	};
}

// A hold blocks until the later of the 5h safety window (armed off the last recorded error, not the first)
// and a known reset: a weekly hold is not retried every 5h, while a hold past its reset still waits for a poll.
function holdBlocks(hold: InternalHold, now: number): boolean {
	const sinceLastError = now - (hold.lastErrorAt ?? hold.hitAt);
	return sinceLastError < FALLBACK_QUOTA_RELEASE_MS || (hold.resetAt !== undefined && now < hold.resetAt);
}

/** 공급자 한도 오류로 보류된 대화방과 복구 감시 상태를 추적한다. */
export class QuotaRecoveryTracker {
	readonly #holds = new Map<string, InternalHold>();

	get hasHolds(): boolean {
		return this.#holds.size > 0;
	}

	listHolds(): RuntimeQuotaHold[] {
		return [...this.#holds.values()].sort((a, b) => a.provider.localeCompare(b.provider)).map(toSnapshot);
	}

	recordQuotaError(input: { provider: string; originKey: string; reason: string; resetAt?: number; now: number }): {
		opened: boolean;
		originAdded: boolean;
		hold: RuntimeQuotaHold;
	} {
		const provider = input.provider.trim().toLowerCase() || "*";
		const existing = this.#holds.get(provider);
		if (existing === undefined) {
			const created: InternalHold = {
				provider,
				reason: input.reason,
				hitAt: input.now,
				...(input.resetAt === undefined ? {} : { resetAt: input.resetAt }),
				origins: new Set([input.originKey]),
			};
			this.#holds.set(provider, created);
			return { opened: true, originAdded: true, hold: toSnapshot(created) };
		}
		const hadOrigin = existing.origins.has(input.originKey);
		existing.origins.add(input.originKey);
		existing.reason = input.reason;
		existing.lastErrorAt = input.now; // a repeat error re-arms the 5h window; `hitAt` stays the notice key.
		// The latest error's reset is the freshest observation, so it replaces a stale one even when shorter.
		if (input.resetAt !== undefined) existing.resetAt = input.resetAt;
		return { opened: false, originAdded: !hadOrigin, hold: toSnapshot(existing) };
	}

	holdForProvider(
		provider: string | undefined,
		now: number,
		lifts?: ReadonlyMap<string, QuotaLiftEntry>,
		originKey?: string,
	): RuntimeQuotaHold | undefined {
		const normalized = provider?.trim().toLowerCase();
		if (normalized !== undefined && normalized !== "") {
			const exact = this.#holds.get(normalized);
			if (exact !== undefined && !isLifted(exact.provider, now, lifts) && holdBlocks(exact, now)) {
				return toSnapshot(exact);
			}
		}
		const wild = this.#holds.get("*");
		if (
			wild !== undefined &&
			(wild.origins.size === 0 || (originKey !== undefined && wild.origins.has(originKey))) &&
			!isLifted("*", now, lifts) &&
			holdBlocks(wild, now)
		) {
			return toSnapshot(wild);
		}
		return undefined;
	}

	formatOriginHold(hold: RuntimeQuotaHold, timezone: string): string {
		let resetSuffix = "";
		if (hold.resetAt !== undefined) {
			resetSuffix = ` (예상 초기화 ${holdResetFormat(timezone).format(new Date(hold.resetAt))})`;
		}
		const target = hold.provider === "*" ? "현재 모델" : hold.provider;
		return `공급자 한도(${target}) 복구 대기 중${resetSuffix} — 여유 회복 확인 시 자동 재개 (\`!model\`로 즉시 전환)`;
	}

	evaluateUsageRecovery(response: UsageResponse, holdPct: number, now: number): QuotaReleaseEvent[] {
		const events: QuotaReleaseEvent[] = [];
		for (const [provider, hold] of this.#holds) {
			const status = providerHeadroomStatus(
				response,
				provider,
				holdPct,
				freshAfterFailure(hold.lastErrorAt ?? hold.hitAt, now),
			);
			if (status === "recovered") {
				this.#holds.delete(provider);
				events.push({ provider, origins: [...hold.origins].sort(), reason: "headroom_recovered" });
				continue;
			}
			if (status === "unmetered") {
				const releasedAt = Math.max(hold.resetAt ?? 0, (hold.lastErrorAt ?? hold.hitAt) + UNMETERED_QUOTA_HOLD_MS);
				if (now >= releasedAt) {
					this.#holds.delete(provider);
					events.push({ provider, origins: [...hold.origins].sort(), reason: "unmetered_elapsed" });
				}
			}
		}
		return events;
	}

	checkLiftsAndExpiry(now: number, lifts?: ReadonlyMap<string, QuotaLiftEntry>): QuotaReleaseEvent[] {
		const events: QuotaReleaseEvent[] = [];
		for (const [provider, hold] of this.#holds) {
			if (isLifted(provider, now, lifts)) {
				this.#holds.delete(provider);
				events.push({ provider, origins: [...hold.origins].sort(), reason: "manual_lift" });
				continue;
			}
			if (!holdBlocks(hold, now)) {
				this.#holds.delete(provider);
				events.push({ provider, origins: [...hold.origins].sort(), reason: "safety_timeout" });
			}
		}
		return events;
	}

	shouldProbeNow(now: number, lastPollAt: number, pollMs: number): boolean {
		if (!this.hasHolds) return false;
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
		const loaded = loadJsonTextState(raw, (value) => {
			if (typeof value !== "object" || value === null) return undefined;
			const parsed = value as { version?: unknown; holds?: unknown };
			return parsed.version === 1 && Array.isArray(parsed.holds) ? parsed.holds : undefined;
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
			if (typeof item !== "object" || item === null) continue;
			const rec = item as Partial<RuntimeQuotaHold>;
			if (typeof rec.provider !== "string" || typeof rec.reason !== "string") continue;
			if (typeof rec.hitAt !== "number" || !Number.isFinite(rec.hitAt)) continue;
			if (rec.resetAt !== undefined && (typeof rec.resetAt !== "number" || !Number.isFinite(rec.resetAt))) continue;
			const origins = Array.isArray(rec.origins)
				? rec.origins.filter((o): o is string => typeof o === "string" && o !== "")
				: [];
			const key = rec.provider.trim().toLowerCase() || "*";
			this.#holds.set(key, {
				provider: key,
				reason: rec.reason,
				hitAt: rec.hitAt,
				...(Number.isFinite(rec.lastErrorAt) ? { lastErrorAt: rec.lastErrorAt as number } : {}),
				...(rec.resetAt === undefined ? {} : { resetAt: rec.resetAt }),
				origins: new Set(origins),
			});
		}
		return { kind: "ok", value: this.#holds.size };
	}
}
