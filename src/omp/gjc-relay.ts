// One `gjc sdk serve --stdio` relay connection: the hello exchange, id-matched control/query requests and the frames
// that are neither (turn content, handed to the owner). Prompting on this connection makes it own the turn.

import { OmpDriverError } from "./driver";
import type { GjcRelayProcess } from "./gjc-broker";

const HELLO = { type: "hello", protocolVersion: 3, capabilities: ["tool_activity_v2"] };
const HELLO_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export const recordOf = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

interface Pending {
	resolve: (frame: Record<string, unknown>) => void;
	timer: NodeJS.Timeout;
}

export interface GjcRelayHandlers {
	/** A frame that is no hello and no response: turn content and lifecycle. */
	onFrame(frame: Record<string, unknown>): void;
	/** The relay process ended on its own (not through `close()`). */
	onExit(code: number | null): void;
}

export class GjcRelayLink {
	readonly #process: GjcRelayProcess;
	readonly #handlers: GjcRelayHandlers;
	readonly #requestTimeoutMs: number;
	readonly #pending = new Map<string, Pending>();
	readonly #ready: Promise<string>;
	#closed = false;
	#seq = 0;

	constructor(process: GjcRelayProcess, handlers: GjcRelayHandlers, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
		this.#process = process;
		this.#handlers = handlers;
		this.#requestTimeoutMs = requestTimeoutMs;
		const hello = Promise.withResolvers<string>();
		const timer = setTimeout(
			() => hello.reject(new OmpDriverError("request_timeout", "gjc relay hello timed out")),
			HELLO_TIMEOUT_MS,
		);
		process.onLine((line) => this.#onLine(line, hello.resolve));
		process.onExit((code) => {
			hello.reject(new OmpDriverError("rpc_error", `gjc relay exited (${code})`));
			const wasOpen = !this.#closed;
			this.#settleAll("relay_closed");
			if (wasOpen) this.#handlers.onExit(code);
		});
		this.#ready = hello.promise.finally(() => clearTimeout(timer));
		this.#ready.catch(() => undefined); // catch-ok: callers of request() see the rejection; this only marks it handled
		process.write(JSON.stringify(HELLO));
	}

	/** Resolves with the host's result record; a failed envelope becomes an `OmpDriverError` with the gjc code. */
	async request(
		type: "control_request" | "query_request",
		name: string,
		input: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		const connectionId = await this.#ready;
		const id = `jb-${++this.#seq}`;
		const reply = new Promise<Record<string, unknown>>((resolve) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				resolve({ id, ok: false, error: { code: "request_timeout", message: `${name} timed out` } });
			}, this.#requestTimeoutMs);
			this.#pending.set(id, { resolve, timer });
		});
		const body = type === "control_request" ? { operation: name, confirm: false } : { query: name };
		this.#process.write(JSON.stringify({ type, id, connectionId, ...body, input }));
		const frame = await reply;
		if (frame.ok === true) return recordOf(frame.result) ?? {};
		const error = recordOf(frame.error);
		const code = typeof error?.code === "string" ? error.code : undefined;
		throw new OmpDriverError(
			"rpc_error",
			`gjc ${name} failed${code ? ` (${code})` : ""}: ${String(error?.message ?? "")}`,
			{
				rpcCode: code,
			},
		);
	}

	close(): void {
		this.#closed = true;
		this.#process.kill();
		this.#settleAll("relay_closed");
	}

	#settleAll(code: string): void {
		for (const [id, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.resolve({ id, ok: false, error: { code, message: code } });
		}
		this.#pending.clear();
	}

	#onLine(line: string, helloed: (connectionId: string) => void): void {
		let frame: Record<string, unknown> | undefined;
		try {
			frame = recordOf(JSON.parse(line));
		} catch {
			return; // catch-ok: not a JSON frame
		}
		if (frame === undefined || typeof frame.type !== "string") return;
		if (frame.type === "hello") {
			if (typeof frame.connectionId === "string" && frame.connectionId !== "") helloed(frame.connectionId);
			return;
		}
		if (frame.type === "control_response" || frame.type === "query_response") {
			const id = typeof frame.id === "string" ? frame.id : "";
			const pending = this.#pending.get(id);
			if (pending === undefined) return;
			clearTimeout(pending.timer);
			this.#pending.delete(id);
			pending.resolve(frame);
			return;
		}
		this.#handlers.onFrame(frame);
	}
}
