// omp's stdio wire read into values: what a field must look like, lines, chunks and the two frames that end something.
import type { PromptResultFrame } from "./rpc-client";
import { isRecord } from "./type-guards";

export type Frame = Record<string, unknown>;

/** The fields of a record this process reads, each with what it accepts. */
export type Shape = Record<string, (value: unknown) => boolean>;

export const isString = (value: unknown): boolean => typeof value === "string";
export const isNumber = (value: unknown): boolean => typeof value === "number";
export const isBoolean = (value: unknown): boolean => typeof value === "boolean";
export const hasText = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";
export const oneOf =
	(...values: unknown[]) =>
	(value: unknown): boolean =>
		values.includes(value);
export const listOf =
	(item: (value: unknown) => boolean, min = 0) =>
	(value: unknown): boolean =>
		Array.isArray(value) && value.length >= min && value.every(item);

export const fits = (value: unknown, shape: Shape): value is Frame =>
	isRecord(value) && Object.entries(shape).every(([name, accepts]) => accepts(value[name]));

/** The `need` and `may` fields of `value`: undefined when a needed one does not fit, an optional one that does not is left out. */
export function pick<T>(value: unknown, need: Shape, may: Shape = {}): T | undefined {
	if (!fits(value, need)) return undefined;
	const names = [...Object.keys(need), ...Object.keys(may).filter((name) => may[name]?.(value[name]))];
	return Object.fromEntries(names.map((name) => [name, value[name]])) as T;
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One kind of news and who hears it. */
export class Channel<T> {
	readonly listeners = new Set<(value: T) => void>();

	readonly on = (listener: (value: T) => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	emit(value: T): void {
		for (const listener of this.listeners) listener(value);
	}
}

/** Largest physical frame: one stdout line, newline included. */
export const MAX_RPC_FRAME_BYTES = 1024 * 1024;
/** Largest logical frame protocol 2 reassembles from `rpc_chunk` lines. */
export const MAX_RPC_REASSEMBLED_BYTES = 64 * 1024 * 1024;
/** Largest decoded payload of one `rpc_chunk`. */
export const RPC_CHUNK_PAYLOAD_BYTES = 256 * 1024;

/** The stream broke the wire protocol (a bad `rpc_chunk` sequence, a frame over the reassembly ceiling). */
export class RpcProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RpcProtocolError";
	}
}

function refuse(broken: boolean, message: string): void {
	if (broken) throw new RpcProtocolError(message);
}

/** The lines of `stream`, UTF-8 sequences and lines split across chunks reassembled; a last line without `\n` is dropped. */
export async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
			const line = buffer.slice(0, newline);
			refuse(Buffer.byteLength(line) > MAX_RPC_FRAME_BYTES, `line over ${MAX_RPC_FRAME_BYTES} bytes`);
			yield line;
			buffer = buffer.slice(newline + 1);
		}
		// A line still without its newline past the frame limit is never a valid frame: stop buffering it. Its newline
		// may still be on its way, so the message does not claim there is none.
		const over = Buffer.byteLength(buffer) > MAX_RPC_FRAME_BYTES;
		refuse(over, `line over ${MAX_RPC_FRAME_BYTES} bytes with no newline so far`);
	}
}

/** A line as one JSON object; undefined for anything else (broken JSON, `null`, an array, a number). */
export function parseObject(line: string): Frame | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface Chunk {
	chunkId: string;
	index: number;
	count: number;
	byteLength: number;
}
const CHUNK: Shape = {
	chunkId: (id) => isString(id) && id !== "",
	index: Number.isSafeInteger,
	count: Number.isSafeInteger,
	byteLength: Number.isSafeInteger,
};

/** Reassembles protocol-2 `rpc_chunk` sequences; any other frame passes through. Throws `RpcProtocolError`. */
export class RpcChunkAssembler {
	#open: { first: Chunk; parts: Uint8Array[]; received: number } | undefined;

	/** The logical frame, or undefined while a chunk sequence is still incomplete. */
	push(frame: Frame): Frame | undefined {
		if (frame.type !== "rpc_chunk") {
			refuse(this.#open !== undefined, "rpc_chunk sequence interrupted by another frame");
			return frame;
		}
		const chunk = pick<Chunk>(frame, CHUNK);
		if (chunk === undefined || chunk.count < 2 || chunk.index < 0 || chunk.index >= chunk.count)
			throw new RpcProtocolError("rpc_chunk metadata invalid");
		const { index, count, byteLength } = chunk;
		const oversized = byteLength > MAX_RPC_REASSEMBLED_BYTES;
		refuse(oversized, `rpc_chunk frame of ${byteLength} bytes exceeds ${MAX_RPC_REASSEMBLED_BYTES}`);
		const data = typeof frame.data === "string" ? frame.data : "";
		refuse(data === "" || !BASE64.test(data), "rpc_chunk data is not base64");
		const bytes = Buffer.from(data, "base64");
		refuse(bytes.byteLength > RPC_CHUNK_PAYLOAD_BYTES, "rpc_chunk payload over 256 KiB");
		refuse(this.#open === undefined && index !== 0, "rpc_chunk sequence does not start at index 0");
		this.#open ??= { first: chunk, parts: [], received: 0 };
		const { first, parts } = this.#open;
		const follows = first.chunkId === chunk.chunkId && first.count === count && first.byteLength === byteLength;
		refuse(!follows || parts.length !== index, "rpc_chunk sequence out of order");
		parts.push(bytes);
		this.#open.received += bytes.byteLength;
		const { received } = this.#open;
		refuse(received > byteLength, "rpc_chunk sequence longer than declared");
		if (parts.length < count) return undefined;
		this.#open = undefined;
		refuse(received !== byteLength, "rpc_chunk sequence shorter than declared");
		let json: string;
		try {
			json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
		} catch {
			throw new RpcProtocolError("rpc_chunk payload is not UTF-8");
		}
		const logical = parseObject(json);
		if (logical === undefined) throw new RpcProtocolError("rpc_chunk payload is not one JSON object");
		return logical;
	}
}

/** omp's `response` frame. */
export interface Response {
	id?: string;
	command: string;
	success: boolean;
	error?: string;
	code?: string;
	data?: unknown;
}

export function asResponse(frame: Frame): Response | undefined {
	const optional = { id: isString, error: isString, code: isString, data: () => true };
	const response = pick<Response>(frame, { command: isString, success: isBoolean }, optional);
	// A refusal stays a refusal whatever shape its reason has.
	if (response?.success === false) response.error ??= errorReason(frame.error, `omp refused ${response.command}`);
	return response;
}

/** The reason of an error sent as a string or `{message}`; `fallback` when it names none. */
function errorReason(error: unknown, fallback: string): string {
	const message = isRecord(error) ? error.message : error;
	return typeof message === "string" && message.trim() !== "" ? message : fallback;
}

/** A prompt_result frame as the turn's end; a status omp did not send (or sent as anything else) ends it as an error. */
export function promptResultOf(frame: Frame): PromptResultFrame {
	const known = { status: oneOf("completed", "aborted", "error") };
	const end = pick<PromptResultFrame>(frame, known, { id: isString, sessionSettled: isBoolean });
	if (end === undefined) {
		const error = { message: "omp sent a prompt_result without a valid status" };
		return { ...pick(frame, {}, { id: isString }), status: "error", error };
	}
	if (frame.error !== undefined && frame.error !== null) {
		const code =
			isRecord(frame.error) && typeof frame.error.code === "string" && frame.error.code.trim() !== ""
				? frame.error.code.trim()
				: undefined;
		end.error = { message: errorReason(frame.error, end.status), ...(code === undefined ? {} : { code }) };
	}
	return { ...frame, ...end };
}
