import type { OmpUsage } from "./driver";
import { isRecord } from "./type-guards";

/**
 * Provider of the assistant entries the agy drivers write. Their `usage` sums every model step of one prompt reply
 * (one jabbu turn), not one model call.
 */
export const AGY_PROVIDER = "agy";

// ---- ACP payloads ----

/** One `configOptions` entry (`model`, `thought_level`, `mode`) with its offered values. */
export interface AcpConfigOption {
	id: string;
	currentValue?: string;
	values: string[];
}

export const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
export const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);
export const recordOf = (value: unknown): Record<string, unknown> | undefined => (isRecord(value) ? value : undefined);

/** ACP prompt `usage` → omp `Usage`; agy reports no cost, so `cost` stays unset. */
export function acpUsageOf(value: unknown): OmpUsage | undefined {
	const usage = recordOf(value);
	if (usage === undefined) return undefined;
	const fields = {
		input: num(usage.inputTokens),
		output: num(usage.outputTokens),
		cacheRead: num(usage.cachedReadTokens),
		cacheWrite: num(usage.cachedWriteTokens),
	};
	const present = Object.entries(fields).filter(([, value]) => value !== undefined);
	if (present.length === 0) return undefined;
	return Object.fromEntries(present) as OmpUsage;
}

export function configOptionsOf(value: unknown): AcpConfigOption[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter(isRecord).map((option) => ({
		id: str(option.id) ?? "",
		...(str(option.currentValue) === undefined ? {} : { currentValue: str(option.currentValue) }),
		values: (Array.isArray(option.options) ? option.options.filter(isRecord) : []).flatMap((o) => str(o.value) ?? []),
	}));
}

/** Tool output: agy's `rawOutput.output`, else the text of its `content` blocks; undefined when it sent none. */
export function toolOutputOf(update: Record<string, unknown>): string | undefined {
	const raw = recordOf(update.rawOutput);
	if (raw !== undefined && typeof raw.output === "string") return raw.output;
	if (!Array.isArray(update.content)) return undefined;
	const texts = update.content.flatMap((block) => {
		const inner = recordOf(recordOf(block)?.content);
		return inner?.type === "text" && typeof inner.text === "string" ? [inner.text] : [];
	});
	return texts.length === 0 ? undefined : texts.join("\n");
}
