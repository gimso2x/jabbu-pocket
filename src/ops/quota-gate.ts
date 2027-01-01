// 프로바이더별 쿼터 게이트: 한도에 닿은 프로바이더의 새 레인 시작만 보류하고, 다른 프로바이더와 기존 세션 재개는 허용한다.
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { attempt } from "../attempt";
import type { QuotaGateConfig, QuotaGateMode } from "../config";
import { defined, entriesOf, num, rec, str } from "../omp/type-guards";
import {
	chatUsageLimits,
	mergeResetCredits,
	type UsageLimit,
	type UsageResetCredits,
	type UsageResponse,
} from "../omp/usage-json";
import { type FileLockWait, withFileLock } from "./file-lock";
import type { ProviderHold, ProviderHoldCause, QuotaGateSnapshot } from "./quota-gate-snapshot";
import { readRegularText } from "./stamp";

export {
	loadQuotaGateSnapshot,
	type ProviderHold,
	type ProviderHoldCause,
	type QuotaGateSnapshot,
	quotaGatePath,
	readQuotaGateSnapshot,
	writeQuotaGateSnapshot,
} from "./quota-gate-snapshot";

export const DEFAULT_QUOTA_HOLD_PCT = 95;
export const DEFAULT_QUOTA_POLL_MINUTES = 5;
/** `resetsAt`이 없는 한도가 영구 잠금되지 않도록 두는 최대 보류 시간(5시간). */
export const FALLBACK_QUOTA_RELEASE_MS = 5 * 3_600_000;
export const QUOTA_LIFT_CACHE_MS = 2_000;
const STALE_QUOTA_MIN = 60;

export interface QuotaLiftEntry {
	provider: string;
	untilMs: number;
	setAt: number;
}

export type QuotaRefusalCheck = (model: string | undefined, originKey?: string) => string | undefined;

const clampPct = (value: number): number => Math.max(0, Math.min(100, value));

/** 프로바이더 이름의 비교 키(앞뒤 공백 제거·소문자). */
export const providerKey = (name: string): string => name.trim().toLowerCase();

/** 설정이 보류를 허용한 프로바이더인지; 목록이 없으면 전부 허용. */
function allowedProviders(config: QuotaGateConfig): (provider: string) => boolean {
	const allowed = config.providers?.map((provider) => provider.toLowerCase());
	return (provider) => allowed === undefined || allowed.includes(provider);
}

export function quotaLiftPath(homeDir: string): string {
	return join(homeDir, "quota-lift.json");
}

/** `"anthropic/claude-opus-5-5:high"` → `"anthropic"`, `/` 없는 모델은 `undefined`(차단 안 함). */
export function providerOfModel(model: string | undefined): string | undefined {
	if (model === undefined) return undefined;
	const trimmed = model.trim();
	if (trimmed === "") return undefined;
	const slash = trimmed.indexOf("/");
	if (slash <= 0) return undefined;
	const colon = trimmed.lastIndexOf(":");
	const base = colon > slash ? trimmed.slice(0, colon) : trimmed;
	const sep = base.indexOf("/");
	if (sep <= 0) return undefined;
	const provider = base.slice(0, sep).trim().toLowerCase();
	return provider === "" ? undefined : provider;
}

/** 쓴 양: 사용량이 있으면 그대로, 없으면 `whole`에서 남은 양을 뺀 값. */
function spent(used: unknown, remaining: unknown, whole: number): number | undefined {
	const left = num(remaining);
	return num(used) ?? (left === undefined ? undefined : whole - left);
}

/** 사용량 항목의 사용률(0..100); 계산할 수 없으면 `undefined`. */
export function usedPercentOfLimit(limit: UsageLimit): number | undefined {
	if (limit.status === "exhausted") return 100;
	const { amount } = limit;
	const byFraction = spent(amount.usedFraction, amount.remainingFraction, 1);
	if (byFraction !== undefined) return clampPct(byFraction * 100);
	const whole = num(amount.limit) ?? 0;
	const ofLimit = whole > 0 ? spent(amount.used, amount.remaining, whole) : undefined;
	if (ofLimit !== undefined) return clampPct((ofLimit / whole) * 100);
	const percent = amount.unit === "percent" ? spent(amount.used, amount.remaining, 100) : undefined;
	return percent === undefined ? undefined : clampPct(percent);
}

export function causeLabel(limit: UsageLimit): string {
	const windowId = limit.window?.id;
	if (windowId === "5h") return "5시간";
	if (windowId === "7d" || windowId === "1w") return "주간";
	return limit.window?.label ?? limit.label;
}

/** `omp usage --json` 응답에서 기준치 이상인 프로바이더별 보류 원인을 추출한다. */
export function evaluateUsageResponse(
	response: UsageResponse,
	config: QuotaGateConfig,
	now: number,
): Map<string, ProviderHoldCause[]> {
	const holdPct = config.holdPct ?? DEFAULT_QUOTA_HOLD_PCT;
	const isAllowed = allowedProviders(config);
	const holds = new Map<string, ProviderHoldCause[]>();
	const healthyProviders = new Set<string>();
	for (const report of response.reports) {
		const provider = providerKey(report.provider);
		if (provider === "" || !isAllowed(provider)) continue;
		const limits = chatUsageLimits(report.limits);
		const causes = limits.flatMap((limit): ProviderHoldCause[] => {
			const usedPct = usedPercentOfLimit(limit);
			const releaseAt = num(limit.window?.resetsAt) ?? now + FALLBACK_QUOTA_RELEASE_MS;
			if (usedPct === undefined || usedPct < holdPct || releaseAt <= now) return [];
			return [defined({ provider, label: causeLabel(limit), windowId: limit.window?.id, usedPct, releaseAt })];
		});
		if (causes.length > 0) holds.set(provider, [...(holds.get(provider) ?? []), ...causes]);
		else if (limits.length > 0) healthyProviders.add(provider);
	}
	for (const provider of healthyProviders) holds.delete(provider);
	return holds;
}

/** 보류 해제 시각 표시용 포매터(ko-KR, 월일 시분). */
export const holdResetFormat = (timezone: string): Intl.DateTimeFormat =>
	new Intl.DateTimeFormat("ko-KR", {
		timeZone: timezone,
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});

/** 마지막으로 읽은 한도 정보가 60분을 넘겼으면 지난 분(내림); 읽은 적이 없거나 시계가 뒤로 갔으면 `undefined`. */
export function staleQuotaMinutes(updatedAt: number | null, now: number): number | undefined {
	const minutes = updatedAt === null ? 0 : (now - updatedAt) / 60_000;
	return minutes > STALE_QUOTA_MIN ? Math.floor(minutes) : undefined;
}

function formatResetCreditsHint(credits: UsageResetCredits, timezone: string): string {
	const base =
		credits.redeemableCount > 0
			? credits.redeemableCount === credits.availableCount
				? `저장된 리셋 ${credits.availableCount}개 사용 가능`
				: `저장된 리셋 ${credits.redeemableCount}/${credits.availableCount}개 사용 가능`
			: `저장된 리셋 ${credits.availableCount}개(현재 사용 불가)`;
	if (credits.soonestExpiryAt === undefined) return base;
	return `${base} · ${holdResetFormat(timezone).format(new Date(credits.soonestExpiryAt))} 만료`;
}

/** 보류 사유를 한국어 1줄 거절 문구로 포맷한다. `staleMin`은 묵은 한도 정보의 나이(`staleQuotaMinutes`). */
export function formatHoldRefusal(hold: ProviderHold, timezone: string, staleMin?: number): string {
	const fmt = holdResetFormat(timezone);
	const details = hold.causes.map(
		(cause) =>
			`${cause.label} ${Math.round(cause.usedPct)}% 사용 · ${fmt.format(new Date(cause.releaseAt))} 초기화 예정`,
	);
	const creditHint = hold.resetCredits === undefined ? "" : ` · ${formatResetCreditsHint(hold.resetCredits, timezone)}`;
	const stale = staleMin === undefined ? "" : ` · ⚠️ 한도 정보 ${staleMin}분 전 것`;
	return `프로바이더 쿼터 보류(${hold.provider}: ${details.join(", ")}${creditHint} — 해제: jabbu-pocket quota lift ${hold.provider})${stale}`;
}

function parseLiftRecord(raw: unknown): Map<string, QuotaLiftEntry> {
	const out = new Map<string, QuotaLiftEntry>();
	for (const [key, value] of entriesOf(rec(raw).lifts)) {
		const entry = rec(value);
		const provider = providerKey(str(entry.provider) ?? key);
		const untilMs = num(entry.untilMs);
		const setAt = num(entry.setAt);
		if (provider !== "" && untilMs !== undefined && setAt !== undefined)
			out.set(provider, { provider, untilMs, setAt });
	}
	return out;
}

function readAllLifts(homeDir: string): { exists: boolean; lifts: Map<string, QuotaLiftEntry> } {
	const path = quotaLiftPath(homeDir);
	if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return { exists: false, lifts: new Map() };
	return {
		exists: true,
		lifts: attempt(
			() => parseLiftRecord(JSON.parse(readRegularText(path))),
			() => new Map(),
		),
	};
}

function saveLifts(path: string, lifts: ReadonlyMap<string, QuotaLiftEntry>): void {
	writeFileAtomic(path, `${JSON.stringify({ lifts: Object.fromEntries(lifts) }, null, "\t")}\n`, PRIVATE_DURABLE);
}

/** 유효한(`untilMs > now`) 수동 해제 목록을 읽는다. 파일 없음·파손 시 빈 Map(fail-open). */
export function readQuotaLifts(homeDir: string, now: number): Map<string, QuotaLiftEntry> {
	const { lifts } = readAllLifts(homeDir);
	for (const [provider, entry] of lifts) {
		if (entry.untilMs <= now) lifts.delete(provider);
	}
	return lifts;
}

/** 전체(`"*"`) 또는 이 프로바이더의 수동 해제가 아직 유효한지. */
export const isLifted = (provider: string, now: number, lifts?: ReadonlyMap<string, QuotaLiftEntry>): boolean =>
	["*", provider].some((key) => (lifts?.get(key)?.untilMs ?? now) > now);

/** 수동 해제를 기록한다(`provider`는 소문자 또는 `"*"`). Under the lift lock: the CLI and the daemon write
 * the same file, and an unlocked interleaving resurrects a cleared lift (or drops a set one). */
export function writeQuotaLift(
	homeDir: string,
	input: { provider: string; untilMs: number; now: number; lockWait?: FileLockWait },
): QuotaLiftEntry {
	return withFileLock(
		`${quotaLiftPath(homeDir)}.lock`,
		() => {
			const path = quotaLiftPath(homeDir);
			if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true) {
				throw new Error(`${path}: quota-lift.json is a directory`);
			}
			const provider = providerKey(input.provider);
			const lifts = readQuotaLifts(homeDir, input.now);
			const entry: QuotaLiftEntry = { provider, untilMs: input.untilMs, setAt: input.now };
			lifts.set(provider, entry);
			saveLifts(path, lifts);
			return entry;
		},
		input.lockWait,
	);
}

/** 수동 해제를 지운다(`provider` 생략 시 전체 파일 삭제). 지워진 건수를 반환한다. Under the same lift
 * lock as the write, so a concurrent writer cannot resurrect the cleared lift from a stale read. */
export function clearQuotaLift(homeDir: string, provider?: string, lockWait?: FileLockWait): number {
	return withFileLock(
		`${quotaLiftPath(homeDir)}.lock`,
		() => {
			const path = quotaLiftPath(homeDir);
			const { exists, lifts } = readAllLifts(homeDir);
			if (!exists) return 0;
			if (provider === undefined) {
				const count = lifts.size;
				rmSync(path, { force: true });
				return count;
			}
			const key = providerKey(provider);
			if (!lifts.delete(key)) return 0;
			if (lifts.size === 0) rmSync(path, { force: true });
			else saveLifts(path, lifts);
			return 1;
		},
		lockWait,
	);
}

/** 프로바이더별 쿼터 보류 상태 머신. */
export class ProviderQuotaGate {
	readonly #holds = new Map<string, ProviderHoldCause[]>();
	readonly #resetCredits = new Map<string, UsageResetCredits>();
	#updatedAt: number | null = null;
	#lastError: string | undefined;
	#unreadable: string | undefined;

	readonly #hold = ([provider, causes]: readonly [string, ProviderHoldCause[]]): ProviderHold =>
		defined({ provider, causes: [...causes], resetCredits: this.#resetCredits.get(provider) });

	get hasHolds(): boolean {
		return this.#holds.size > 0 || this.#unreadable !== undefined;
	}

	/** 보류의 근거가 된 한도 정보의 나이(`staleQuotaMinutes`). */
	staleMinutes(now: number): number | undefined {
		return staleQuotaMinutes(this.#updatedAt, now);
	}

	/** 부팅 시 스냅샷 파일이 손상·읽기 불가면 다음 정상 폴링·수동 해제 전까지 보수적으로 차단한다. */
	markUnreadable(detail: string): void {
		this.#holds.clear();
		this.#resetCredits.clear();
		this.#unreadable = detail;
		this.#lastError = `quota-gate.json unreadable: ${detail}`;
	}

	/** 부팅 시 저장된 스냅샷으로 보류를 되살린다(만료된 원인은 버린다). */
	restore(snapshot: QuotaGateSnapshot, now: number): void {
		this.#holds.clear();
		this.#resetCredits.clear();
		this.#unreadable = undefined;
		for (const hold of snapshot.held) {
			const causes = hold.causes.filter((cause) => cause.releaseAt > now);
			if (causes.length > 0) this.#holds.set(hold.provider, [...causes]);
		}
		for (const [provider, credits] of Object.entries(snapshot.resetCredits ?? {})) {
			this.#resetCredits.set(providerKey(provider), credits);
		}
		this.#updatedAt = snapshot.updatedAt;
	}

	updateFromUsage(
		response: UsageResponse,
		config: QuotaGateConfig,
		now: number,
	): { opened: ProviderHold[]; cleared: string[] } {
		const prevHeld = new Set(this.#holds.keys());
		this.pruneExpired(now);
		const isAllowed = allowedProviders(config);
		for (const known of [this.#holds, this.#resetCredits]) {
			for (const provider of known.keys()) if (!isAllowed(provider)) known.delete(provider);
		}
		const evaluated = evaluateUsageResponse(response, config, now);
		const credits = new Map<string, UsageResetCredits[]>();
		for (const report of response.reports) {
			const provider = providerKey(report.provider);
			if (provider === "" || !isAllowed(provider)) continue;
			const next = evaluated.get(provider);
			if (next !== undefined) this.#holds.set(provider, next);
			else if (chatUsageLimits(report.limits).length > 0) this.#holds.delete(provider);
			credits.set(provider, [
				...(credits.get(provider) ?? []),
				...(report.resetCredits === undefined ? [] : [report.resetCredits]),
			]);
		}
		for (const [provider, reported] of credits) {
			const merged = mergeResetCredits(reported);
			if (merged === undefined) this.#resetCredits.delete(provider);
			else this.#resetCredits.set(provider, merged);
		}
		this.#updatedAt = now;
		this.#lastError = undefined;
		this.#unreadable = undefined;
		const opened = [...this.#holds].filter(([provider]) => !prevHeld.has(provider)).map(this.#hold);
		const cleared = [...prevHeld].filter((provider) => !this.#holds.has(provider));
		return { opened, cleared };
	}

	notePollError(error: string, now: number): string[] {
		this.#lastError = error;
		return this.pruneExpired(now);
	}

	pruneExpired(now: number): string[] {
		const cleared: string[] = [];
		for (const [provider, causes] of this.#holds) {
			const active = causes.filter((cause) => cause.releaseAt > now);
			if (active.length === 0) {
				this.#holds.delete(provider);
				cleared.push(provider);
			} else if (active.length !== causes.length) {
				this.#holds.set(provider, active);
			}
		}
		return cleared;
	}

	clearAll(): void {
		this.#holds.clear();
		this.#resetCredits.clear();
		this.#lastError = undefined;
		this.#unreadable = undefined;
	}

	checkModel(
		model: string | undefined,
		now: number,
		lifts?: ReadonlyMap<string, QuotaLiftEntry>,
	): ProviderHold | undefined {
		this.pruneExpired(now);
		const provider = providerOfModel(model);
		if (provider === undefined) return undefined;
		if (isLifted(provider, now, lifts)) return undefined;
		if (this.#unreadable !== undefined) {
			return {
				provider,
				causes: [{ provider, label: "상태 파일 손상", usedPct: 100, releaseAt: now + FALLBACK_QUOTA_RELEASE_MS }],
			};
		}
		const causes = this.#holds.get(provider);
		return causes === undefined ? undefined : this.#hold([provider, causes]);
	}

	snapshot(now: number, mode?: QuotaGateMode): QuotaGateSnapshot {
		this.pruneExpired(now);
		const byName = ([a]: [string, unknown], [b]: [string, unknown]): number => a.localeCompare(b);
		return defined({
			updatedAt: this.#updatedAt,
			mode,
			lastError: this.#lastError,
			held: [...this.#holds].sort(byName).map(this.#hold),
			resetCredits:
				this.#resetCredits.size === 0 ? undefined : Object.fromEntries([...this.#resetCredits].sort(byName)),
		});
	}
}
