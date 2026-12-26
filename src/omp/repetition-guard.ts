/**
 * Content repetition-collapse guard (ported from NousResearch/hermes-agent `agent/repetition_guard.py`).
 * Detects verbatim echo/periodic loops on live `message_update` streams and on completed `stop` answers so
 * degenerate turns abort early or deliver a short error notice instead of flooding Discord with dozens of chunks.
 */

const MIN_FRAGMENT_LENGTH = 400;
const REPEAT_WINDOW = 60;
const MIN_REPEAT_COUNT = 5;
const DOMINANCE_RATIO = 0.5;
const RUNAWAY_DISTINCT_LINE_RATIO = 0.5;
const MAX_ANCHOR_SAMPLES = 32;
const MAX_ANCHOR_MATCHES = 8;

export const STOP_PATH_MIN_CHARS = 16_000;
const STREAM_TAIL_CHARS = 4 * STOP_PATH_MIN_CHARS;

export const REPETITION_ABORT_PREFIX = "repetition-loop:";
export const REPETITION_LOOP_NOTICE =
	"⚠️ 응답이 반복 루프에 빠져 중단했습니다. 같은 질문을 다시 보내거나 범위를 좁혀 요청해 주세요.";

function lineRepetitionDominated(text: string, n: number): boolean {
	const counts = new Map<string, number>();
	for (const raw of text.split(/\r?\n/)) {
		const norm = raw.trim();
		if (norm === "") continue;
		const next = (counts.get(norm) ?? 0) + 1;
		if (next >= MIN_REPEAT_COUNT && next * norm.length >= n * DOMINANCE_RATIO) return true;
		counts.set(norm, next);
	}
	return false;
}

function windowCountDominated(text: string, n: number): boolean {
	const needed = Math.max(MIN_REPEAT_COUNT, Math.ceil((n * DOMINANCE_RATIO) / REPEAT_WINDOW));
	const counts = new Map<string, number>();
	for (let i = 0; i <= n - REPEAT_WINDOW; i += 1) {
		const key = text.slice(i, i + REPEAT_WINDOW);
		const next = (counts.get(key) ?? 0) + 1;
		if (next >= needed) return true;
		counts.set(key, next);
	}
	return false;
}

function expandRun(text: string, n: number, start: number, period: number, matched: number): [number, number] {
	let left = start;
	while (left > 0 && text.charCodeAt(left - 1) === text.charCodeAt(left - 1 + period)) left -= 1;
	let right = start + matched;
	while (right + period < n && text.charCodeAt(right) === text.charCodeAt(right + period)) right += 1;
	return [left, right + period];
}

function periodicRunDominated(text: string, n: number): boolean {
	const maxStart = n - REPEAT_WINDOW;
	if (maxStart < 1) return false;
	const sampleStep = Math.max(1, Math.floor((maxStart + MAX_ANCHOR_SAMPLES - 2) / (MAX_ANCHOR_SAMPLES - 1)));
	const sampleStarts: number[] = [];
	for (let s = 0; s <= maxStart; s += sampleStep) sampleStarts.push(s);
	if (sampleStarts.at(-1) !== maxStart) sampleStarts.push(maxStart);

	const rejected: Array<[number, number, number]> = [];
	for (const start of sampleStarts) {
		const anchor = text.slice(start, start + REPEAT_WINDOW);
		let searchFrom = start + 1;
		for (let m = 0; m < MAX_ANCHOR_MATCHES; m += 1) {
			const match = text.indexOf(anchor, searchFrom);
			if (match < 0) break;
			const period = match - start;
			searchFrom = match + 1;
			if (rejected.some(([lo, hi, p]) => lo <= start && start < hi && period % p === 0)) continue;
			const [left, right] = expandRun(text, n, start, period, REPEAT_WINDOW);
			if (right - left >= MIN_REPEAT_COUNT * period && right - left >= n * DOMINANCE_RATIO) return true;
			rejected.push([left, right, period]);
		}
	}
	return false;
}

/** True when a contiguous or periodic exact repeat covers at least half of `text`. Fail-open below 400 chars. */
export function isRepetitionDominated(text: string): boolean {
	const n = text.length;
	if (n < MIN_FRAGMENT_LENGTH) return false;
	return lineRepetitionDominated(text, n) || windowCountDominated(text, n) || periodicRunDominated(text, n);
}

/**
 * Stricter than `isRepetitionDominated`: when line structure is present (5+ non-empty lines), distinct lines must
 * stay at or below half of total lines so legitimate batch SQL/table output passes.
 */
export function isRunawayRepetition(text: string): boolean {
	if (!isRepetitionDominated(text)) return false;
	const lines: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const trimmed = raw.trim();
		if (trimmed !== "") lines.push(trimmed);
	}
	if (lines.length < MIN_REPEAT_COUNT) return true;
	return new Set(lines).size <= lines.length * RUNAWAY_DISTINCT_LINE_RATIO;
}

/** Replaces a completed runaway answer (>= `STOP_PATH_MIN_CHARS`) with `REPETITION_LOOP_NOTICE`. */
export function guardRunawayAnswer(text: string, onRunaway?: (chars: number) => void): string {
	if (text.length < STOP_PATH_MIN_CHARS || !isRunawayRepetition(text)) return text;
	onRunaway?.(text.length);
	return REPETITION_LOOP_NOTICE;
}

/** Extracts concatenated `text` and `thinking` channels from an assistant `message_update` payload. */
export function extractMessageChannels(message: unknown): { text: string; thinking: string } {
	if (typeof message !== "object" || message === null) return { text: "", thinking: "" };
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return { text: content, thinking: "" };
	if (!Array.isArray(content)) return { text: "", thinking: "" };
	let text = "";
	let thinking = "";
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const {
			type,
			text: partText,
			thinking: partThinking,
		} = part as { type?: unknown; text?: unknown; thinking?: unknown };
		if (type === "text" && typeof partText === "string") text += partText;
		else if (type === "thinking" && typeof partThinking === "string") thinking += partThinking;
	}
	return { text, thinking };
}

/**
 * Streaming repetition watch over accumulated channel snapshots (`message_update`). Checks start at
 * `STOP_PATH_MIN_CHARS`, double up to `STREAM_TAIL_CHARS` (64k), and check only the tail so work stays bounded.
 */
export class RunawayStreamWatch {
	#nextCheck = STOP_PATH_MIN_CHARS;
	#lastLength = 0;

	observe(accumulated: string): boolean {
		const len = accumulated.length;
		if (len < this.#lastLength) this.#nextCheck = STOP_PATH_MIN_CHARS;
		this.#lastLength = len;
		if (len < this.#nextCheck) return false;
		this.#nextCheck = len + Math.min(len, STREAM_TAIL_CHARS);
		const tail = len <= STREAM_TAIL_CHARS ? accumulated : accumulated.slice(-STREAM_TAIL_CHARS);
		return isRunawayRepetition(tail);
	}

	reset(): void {
		this.#nextCheck = STOP_PATH_MIN_CHARS;
		this.#lastLength = 0;
	}
}

export const TOOL_CALL_REPEAT_LIMIT = 16;
const STABLE_TOOL_ARGS_MAX_DEPTH = 32;

function stableToolArgs(value: unknown, depth = 0): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (depth >= STABLE_TOOL_ARGS_MAX_DEPTH) return '"…"';
	if (Array.isArray(value)) return `[${value.map((item) => stableToolArgs(item, depth + 1)).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableToolArgs(record[key], depth + 1)}`)
		.join(",")}}`;
}

export interface RepeatedToolCallHit {
	toolName: string;
	count: number;
}

/**
 * Counts consecutive identical completed `toolCall` blocks inside a single assistant reply (`message_update`).
 * Turns off on interleaved `toolcall_delta` frames so incomplete calls are never misjudged.
 */
export class RepeatedToolCallWatch {
	#armed = true;
	#activeIndex: number | undefined;
	#checkedToolCalls = 0;

	observe(message: unknown, assistantMessageEvent?: unknown): RepeatedToolCallHit | undefined {
		if (!this.#armed) return undefined;
		let eventType: string | undefined;
		let contentIndex: number | undefined;
		if (typeof assistantMessageEvent === "object" && assistantMessageEvent !== null) {
			const evt = assistantMessageEvent as { type?: unknown; contentIndex?: unknown };
			if (typeof evt.type === "string") eventType = evt.type;
			if (typeof evt.contentIndex === "number") contentIndex = evt.contentIndex;
		}
		if (eventType === "toolcall_start" && contentIndex !== undefined) {
			this.#activeIndex = contentIndex;
		} else if (eventType === "toolcall_delta" && contentIndex !== undefined) {
			if (this.#activeIndex !== undefined && contentIndex !== this.#activeIndex) {
				this.#armed = false;
			}
			return undefined;
		} else if (eventType === "toolcall_end" && contentIndex !== undefined) {
			this.#activeIndex = undefined;
		}

		if (typeof message !== "object" || message === null) return undefined;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) return undefined;
		const endExclusive =
			eventType === "toolcall_start" && contentIndex !== undefined
				? Math.min(contentIndex, content.length)
				: content.length;

		let settledCount = 0;
		for (let i = 0; i < endExclusive; i += 1) {
			const part = content[i];
			if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "toolCall") {
				settledCount += 1;
			}
		}
		if (settledCount <= this.#checkedToolCalls) return undefined;
		this.#checkedToolCalls = settledCount;

		let lastKey = "";
		let run = 0;
		for (let i = 0; i < endExclusive; i += 1) {
			const part = content[i];
			if (typeof part !== "object" || part === null || (part as { type?: unknown }).type !== "toolCall") {
				lastKey = "";
				run = 0;
				continue;
			}
			const toolPart = part as { name?: unknown; arguments?: unknown };
			if (
				typeof toolPart.name !== "string" ||
				toolPart.name === "" ||
				!("arguments" in toolPart) ||
				toolPart.arguments === undefined
			) {
				lastKey = "";
				run = 0;
				continue;
			}
			const key = `${toolPart.name}\0${stableToolArgs(toolPart.arguments)}`;
			if (key === lastKey) {
				run += 1;
			} else {
				lastKey = key;
				run = 1;
			}
			if (run >= TOOL_CALL_REPEAT_LIMIT) {
				return { toolName: toolPart.name, count: run };
			}
		}
		return undefined;
	}

	reset(): void {
		this.#armed = true;
		this.#activeIndex = undefined;
		this.#checkedToolCalls = 0;
	}
}
