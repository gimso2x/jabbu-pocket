// 쿼터 게이트 스냅샷(`<home>/quota-gate.json`) 영속화와 3-way 보수적 로더.
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { QuotaGateMode } from "../config";
import { defined, entriesOf, list, num, rec, str } from "../omp/type-guards";
import type { UsageResetCredits } from "../omp/usage-json";
import { loadJsonFileState, type StateLoadResult } from "./state-load";

export interface ProviderHoldCause {
	provider: string;
	label: string;
	windowId?: string;
	usedPct: number;
	releaseAt: number;
}

export interface ProviderHold {
	provider: string;
	causes: readonly ProviderHoldCause[];
	resetCredits?: UsageResetCredits;
}

export interface QuotaGateSnapshot {
	updatedAt: number | null;
	mode?: QuotaGateMode;
	lastError?: string;
	held: ProviderHold[];
	resetCredits?: Record<string, UsageResetCredits>;
}

export function quotaGatePath(homeDir: string): string {
	return join(homeDir, "quota-gate.json");
}

function parseResetCreditsEntry(raw: unknown): UsageResetCredits | undefined {
	const entry = rec(raw);
	const availableCount = Math.trunc(num(entry.availableCount) ?? 0);
	const redeemable = num(entry.redeemableCount);
	if (availableCount < 1 || redeemable === undefined) return undefined;
	const redeemableCount = Math.min(availableCount, Math.max(0, Math.trunc(redeemable)));
	return defined({ availableCount, redeemableCount, soonestExpiryAt: num(entry.soonestExpiryAt) });
}

const isLiveCause = (raw: unknown, now: number): raw is ProviderHoldCause => {
	const cause = rec(raw);
	return (
		str(cause.provider) !== undefined &&
		str(cause.label) !== undefined &&
		num(cause.usedPct) !== undefined &&
		(num(cause.releaseAt) ?? now) > now
	);
};

const QUOTA_GATE_MODES = ["hold", "warn"] as const satisfies readonly QuotaGateMode[];

function parseGateSnapshot(raw: unknown, now: number): QuotaGateSnapshot | undefined {
	const parsed = rec(raw);
	if (!Array.isArray(parsed.held)) return undefined;
	const held = parsed.held.flatMap((entry: unknown): ProviderHold[] => {
		const provider = str(rec(entry).provider);
		const causes = list(rec(entry).causes).filter((cause) => isLiveCause(cause, now));
		if (provider === undefined || causes.length === 0) return [];
		return [defined({ provider, causes, resetCredits: parseResetCreditsEntry(rec(entry).resetCredits) })];
	});
	const resetCredits: Record<string, UsageResetCredits> = {};
	for (const [provider, value] of entriesOf(parsed.resetCredits)) {
		const entry = parseResetCreditsEntry(value);
		const key = provider.trim().toLowerCase();
		if (key !== "" && entry !== undefined) resetCredits[key] = entry;
	}
	return defined({
		updatedAt: num(parsed.updatedAt) ?? null,
		mode: QUOTA_GATE_MODES.find((mode) => mode === parsed.mode),
		lastError: str(parsed.lastError) || undefined,
		held,
		resetCredits: Object.keys(resetCredits).length === 0 ? undefined : resetCredits,
	});
}

/** 3-way 쿼터 게이트 스냅샷 로더(missing / ok / unreadable). */
export function loadQuotaGateSnapshot(homeDir: string, now: number): StateLoadResult<QuotaGateSnapshot> {
	return loadJsonFileState(quotaGatePath(homeDir), (raw) => parseGateSnapshot(raw, now));
}

/** 저장된 쿼터 게이트 스냅샷을 읽고 만료된 원인을 정리한다. 손상 시 lastError에 원인을 남긴다. */
export function readQuotaGateSnapshot(homeDir: string, now: number): QuotaGateSnapshot {
	const res = loadQuotaGateSnapshot(homeDir, now);
	if (res.kind === "ok") return res.value;
	if (res.kind === "unreadable")
		return { updatedAt: null, lastError: `quota-gate.json unreadable: ${res.detail}`, held: [] };
	return { updatedAt: null, held: [] };
}

export function writeQuotaGateSnapshot(homeDir: string, snapshot: QuotaGateSnapshot): void {
	writeFileAtomic(
		quotaGatePath(homeDir),
		`${JSON.stringify(snapshot, null, "	")}
`,
		PRIVATE_DURABLE,
	);
}
