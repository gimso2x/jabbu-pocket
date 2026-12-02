import { isRecord } from "./type-guards";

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

/** The lines of `stream`, UTF-8 sequences and lines split across chunks reassembled; a last line without `\n` is dropped. */
export async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			const line = buffer.slice(0, newline);
			if (Buffer.byteLength(line) > MAX_RPC_FRAME_BYTES)
				throw new RpcProtocolError(`line over ${MAX_RPC_FRAME_BYTES} bytes`);
			yield line;
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");
		}
		// A line still without its newline past the frame limit is never a valid frame: stop buffering it. Its newline
		// may still be on its way, so the message does not claim there is none.
		if (Buffer.byteLength(buffer) > MAX_RPC_FRAME_BYTES)
			throw new RpcProtocolError(`line over ${MAX_RPC_FRAME_BYTES} bytes with no newline so far`);
	}
}

/** A line as one JSON object; undefined for anything else (broken JSON, `null`, an array, a number). */
export function parseObject(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Reassembles protocol-2 `rpc_chunk` sequences; any other frame passes through. Throws `RpcProtocolError`. */
export class RpcChunkAssembler {
	#pending: { chunkId: string; count: number; byteLength: number; parts: Uint8Array[]; received: number } | undefined;

	/** The logical frame, or undefined while a chunk sequence is still incomplete. */
	push(frame: Record<string, unknown>): Record<string, unknown> | undefined {
		if (frame.type !== "rpc_chunk") {
			if (this.#pending) throw new RpcProtocolError("rpc_chunk sequence interrupted by another frame");
			return frame;
		}
		const { chunkId, index, count, byteLength, data } = frame;
		if (
			typeof chunkId !== "string" ||
			chunkId === "" ||
			typeof index !== "number" ||
			typeof count !== "number" ||
			typeof byteLength !== "number" ||
			!Number.isSafeInteger(index) ||
			!Number.isSafeInteger(count) ||
			!Number.isSafeInteger(byteLength) ||
			count < 2 ||
			index < 0 ||
			index >= count
		) {
			throw new RpcProtocolError("rpc_chunk metadata invalid");
		}
		if (byteLength > MAX_RPC_REASSEMBLED_BYTES) {
			throw new RpcProtocolError(`rpc_chunk frame of ${byteLength} bytes exceeds ${MAX_RPC_REASSEMBLED_BYTES}`);
		}
		if (typeof data !== "string" || data === "" || !BASE64.test(data)) {
			throw new RpcProtocolError("rpc_chunk data is not base64");
		}
		const bytes = Buffer.from(data, "base64");
		if (bytes.byteLength > RPC_CHUNK_PAYLOAD_BYTES) throw new RpcProtocolError("rpc_chunk payload over 256 KiB");
		if (this.#pending === undefined) {
			if (index !== 0) throw new RpcProtocolError("rpc_chunk sequence does not start at index 0");
			this.#pending = { chunkId, count, byteLength, parts: [], received: 0 };
		}
		const pending = this.#pending;
		if (
			pending.chunkId !== chunkId ||
			pending.count !== count ||
			pending.byteLength !== byteLength ||
			pending.parts.length !== index
		) {
			throw new RpcProtocolError("rpc_chunk sequence out of order");
		}
		pending.parts.push(bytes);
		pending.received += bytes.byteLength;
		if (pending.received > byteLength) throw new RpcProtocolError("rpc_chunk sequence longer than declared");
		if (pending.parts.length < count) return undefined;
		this.#pending = undefined;
		if (pending.received !== byteLength) throw new RpcProtocolError("rpc_chunk sequence shorter than declared");
		let json: string;
		try {
			json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pending.parts));
		} catch {
			throw new RpcProtocolError("rpc_chunk payload is not UTF-8");
		}
		const logical = parseObject(json);
		if (logical === undefined) throw new RpcProtocolError("rpc_chunk payload is not one JSON object");
		return logical;
	}
}
