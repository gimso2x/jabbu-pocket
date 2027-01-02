/**
 * The end of an omp session jsonl: the last assistant message and the lines after it, read backwards line by line.
 * Shared by lane evidence, the core session readers and the dashboard.
 */
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { scanLinesBackward } from "./tail-scan";
import { isRecord } from "./type-guards";

export type JsonRecord = Record<string, unknown>;

/** The last assistant message of a session and the lines after it (file order). */
export interface AssistantTail {
	message: JsonRecord;
	after: JsonRecord[];
}

/** A session file is read back no further than this many bytes from its end (in `TAIL_SCAN_CHUNK_BYTES` steps). */
export const SESSION_TAIL_MAX_BYTES = 4 * 1024 * 1024;

/** `file`'s real path stays inside `dir`'s real path; false when either vanished mid-scan, so a scan never throws. */
export function staysInDir(file: string, dir: string): boolean {
	try {
		return realpathSync(file).startsWith(`${realpathSync(dir)}${sep}`);
	} catch {
		return false;
	}
}

/** One session line as a record; a broken or half-written line is `undefined` (skipped). */
export function parseSessionLine(line: string): JsonRecord | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** The chat message a session line carries (`{type: "message", message: {role, …}}`), if any. */
export function messageOf(line: JsonRecord | undefined): JsonRecord | undefined {
	return line?.type === "message" && isRecord(line.message) ? line.message : undefined;
}

/**
 * The last assistant message of a local session file and the lines after it, read backwards line by line
 * ({@link scanLinesBackward}): lines are decoded whole (UTF-8 safe), a half-written one is skipped. Undefined when no
 * assistant message is within the last {@link SESSION_TAIL_MAX_BYTES}. Throws when the file cannot be opened or read.
 */
export function readLastAssistant(path: string): AssistantTail | undefined {
	const newest: JsonRecord[] = []; // the readable lines after the assistant message, newest first
	let message: JsonRecord | undefined;
	scanLinesBackward(
		path,
		(line) => {
			const record = parseSessionLine(line);
			const found = messageOf(record);
			if (found?.role === "assistant") {
				message = found;
				return false;
			}
			if (record !== undefined) newest.push(record);
			return true;
		},
		SESSION_TAIL_MAX_BYTES,
	);
	return message === undefined ? undefined : { message, after: newest.reverse() };
}

/** A finished tool call of a session: the tool's name, whether it failed, and the text its result carried. */
export interface ToolCallResult {
	tool: string;
	isError: boolean;
	text: string;
}

/**
 * The finished tool call `toolCallId` of a local session file, or undefined when the file holds no `toolResult` with
 * that id (a call still running has none). The tool name comes from the result, else from the assistant's call. Only
 * lines that mention the id are parsed, and the file is read backwards from its end (`scanLinesBackward`), so a
 * result near the end costs one tail window instead of the whole file. Throws when the file cannot be read.
 */
export function findToolCallResult(path: string, toolCallId: string): ToolCallResult | undefined {
	let tool: string | undefined;
	let result: JsonRecord | undefined;
	scanLinesBackward(path, (line) => {
		if (!line.includes(toolCallId)) return true;
		const message = messageOf(parseSessionLine(line));
		if (message === undefined) return true;
		// Newest first: the first match from the end is the last one in file order, so a later (earlier in the
		// file) duplicate must not overwrite it.
		if (message.role === "toolResult" && message.toolCallId === toolCallId && result === undefined) result = message;
		else if (message.role === "assistant" && Array.isArray(message.content) && tool === undefined) {
			const call = message.content.filter(isRecord).find((part) => part.type === "toolCall" && part.id === toolCallId);
			if (typeof call?.name === "string") tool = call.name;
		}
		return result === undefined || tool === undefined;
	});
	if (result === undefined) return undefined;
	const content = Array.isArray(result.content) ? result.content.filter(isRecord) : [];
	return {
		tool: typeof result.toolName === "string" ? result.toolName : (tool ?? "unknown"),
		isError: result.isError === true,
		text: content.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n"),
	};
}

/** The text blocks of the tail's assistant message, joined by newlines. */
export function lastAnswerText(found: AssistantTail): string {
	const content = Array.isArray(found.message.content) ? found.message.content.filter(isRecord) : [];
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n");
}
