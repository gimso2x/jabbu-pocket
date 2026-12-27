import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { isUserInput, userInputText } from "../core/turn-entry";
import { iterJsonlRecords, type Json, readJsonlRecords, readJsonlRecordsCounted } from "../omp/jsonl";
import { isRecord, num, rec, str } from "../omp/type-guards";
import { byteLength, maskPersonal, redact } from "../redact";
import { maskingReplacer } from "../redact-json";
import { contentOf, messageOf, textOf, timeOf } from "./session-records";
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
const PREVIEW_CHARS = 240;
export const BRIEF_PREVIEW_CHARS = 120;

/** Secrets, then personal data, then the cut: a cut never leaves half of a masked shape. */
export const maskText = (value: string): string => maskPersonal(redact(value));
export const oneLineText = (value: unknown, limit: number): string | undefined => {
	if (typeof value !== "string") return undefined;
	const line = maskText(value).replace(/\s+/g, " ").trim();
	if (line === "") return undefined;
	return line.length > limit ? `${cutCodePointSafe(line, limit - 1)}…` : line;
};

/** The first owner request with text of a session file (what its agent was told to do): its size and masked first words. */
export function readBrief(file: string): { text: string; bytes: number; preview: string } | undefined {
	for (const entry of iterJsonlRecords(file)) {
		const body = userInputText(entry, textOf);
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
	ending?: "stop" | "failed" | undefined;
	truncated: boolean;
	/** Complete lines of this file that could not be parsed (a torn last line is not counted). */
	droppedLines?: number;
	inputs?: TraceInput[];
}

/** When the last owner request of a session was written (undefined: no such request). */
export const lastUserAt = (records: Json[]): number | undefined =>
	records
		.filter(isUserInput)
		.map(timeOf)
		.findLast((time) => !Number.isNaN(time));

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
function modelSpan(message: Json, at: number, origin: number): Omit<TraceSpan, "id"> & { end: number } {
	const usage = rec(message.usage);
	const calls = contentOf(message).filter((part) => part.type === "toolCall");
	const failed = message.stopReason === "error" || message.stopReason === "aborted";
	const end = num(message.completedAt) ?? at;
	const model = str(message.model) ?? "model";
	const [input = 0, cacheRead = 0, cacheWrite = 0] = [usage.input, usage.cacheRead, usage.cacheWrite].map(num);
	const asked = `→ ${calls.map((part) => String(part.name)).join(" · ")}`;
	return {
		name: model,
		kind: "llm",
		status: failed ? "failed" : "done",
		start: (num(message.timestamp) ?? end - (num(message.duration) ?? 0)) - origin,
		end: end - origin,
		model,
		detail: calls.length > 0 ? asked : message.stopReason === "stop" ? "답변" : undefined,
		tokensIn: positive(input + cacheRead + cacheWrite),
		tokensInput: positive(input),
		cacheRead: positive(cacheRead),
		cacheWrite: positive(cacheWrite),
		tokensOut: num(usage.output),
		cost: num(rec(usage.cost).total),
		error: failed ? oneLineText(message.errorMessage, ERROR_CHARS) : undefined,
	};
}

const positive = (value: number): number | undefined => (value > 0 ? value : undefined);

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

/** A tool span per `toolCall` part of a model call, by call id, starting when that call ended (`start` is already on the turn's clock). */
const toolSpans = (message: Json, start: number, prefix: string): Array<[string, TraceSpan]> =>
	contentOf(message).flatMap((part): Array<[string, TraceSpan]> => {
		if (part.type !== "toolCall" || typeof part.id !== "string") return [];
		const detail = oneLineText(rec(part.arguments).i, DETAIL_CHARS);
		const args = oneLineText(argsText(part.arguments), PREVIEW_CHARS);
		const name = str(part.name) ?? "tool";
		const argsPreview = args === detail ? undefined : args;
		return [
			[part.id, { id: `${prefix}${part.id}`, name, kind: "tool", status: "running", start, detail, argsPreview }],
		];
	});

/** Fill a tool span from its result message; `endAt` is the result time, or the window end for a late result. */
function applyToolResult(tool: TraceSpan, message: Json, origin: number, endAt: number): void {
	tool.end = endAt - origin;
	tool.status = message.isError === true ? "failed" : "done";
	const body = textOf(message);
	tool.resultBytes = byteLength(body);
	const truncation = rec(rec(message.details).truncation);
	if (truncation.truncated === true) {
		tool.truncated = {
			by: str(truncation.truncatedBy) ?? "",
			shownLines: num(truncation.outputLines) ?? 0,
			totalLines: num(truncation.totalLines) ?? 0,
		};
	}
	const first = Array.isArray(message.content) ? message.content.find(isRecord) : undefined;
	const error = tool.status === "failed" ? oneLineText(first?.text, ERROR_CHARS) : undefined;
	if (error !== undefined) tool.error = error;
	const preview = oneLineText(body, PREVIEW_CHARS);
	if (preview !== undefined && preview !== error) tool.resultPreview = preview;
}

const thousands = (tokens: number | undefined): string =>
	tokens === undefined ? "?" : `${Math.round(tokens / 1000)}k`;

function compactionSpan(entry: Json, id: string, at: number): TraceSpan {
	const [before, after] = [num(entry.tokensBefore), num(entry.tokensAfter)];
	const size = before === undefined && after === undefined ? "" : ` ${thousands(before)}→${thousands(after)}`;
	const method = oneLineText(entry.method, DETAIL_CHARS);
	const name = `압축${size}${method === undefined ? "" : ` · ${method}`}`;
	return { id, name, kind: "compaction", status: "done", start: at, end: at };
}

/** One transcript's spans inside the window, with its sub-agents (the `<stem>/*.jsonl` beside it) as children. */
export function readTranscript(
	file: string,
	window: TranscriptWindow,
	scope: Scope = { depth: 0, prefix: "" },
	parsed?: Json[],
): Transcript {
	const { origin } = window;
	const { prefix } = scope;
	const result: Transcript = { spans: [], truncated: false };
	const { records, droppedLines } =
		parsed === undefined ? readJsonlRecordsCounted(file) : { records: parsed, droppedLines: 0 };
	if (droppedLines > 0) result.droppedLines = droppedLines;
	const timed = records
		.map((entry, index) => ({ entry, index, at: timeOf(entry), message: messageOf(entry) }))
		.filter(({ at }) => !Number.isNaN(at));
	if (timed[0] !== undefined) result.first = timed[0].at;
	const calls = new Map<string, TraceSpan>();
	// A tool asked before the turn whose result lands inside it: its call is outside the window, so without this
	// the result would be dropped with the call never registered. Only materialised when its result arrives.
	const before = new Map<string, TraceSpan>(
		timed.flatMap(({ at, message }) => {
			if (at >= window.from || message?.role !== "assistant") return [];
			return toolSpans(message, Math.max(0, modelSpan(message, at, origin).end), prefix);
		}),
	);
	const answeredAt: number[] = [];
	let compacted: number | undefined;
	let tail: "model" | "other" = "other";
	let lastIn: number | undefined;
	for (const { entry, index, at, message } of timed) {
		if (entry.type === "model_change" && typeof entry.model === "string") result.model = entry.model;
		if (at < window.from || at > window.to) continue;
		if (entry.type === "compaction") {
			const kept = str(entry.firstKeptEntryId);
			const keptAt = kept === undefined ? -1 : records.findIndex((record) => record.id === kept);
			compacted = answeredAt.filter((resultAt) => keptAt < 0 || resultAt < keptAt).length;
			result.spans.push(compactionSpan(entry, `${prefix}${str(entry.id) ?? `c${index}`}`, at - origin));
			continue;
		}
		result.ending = subEndingAfter(result.ending, entry);
		const sent = userInputText(entry, textOf);
		if (sent === undefined && message === undefined) continue;
		lastIn = at;
		if (sent !== undefined) {
			tail = "other";
			if (scope.depth === 0 && sent.trim() !== "") result.inputs ??= splitTurnPrompt(sent);
		} else if (message?.role === "assistant") {
			const id = `${prefix}${str(entry.id) ?? `m${result.spans.length}`}`;
			const span = { id, ...modelSpan(message, at, origin), compactedTools: compacted };
			compacted = undefined;
			result.spans.push(span);
			tail = "model";
			for (const [call, tool] of toolSpans(message, span.end, prefix)) {
				calls.set(call, tool);
				result.spans.push(tool);
			}
		} else if (message?.role === "toolResult") {
			tail = "other";
			const call = str(message.toolCallId);
			if (call === undefined) continue;
			const early = calls.has(call) ? undefined : before.get(call);
			if (early !== undefined) {
				calls.set(call, early);
				result.spans.push(early);
			}
			const tool = calls.get(call);
			if (tool === undefined) continue;
			applyToolResult(tool, message, origin, at);
			answeredAt.push(index);
		}
	}
	// A tool call never answered ran out with the turn (an abort, a restart); only a live turn keeps it running.
	// A result that exists past the window still answers it: done with the real outcome, ending at the window end.
	for (const [id, tool] of calls) {
		if (tool.status !== "running" || window.live) continue;
		const later = timed.find(
			({ at, message }) => at > window.to && message?.role === "toolResult" && message.toolCallId === id,
		);
		if (later?.message !== undefined) {
			applyToolResult(tool, later.message, origin, window.to);
			continue;
		}
		tool.status = "failed";
		tool.end = Math.max(tool.start, (lastIn ?? origin) - origin);
	}
	// omp writes a model call when it ends: after a tool result the next one is being generated right now.
	const waiting = [...calls.values()].some((tool) => tool.status === "running");
	if (window.live && scope.depth === 0 && tail === "other" && !waiting && lastIn !== undefined) {
		result.spans.push({
			id: `${prefix}pending-model`,
			name: result.model ?? "model",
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
	result.truncated = result.spans.length > SPAN_LIMIT;
	result.spans = result.spans.slice(-SPAN_LIMIT);
	return result;
}

/** The sub-agents a transcript started (`<stem>/<name>.jsonl`) that wrote a message inside the window. */
function subAgents(dir: string, window: TranscriptWindow, parent: Scope): TraceSpan[] {
	if (!existsSync(dir)) return [];
	const files = readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
	return files.sort().flatMap((file): TraceSpan[] => {
		const name = file.slice(0, -".jsonl".length);
		const id = `${parent.prefix}agent:${name}`;
		const sub = readTranscript(join(dir, file), window, { depth: parent.depth + 1, prefix: `${id}/` });
		if (sub.first === undefined || sub.lastIn === undefined) return [];
		const running = window.live && sub.ending === undefined;
		const brief = readBrief(join(dir, file));
		return [
			{
				id,
				name,
				kind: "subagent",
				status: sub.ending === "failed" ? "failed" : running ? "running" : "done",
				start: Math.max(sub.first, window.from) - window.origin,
				end: running ? undefined : sub.lastIn - window.origin,
				detail: sub.model,
				model: sub.model,
				briefBytes: brief?.bytes,
				briefPreview: brief?.preview,
				children: sub.spans,
			},
		];
	});
}
