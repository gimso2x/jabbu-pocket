// 프로바이더별 쿼터 게이트: 한도에 닿은 프로바이더의 새 레인 시작만 보류하고, 다른 프로바이더와 기존 세션 재개는 허용한다.
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { QuotaGateConfig, QuotaGateMode } from "../config-quota";
import { mergeResetCredits, type UsageLimit, type UsageResetCredits, type UsageResponse } from "../omp/usage-json";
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

export interface QuotaLiftEntry {
	provider: string;
	untilMs: number;
	setAt: number;
}

export type QuotaRefusalCheck = (model: string | undefined, originKey?: string) => string | undefined;

const clampPct = (value: number): number => Math.max(0, Math.min(100, value));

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

/** 사용량 항목의 사용률(0..100); 계산할 수 없으면 `undefined`. */
export function usedPercentOfLimit(limit: UsageLimit): number | undefined {
	if (limit.status === "exhausted") return 100;
	const { amount } = limit;
	if (amount.usedFraction !== undefined && Number.isFinite(amount.usedFraction)) {
		return clampPct(amount.usedFraction * 100);
	}
	if (amount.remainingFraction !== undefined && Number.isFinite(amount.remainingFraction)) {
		return clampPct((1 - amount.remainingFraction) * 100);
	}
	if (amount.limit !== undefined && Number.isFinite(amount.limit) && amount.limit > 0) {
		if (amount.used !== undefined && Number.isFinite(amount.used)) {
			return clampPct((amount.used / amount.limit) * 100);
		}
		if (amount.remaining !== undefined && Number.isFinite(amount.remaining)) {
			return clampPct(((amount.limit - amount.remaining) / amount.limit) * 100);
		}
	}
	if (amount.unit === "percent") {
		if (amount.used !== undefined && Number.isFinite(amount.used)) return clampPct(amount.used);
		if (amount.remaining !== undefined && Number.isFinite(amount.remaining)) return clampPct(100 - amount.remaining);
	}
	return undefined;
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
	const allowed =
		config.providers === undefined ? undefined : new Set(config.providers.map((provider) => provider.toLowerCase()));
	const holds = new Map<string, ProviderHoldCause[]>();
	const healthyProviders = new Set<string>();
	for (const report of response.reports) {
		const provider = report.provider.trim().toLowerCase();
		if (provider === "" || (allowed !== undefined && !allowed.has(provider))) continue;
		const reportCauses: ProviderHoldCause[] = [];
		for (const limit of report.limits) {
			const usedPct = usedPercentOfLimit(limit);
			if (usedPct === undefined || usedPct < holdPct) continue;
			const resetsAt = limit.window?.resetsAt;
			if (resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt <= now) continue;
			const releaseAt =
				resetsAt !== undefined && Number.isFinite(resetsAt) ? resetsAt : now + FALLBACK_QUOTA_RELEASE_MS;
			const windowId = limit.window?.id;
			reportCauses.push({
				provider,
				label: causeLabel(limit),
				...(windowId === undefined ? {} : { windowId }),
				usedPct,
				releaseAt,
			});
		}
		if (reportCauses.length > 0) {
			const causes = holds.get(provider) ?? [];
			causes.push(...reportCauses);
			holds.set(provider, causes);
		} else if (report.limits.length > 0) {
			healthyProviders.add(provider);
		}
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

/** 보류 사유를 한국어 1줄 거절 문구로 포맷한다. */
export function formatHoldRefusal(hold: ProviderHold, timezone: string): string {
	const fmt = holdResetFormat(timezone);
	const details = hold.causes.map(
		(cause) =>
			`${cause.label} ${Math.round(cause.usedPct)}% 사용 · ${fmt.format(new Date(cause.releaseAt))} 초기화 예정`,
	);
	const creditHint = hold.resetCredits === undefined ? "" : ` · ${formatResetCreditsHint(hold.resetCredits, timezone)}`;
	return `프로바이더 쿼터 보류(${hold.provider}: ${details.join(", ")}${creditHint} — 해제: jabbu-pocket quota lift ${hold.provider})`;
}

function parseLiftRecord(raw: unknown): Map<string, QuotaLiftEntry> {
	const out = new Map<string, QuotaLiftEntry>();
	if (typeof raw !== "object" || raw === null) return out;
	const container = (raw as { lifts?: unknown }).lifts;
	if (typeof container !== "object" || container === null || Array.isArray(container)) return out;
	for (const [key, value] of Object.entries(container as Record<string, unknown>)) {
		if (typeof value !== "object" || value === null) continue;
		const entry = value as Partial<QuotaLiftEntry>;
		const provider = (typeof entry.provider === "string" ? entry.provider : key).trim().toLowerCase();
		if (
			provider === "" ||
			typeof entry.untilMs !== "number" ||
			!Number.isFinite(entry.untilMs) ||
			typeof entry.setAt !== "number" ||
			!Number.isFinite(entry.setAt)
		) {
			continue;
		}
		out.set(provider, { provider, untilMs: entry.untilMs, setAt: entry.setAt });
	}
	return out;
}

function readAllLifts(homeDir: string): { exists: boolean; lifts: Map<string, QuotaLiftEntry> } {
	const path = quotaLiftPath(homeDir);
	if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return { exists: false, lifts: new Map() };
	try {
		return { exists: true, lifts: parseLiftRecord(JSON.parse(readRegularText(path))) };
	} catch {
		return { exists: true, lifts: new Map() };
	}
}

/** 유효한(`untilMs > now`) 수동 해제 목록을 읽는다. 파일 없음·파손 시 빈 Map(fail-open). */
export function readQuotaLifts(homeDir: string, now: number): Map<string, QuotaLiftEntry> {
	const { lifts } = readAllLifts(homeDir);
	for (const [provider, entry] of lifts) {
		if (entry.untilMs <= now) lifts.delete(provider);
	}
	return lifts;
}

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
			const provider = input.provider.trim().toLowerCase();
			const lifts = readQuotaLifts(homeDir, input.now);
			const entry: QuotaLiftEntry = { provider, untilMs: input.untilMs, setAt: input.now };
			lifts.set(provider, entry);
			writeFileAtomic(path, `${JSON.stringify({ lifts: Object.fromEntries(lifts) }, null, "\t")}\n`, PRIVATE_DURABLE);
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
			const key = provider.trim().toLowerCase();
			if (!lifts.delete(key)) return 0;
			if (lifts.size === 0) rmSync(path, { force: true });
			else
				writeFileAtomic(path, `${JSON.stringify({ lifts: Object.fromEntries(lifts) }, null, "\t")}\n`, PRIVATE_DURABLE);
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

	get hasHolds(): boolean {
		return this.#holds.size > 0 || this.#unreadable !== undefined;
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
		if (snapshot.resetCredits !== undefined) {
			for (const [provider, credits] of Object.entries(snapshot.resetCredits)) {
				this.#resetCredits.set(provider.trim().toLowerCase(), credits);
			}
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
		const allowed =
			config.providers === undefined ? undefined : new Set(config.providers.map((provider) => provider.toLowerCase()));
		if (allowed !== undefined) {
			for (const provider of this.#holds.keys()) {
				if (!allowed.has(provider)) this.#holds.delete(provider);
			}
			for (const provider of this.#resetCredits.keys()) {
				if (!allowed.has(provider)) this.#resetCredits.delete(provider);
			}
		}
		const evaluated = evaluateUsageResponse(response, config, now);
		const seenProviders = new Set<string>();
		const creditsByProvider = new Map<string, UsageResetCredits[]>();
		for (const report of response.reports) {
			const provider = report.provider.trim().toLowerCase();
			if (provider === "") continue;
			seenProviders.add(provider);
			const next = evaluated.get(provider);
			if (next !== undefined && next.length > 0) this.#holds.set(provider, next);
			else if (report.limits.length > 0) this.#holds.delete(provider);
			if ((allowed === undefined || allowed.has(provider)) && report.resetCredits !== undefined) {
				const bucket = creditsByProvider.get(provider) ?? [];
				bucket.push(report.resetCredits);
				creditsByProvider.set(provider, bucket);
			}
		}
		for (const provider of seenProviders) {
			if (allowed !== undefined && !allowed.has(provider)) continue;
			const bucket = creditsByProvider.get(provider);
			const merged = bucket === undefined ? undefined : mergeResetCredits(bucket);
			if (merged !== undefined) this.#resetCredits.set(provider, merged);
			else this.#resetCredits.delete(provider);
		}
		this.#updatedAt = now;
		this.#lastError = undefined;
		this.#unreadable = undefined;
		const opened: ProviderHold[] = [];
		for (const [provider, causes] of this.#holds) {
			if (!prevHeld.has(provider)) {
				const resetCredits = this.#resetCredits.get(provider);
				opened.push({ provider, causes: [...causes], ...(resetCredits === undefined ? {} : { resetCredits }) });
			}
		}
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
		if (lifts !== undefined && ((lifts.get("*")?.untilMs ?? 0) > now || (lifts.get(provider)?.untilMs ?? 0) > now))
			return undefined;
		if (this.#unreadable !== undefined) {
			return {
				provider,
				causes: [{ provider, label: "상태 파일 손상", usedPct: 100, releaseAt: now + FALLBACK_QUOTA_RELEASE_MS }],
			};
		}
		const causes = this.#holds.get(provider);
		if (causes === undefined || causes.length === 0) return undefined;
		const resetCredits = this.#resetCredits.get(provider);
		return { provider, causes: [...causes], ...(resetCredits === undefined ? {} : { resetCredits }) };
	}

	snapshot(now: number, mode?: QuotaGateMode): QuotaGateSnapshot {
		this.pruneExpired(now);
		const held = [...this.#holds.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([provider, causes]) => {
				const resetCredits = this.#resetCredits.get(provider);
				return { provider, causes: [...causes], ...(resetCredits === undefined ? {} : { resetCredits }) };
			});
		const resetCredits =
			this.#resetCredits.size === 0
				? undefined
				: Object.fromEntries([...this.#resetCredits.entries()].sort(([a], [b]) => a.localeCompare(b)));
		return {
			updatedAt: this.#updatedAt,
			...(mode === undefined ? {} : { mode }),
			...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
			held,
			...(resetCredits === undefined ? {} : { resetCredits }),
		};
	}
}
