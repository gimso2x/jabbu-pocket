import { redact } from "../redact";
import { maskingReplacer } from "../redact-json";
import { stripOmpRepeatNote } from "./stuck-note";

/** Character cap for a single-line argument summary in a stuck-loop steer. */
const STUCK_ARGS_SUMMARY_MAX = 200;
/** Character cap for a single-line result summary in a stuck-loop steer. */
const STUCK_RESULT_SUMMARY_MAX = 160;
/** Nesting kept in a fingerprint; deeper parts hash as one marker, so a runaway output cannot overflow the stack. */
const STABLE_MAX_DEPTH = 100;

export function hasContent(result: unknown): result is { content: unknown } {
	return result !== null && typeof result === "object" && "content" in result;
}

function partText(part: unknown): string | undefined {
	return part !== null && typeof part === "object" && "text" in part && typeof part.text === "string"
		? part.text
		: undefined;
}

export function stripRepeatNote(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((part: unknown) => {
		const text = partText(part);
		return text !== undefined && part !== null && typeof part === "object" && "type" in part && part.type === "text"
			? { ...part, text: stripOmpRepeatNote(text) }
			: part;
	});
}

export function resultText(result: unknown): string {
	if (!hasContent(result) || !Array.isArray(result.content)) return typeof result === "string" ? result : "";
	return result.content.map((part: unknown) => partText(part) ?? "").join("\n");
}

/**
 * JSON with sorted keys: equal objects give equal strings. `mask` rewrites each child, for shown text only: the
 * repeat fingerprint passes none, so calls differing in a secret stay different.
 */
export function stable(value: unknown, depth = 0, mask?: ReturnType<typeof maskingReplacer>): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (depth >= STABLE_MAX_DEPTH) return '"…"';
	const record = value as Record<string, unknown>;
	const child = (key: string): string =>
		stable(mask ? mask.call(record, key, record[key]) : record[key], depth + 1, mask);
	if (Array.isArray(value)) return `[${value.map((_, index) => child(String(index))).join(",")}]`;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${child(key)}`)
		.join(",")}}`;
}

/** Redacts secrets first, collapses whitespace to one line, and clips without splitting surrogate pairs. */
function summarizeStuckText(raw: string, maxChars: number): string | undefined {
	const clean = redact(raw).replace(/\s+/g, " ").trim();
	if (clean === "") return undefined;
	if (clean.length <= maxChars) return clean;
	const cut = Math.max(1, maxChars - 1);
	let head = clean.slice(0, cut);
	if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
	return `${head}…`;
}

/** Single-line redacted summary of repeated call arguments, or `undefined` when absent. */
export function summarizeStuckArgs(args: unknown): string | undefined {
	if (args === undefined) return undefined;
	const mask = maskingReplacer();
	return summarizeStuckText(stable(mask.call({ "": args }, "", args), 0, mask), STUCK_ARGS_SUMMARY_MAX);
}

/** Single-line redacted summary of a repeated tool result with omp's counter note stripped. */
export function summarizeStuckResult(result: unknown): string | undefined {
	return summarizeStuckText(stripOmpRepeatNote(resultText(result)), STUCK_RESULT_SUMMARY_MAX);
}

/** Formats the steer prompt sent when a repeated-loop threshold is hit, appending redacted summaries when present. */
export function formatStuckSteerText(
	toolName: string,
	count: number,
	summary?: { argsSummary?: string; resultSummary?: string },
): string {
	const base = `[jabbu 알림] 같은 인자로 ${toolName}을(를) ${count}번 불렀는데 결과가 그대로입니다. 이 단계를 되풀이하지 말고 방법을 바꾸세요. 정말 할 수 없으면 멈추고 어디서 막혔는지, 누가 무엇을 해야 하는지 말하세요.`;
	const argsLine =
		summary?.argsSummary === undefined ? undefined : summarizeStuckText(summary.argsSummary, STUCK_ARGS_SUMMARY_MAX);
	const resultLine =
		summary?.resultSummary === undefined
			? undefined
			: summarizeStuckText(summary.resultSummary, STUCK_RESULT_SUMMARY_MAX);
	const details = [
		...(argsLine === undefined ? [] : [`- 인자: ${argsLine}`]),
		...(resultLine === undefined ? [] : [`- 결과: ${resultLine}`]),
	];
	return details.length === 0 ? base : `${base}\n${details.join("\n")}`;
}

/** Formats the failure reason of a turn aborted for a tool repeat loop. */
export function formatStuckCancelReason(code: string, toolName: string, count: number, steeredCount?: number): string {
	const base = `${code}: 같은 ${toolName} 호출 ${count}번, 결과 그대로`;
	return steeredCount === undefined ? base : `${base} (턴당 반복 경고 ${steeredCount}회 초과)`;
}
