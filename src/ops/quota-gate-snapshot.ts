// 쿼터 게이트 스냅샷(`<home>/quota-gate.json`) 영속화와 3-way 보수적 로더.
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { QuotaGateMode } from "../config-quota";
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
}

export interface QuotaGateSnapshot {
	updatedAt: number | null;
	mode?: QuotaGateMode;
	lastError?: string;
	held: ProviderHold[];
}

export function quotaGatePath(homeDir: string): string {
	return join(homeDir, "quota-gate.json");
}

function parseGateSnapshot(raw: unknown, now: number): QuotaGateSnapshot | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const parsed = raw as Partial<QuotaGateSnapshot>;
	if (!Array.isArray(parsed.held)) return undefined;
	const updatedAt = typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null;
	const mode: QuotaGateMode | undefined = parsed.mode === "hold" || parsed.mode === "warn" ? parsed.mode : undefined;
	const lastError = typeof parsed.lastError === "string" && parsed.lastError !== "" ? parsed.lastError : undefined;
	const held: ProviderHold[] = [];
	for (const entry of parsed.held) {
		if (typeof entry !== "object" || entry === null || typeof entry.provider !== "string") continue;
		const causes = Array.isArray(entry.causes)
			? entry.causes.filter(
					(c): c is ProviderHoldCause =>
						typeof c === "object" &&
						c !== null &&
						typeof c.provider === "string" &&
						typeof c.label === "string" &&
						typeof c.usedPct === "number" &&
						Number.isFinite(c.usedPct) &&
						typeof c.releaseAt === "number" &&
						Number.isFinite(c.releaseAt) &&
						c.releaseAt > now,
				)
			: [];
		if (causes.length > 0) held.push({ provider: entry.provider, causes });
	}
	return {
		updatedAt,
		...(mode === undefined ? {} : { mode }),
		...(lastError === undefined ? {} : { lastError }),
		held,
	};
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
