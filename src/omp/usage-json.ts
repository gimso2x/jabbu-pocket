// Ported from dbc-hbin/omp-superagent src/omp-usage.ts (MIT).
//
// The saved rate-limit reset credits of an `omp usage --json` report, as the dashboard shows them.

/** Saved rate-limit reset credit inventory of one provider report (counts and soonest expiry only, no PII or text). */
export interface UsageResetCredits {
	availableCount: number;
	redeemableCount: number;
	/** Soonest expiry epoch ms among still-banked credits (excluding redeemed/expired/0-remaining). */
	soonestExpiryAt?: number;
}

const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function expiryMsOf(value: unknown): number | undefined {
	const direct = num(value);
	if (direct !== undefined) return direct;
	const text = str(value);
	if (text === undefined) return undefined;
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parses omp's `resetCredits` summary into counts and soonest expiry; returns undefined on absent, zero, or malformed data. */
export function parseResetCredits(value: unknown): UsageResetCredits | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const rawAvailable = num(record.availableCount);
	if (rawAvailable === undefined) return undefined;
	const availableCount = Math.trunc(rawAvailable);
	if (availableCount <= 0) return undefined;
	const rawRedeemable = num(record.redeemableCount);
	const redeemableCount =
		rawRedeemable === undefined ? availableCount : Math.min(availableCount, Math.max(0, Math.trunc(rawRedeemable)));
	let soonestExpiryAt: number | undefined;
	if (Array.isArray(record.credits)) {
		for (const entry of record.credits) {
			if (typeof entry !== "object" || entry === null) continue;
			const credit = entry as Record<string, unknown>;
			if (credit.remainingCount === 0 || credit.status === "redeemed" || credit.status === "expired") continue;
			const expiry = expiryMsOf(credit.expiresAt);
			if (expiry !== undefined && (soonestExpiryAt === undefined || expiry < soonestExpiryAt)) {
				soonestExpiryAt = expiry;
			}
		}
	}
	if (soonestExpiryAt === undefined) {
		soonestExpiryAt = expiryMsOf(record.soonestExpiry);
	}
	return { availableCount, redeemableCount, ...(soonestExpiryAt === undefined ? {} : { soonestExpiryAt }) };
}

/** Merges saved reset credit inventories across multiple accounts of the same provider. */
export function mergeResetCredits(entries: Iterable<UsageResetCredits>): UsageResetCredits | undefined {
	let availableCount = 0;
	let redeemableCount = 0;
	let soonestExpiryAt: number | undefined;
	for (const entry of entries) {
		if (entry.availableCount <= 0) continue;
		availableCount += entry.availableCount;
		redeemableCount += entry.redeemableCount;
		if (
			entry.soonestExpiryAt !== undefined &&
			(soonestExpiryAt === undefined || entry.soonestExpiryAt < soonestExpiryAt)
		) {
			soonestExpiryAt = entry.soonestExpiryAt;
		}
	}
	if (availableCount <= 0) return undefined;
	return { availableCount, redeemableCount, ...(soonestExpiryAt === undefined ? {} : { soonestExpiryAt }) };
}
