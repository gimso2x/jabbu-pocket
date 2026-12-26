import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { isUserInput, userInputText } from "../core/turn-entry";
import { iterJsonlRecords, readJsonlRecords, readJsonlRecordsCounted } from "../omp/jsonl";
import { isRecord } from "../omp/type-guards";
import { byteLength, maskPersonal, redact } from "../redact";
import { maskingReplacer } from "../redact-json";
import type { TraceInput, TraceSpan } from "./trace";
import { splitTurnPrompt } from "./trace-prompt";

export { splitTurnPrompt } from "./trace-prompt";

export { iterJsonlRecords, readJsonlRecords, readJsonlRecordsCounted };

/**
 * An omp session transcript as spans on a turn's clock; text fields leave masked and cut.
 */

/** Spans kept per transcript (the newest ones); a longer turn says `truncated`. */
const SPAN_LIMIT = 400;
/** Sub-agents of sub-agents are read this deep. */
const DEPTH_LIMIT = 2;
const DETAIL_CHARS = 60;
const ERROR_CHARS = 160;
export const BRIEF_PREVIEW_CHARS = 120;

type Json = Record<string, unknown>;
const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
/** Secrets, then personal data, then the cut: a cut never leaves half of a masked shape. */
export const maskText = (value: string): string => maskPersonal(redact(value));
export const oneLineText = (value: unknown, limit: number): string | undefined => {
	if (typeof value !== "string") return undefined;
	const line = maskText(value).replace(/\s+/g, " ").trim();
	if (line === "") return undefined;
	return line.length > limit ? `${cutCodePointSafe(line, limit - 1)}…` : line;
};
const text = oneLineText;

/** The text parts of a session message (a string content counts as one part). */
export function messageText(message: Json): string {
	if (typeof message.content === "string") return message.content;
	return (Array.isArray(message.content) ? message.content : [])
		.filter((part): part is Json => isRecord(part) && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

/** The first owner request with text of a session file (what its agent was told to do): its size and masked first words. */
export function readBrief(file: string): { text: string; bytes: number; preview: string } | undefined {
	for (const entry of iterJsonlRecords(file)) {
		const body = userInputText(entry, messageText);
		if (body === undefined || body.trim() === "") continue;
		return { text: body, bytes: byteLength(body), preview: oneLineText(body, BRIEF_PREVIEW_CHARS) ?? "" };
	}
	return undefined;
}

/** The part of the session that belongs to the turn. */
export interface TranscriptWindow {
	from: number;
	to: number;
	live: boolean;
	origin: number;
}
interface Scope {
	depth: number;
	prefix: string;
}
export interface Transcript {
	spans: TraceSpan[];
	first?: number;
	lastIn?: number | undefined;
	model?: string;
	ending?: "stop" | "failed";
	truncated: boolean;
	/** Complete lines of this file that could not be parsed (a torn last line is not counted). */
	droppedLines?: number;
	inputs?: TraceInput[];
}

/** When the last owner request of a session was written (undefined: no such request). */
export function lastUserAt(records: Json[]): number | undefined {
	let at: number | undefined;
	for (const entry of records) {
		const time = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
		if (isUserInput(entry) && !Number.isNaN(time)) at = time;
	}
	return at;
}

/**
 * How a session ended after `entry`, given how it stood before: the last model call's `stop` or `error`/`aborted`. A
 * user input after a `stop` starts it again; a failure stays.
 */
export function subEndingAfter(ending: Transcript["ending"], entry: Json): Transcript["ending"] {
	if (isUserInput(entry)) return ending === "stop" ? undefined : ending;
	const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
	if (message?.role !== "assistant") return ending;
	if (message.stopReason === "stop") return "stop";
	return message.stopReason === "error" || message.stopReason === "aborted" ? "failed" : undefined;
}

/** A model call: from its request to its `completedAt` (the record's own time when that is missing). */
function modelSpan(message: Json, at: number, origin: number): Omit<TraceSpan, "id"> {
	const usage = isRecord(message.usage) ? message.usage : {};
	const calls = Array.isArray(message.content)
		? message.content.filter((part) => isRecord(part) && part.type === "toolCall").map((part) => String(part.name))
		: [];
	const failed = message.stopReason === "error" || message.stopReason === "aborted";
	const end = num(message.completedAt) ?? at;
	const model = typeof message.model === "string" ? message.model : "model";
	const input = num(usage.input) ?? 0;
	const cacheRead = num(usage.cacheRead) ?? 0;
	const cacheWrite = num(usage.cacheWrite) ?? 0;
	const tokensIn = input + cacheRead + cacheWrite;
	const cost = isRecord(usage.cost) ? num(usage.cost.total) : undefined;
	const error = failed ? text(message.errorMessage, ERROR_CHARS) : undefined;
	const detail = calls.length > 0 ? `→ ${calls.join(" · ")}` : message.stopReason === "stop" ? "답변" : undefined;
	return {
		name: model,
		kind: "llm",
		status: failed ? "failed" : "done",
		start: (num(message.timestamp) ?? end - (num(message.duration) ?? 0)) - origin,
		end: end - origin,
		model,
		...(detail === undefined ? {} : { detail }),
		...(tokensIn > 0 ? { tokensIn } : {}),
		...(input > 0 ? { tokensInput: input } : {}),
		...(cacheRead > 0 ? { cacheRead } : {}),
		...(cacheWrite > 0 ? { cacheWrite } : {}),
		...(num(usage.output) === undefined ? {} : { tokensOut: num(usage.output) }),
		...(cost === undefined ? {} : { cost }),
		...(error === undefined ? {} : { error }),
	};
}

/** `key: value` pairs, masked per field; a string value shows bare, anything else as JSON. */
const argsText = (args: unknown): string => {
	if (!isRecord(args)) return typeof args === "string" ? args : "";
	const mask = maskingReplacer();
	return Object.entries(args)
		.filter(([k]) => k !== "i")
		.map(([k, v]) => {
			const shown = mask.call(args, k, v);
			return `${redact(k)}: ${typeof shown === "string" ? shown : JSON.stringify(shown, mask)}`;
		})
		.join(" · ");
};

/** A tool span for one `toolCall` part, starting when its model call ended (`start` is already on the turn's clock). */
function toolSpan(part: Json, start: number, prefix: string): TraceSpan | undefined {
	if (!isRecord(part) || part.type !== "toolCall" || typeof part.id !== "string") return undefined;
	const intent = isRecord(part.arguments) ? text(part.arguments.i, DETAIL_CHARS) : undefined;
	const rawArgs = argsText(part.arguments);
	const argsPreview = rawArgs === "" ? undefined : oneLineText(rawArgs, 240);
	return {
		id: `${prefix}${part.id}`,
		name: typeof part.name === "string" ? part.name : "tool",
		kind: "tool",
		status: "running",
		start,
		...(intent === undefined ? {} : { detail: intent }),
		...(argsPreview !== undefined && argsPreview !== intent ? { argsPreview } : {}),
	};
}

/** Fill a tool span from its result message; `endAt` is the result time, or the window end for a late result. */
function applyToolResult(tool: TraceSpan, message: Json, origin: number, endAt: number): void {
	tool.end = endAt - origin;
	tool.status = message.isError === true ? "failed" : "done";
	const body = messageText(message);
	tool.resultBytes = byteLength(body);
	const truncation =
		isRecord(message.details) && isRecord(message.details.truncation) ? message.details.truncation : undefined;
	if (truncation?.truncated === true) {
		tool.truncated = {
			by: typeof truncation.truncatedBy === "string" ? truncation.truncatedBy : "",
			shownLines: num(truncation.outputLines) ?? 0,
			totalLines: num(truncation.totalLines) ?? 0,
		};
	}
	const first = Array.isArray(message.content) ? message.content.find(isRecord) : undefined;
	const error = tool.status === "failed" ? text(first?.text, ERROR_CHARS) : undefined;
	if (error !== undefined) tool.error = error;
	const resPrev = oneLineText(body, 240);
	if (resPrev !== undefined && resPrev !== error) tool.resultPreview = resPrev;
}

/** One transcript's spans inside the window, with its sub-agents (the `<stem>/*.jsonl` beside it) as children. */
export function readTranscript(
	file: string,
	window: TranscriptWindow,
	scope: Scope = { depth: 0, prefix: "" },
	parsed?: Json[],
): Transcript {
	const { origin } = window;
	const result: Transcript = { spans: [], truncated: false };
	const calls = new Map<string, TraceSpan>();
	let tail: "model" | "other" = "other";
	let lastIn: number | undefined;
	const counted = parsed === undefined ? readJsonlRecordsCounted(file) : undefined;
	const records = counted?.records ?? parsed ?? [];
	if (counted !== undefined && counted.droppedLines > 0) result.droppedLines = counted.droppedLines;
	const answeredAt: number[] = [];
	let compacted: number | undefined;
	// A tool asked before the turn whose result lands inside it: its call is outside the window, so without this
	// the result would be dropped with the call never registered. Only materialised when its result arrives.
	const before = new Map<string, TraceSpan>();
	for (const entry of records) {
		const at = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
		if (Number.isNaN(at) || at >= window.from) continue;
		const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		const end = modelSpan(message, at, origin).end ?? 0;
		for (const part of message.content) {
			if (!isRecord(part) || typeof part.id !== "string") continue;
			const tool = toolSpan(part, Math.max(0, end), scope.prefix);
			if (tool !== undefined) before.set(part.id, tool);
		}
	}
	for (const [index, entry] of records.entries()) {
		const at = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
		if (Number.isNaN(at)) continue;
		result.first ??= at;
		if (entry.type === "model_change" && typeof entry.model === "string") result.model = entry.model;
		if (at < window.from || at > window.to) continue;
		if (entry.type === "compaction") {
			const kept = typeof entry.firstKeptEntryId === "string" ? entry.firstKeptEntryId : undefined;
			const keptAt = kept === undefined ? -1 : records.findIndex((record) => record.id === kept);
			compacted = answeredAt.filter((resultAt) => keptAt < 0 || resultAt < keptAt).length;
			const before = num(entry.tokensBefore);
			const after = num(entry.tokensAfter);
			const size =
				before === undefined && after === undefined
					? ""
					: ` ${before === undefined ? "?" : `${Math.round(before / 1000)}k`}→${after === undefined ? "?" : `${Math.round(after / 1000)}k`}`;
			const method = oneLineText(entry.method, DETAIL_CHARS);
			result.spans.push({
				id: `${scope.prefix}${typeof entry.id === "string" ? entry.id : `c${index}`}`,
				name: `압축${size}${method === undefined ? "" : ` · ${method}`}`,
				kind: "compaction",
				status: "done",
				start: at - origin,
				end: at - origin,
			});
			continue;
		}
		result.ending = subEndingAfter(result.ending, entry);
		const sent = userInputText(entry, messageText);
		if (sent !== undefined) {
			lastIn = at;
			tail = "other";
			if (scope.depth === 0 && result.inputs === undefined && sent.trim() !== "") result.inputs = splitTurnPrompt(sent);
			continue;
		}
		const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
		if (message === undefined) continue;
		lastIn = at;
		if (message.role === "assistant") {
			const span: TraceSpan = {
				id: `${scope.prefix}${typeof entry.id === "string" ? entry.id : `m${result.spans.length}`}`,
				...modelSpan(message, at, origin),
			};
			if (compacted !== undefined) {
				span.compactedTools = compacted;
				compacted = undefined;
			}
			result.spans.push(span);
			tail = "model";
			for (const part of Array.isArray(message.content) ? message.content : []) {
				if (!isRecord(part) || typeof part.id !== "string") continue;
				const tool = toolSpan(part, span.end ?? span.start, scope.prefix);
				if (tool === undefined) continue;
				calls.set(part.id, tool);
				result.spans.push(tool);
			}
		} else if (message.role === "toolResult") {
			tail = "other";
			let tool = typeof message.toolCallId === "string" ? calls.get(message.toolCallId) : undefined;
			if (tool === undefined && typeof message.toolCallId === "string") {
				tool = before.get(message.toolCallId);
				if (tool !== undefined) {
					calls.set(message.toolCallId, tool);
					result.spans.push(tool);
				}
			}
			if (tool === undefined) continue;
			applyToolResult(tool, message, origin, at);
			answeredAt.push(index);
		}
	}
	// A tool call never answered ran out with the turn (an abort, a restart); only a live turn keeps it running.
	// A result that exists past the window still answers it: done with the real outcome, ending at the window end.
	for (const [id, tool] of calls) {
		if (tool.status !== "running" || window.live) continue;
		const later = records.find((entry) => {
			const at = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
			if (Number.isNaN(at) || at <= window.to) return false;
			const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
			return message?.role === "toolResult" && message.toolCallId === id;
		});
		if (later !== undefined && isRecord(later.message)) {
			const at = Date.parse(typeof later.timestamp === "string" ? later.timestamp : "");
			applyToolResult(tool, later.message, origin, Math.min(at, window.to));
			continue;
		}
		tool.status = "failed";
		tool.end = Math.max(tool.start, (lastIn ?? origin) - origin);
	}
	// omp writes a model call when it ends: after a tool result the next one is being generated right now.
	const waiting = [...calls.values()].some((tool) => tool.status === "running");
	if (window.live && scope.depth === 0 && tail === "other" && !waiting && lastIn !== undefined) {
		const name = result.model ?? "model";
		result.spans.push({
			id: `${scope.prefix}pending-model`,
			name,
			kind: "llm",
			status: "running",
			start: lastIn - origin,
			detail: "응답 생성 중",
		});
	}
	result.lastIn = lastIn;
	if (scope.depth < DEPTH_LIMIT) result.spans.push(...subAgents(file.replace(/\.jsonl$/, ""), window, scope));
	result.spans.sort((a, b) => a.start - b.start);
	// A main model call that began before the dispatch belongs to this turn from 0, as worker calls already do.
	if (scope.depth === 0) {
		for (const span of result.spans) if (span.kind === "llm" && span.start < 0) span.start = 0;
	}
	if (result.spans.length > SPAN_LIMIT) {
		result.spans = result.spans.slice(-SPAN_LIMIT);
		result.truncated = true;
	}
	return result;
}

/** The sub-agents a transcript started (`<stem>/<name>.jsonl`) that wrote a message inside the window. */
function subAgents(dir: string, window: TranscriptWindow, parent: Scope): TraceSpan[] {
	if (!existsSync(dir)) return [];
	const out: TraceSpan[] = [];
	for (const file of readdirSync(dir).sort()) {
		if (!file.endsWith(".jsonl")) continue;
		const name = file.slice(0, -".jsonl".length);
		const id = `${parent.prefix}agent:${name}`;
		const sub = readTranscript(join(dir, file), window, { depth: parent.depth + 1, prefix: `${id}/` });
		if (sub.first === undefined || sub.lastIn === undefined) continue;
		const running = window.live && sub.ending === undefined;
		const brief = readBrief(join(dir, file));
		out.push({
			id,
			name,
			kind: "subagent",
			status: sub.ending === "failed" ? "failed" : running ? "running" : "done",
			start: Math.max(sub.first, window.from) - window.origin,
			...(running ? {} : { end: sub.lastIn - window.origin }),
			...(sub.model === undefined ? {} : { detail: sub.model, model: sub.model }),
			...(brief === undefined ? {} : { briefBytes: brief.bytes, briefPreview: brief.preview }),
			children: sub.spans,
		});
	}
	return out;
}
