import { rmSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { STOP_DRAIN_MS } from "./daemon-constants";

// Writing a reply to a socket that takes only part of it, and the per-connection state of the IPC server
// (moved out of ipc.ts unchanged, then grown with the pipelining fix).
/** Bytes still to go out on a socket whose `write` took only part of them. */
export interface Outgoing {
	rest: Buffer;
}

/** Writes what the socket takes now; the `drain` handler calls it again for the rest. */
export function pump(socket: Bun.Socket<unknown>, out: Outgoing): void {
	if (out.rest.length > 0) out.rest = out.rest.subarray(Math.max(0, socket.write(out.rest)));
}

/** Per-connection state of the IPC server: the line buffer, the byte cap, and the reply queue. */
export interface ServerConnection {
	/** Decodes across chunk boundaries, so a multibyte character split between two chunks stays whole. */
	decoder: StringDecoder;
	buffer: string;
	/** Bytes of the request line so far, and whether it went over the cap. */
	bytes: number;
	dropped: boolean;
	out: Outgoing;
	/** Requests chained but not yet answered, in arrival order. */
	pending: number;
	/** Serializes the per-line answers so a slow first request keeps its reply. */
	queue: Promise<void>;
	/** Bound on replies still buffered for a client that is not reading (see `IPC_MAX_OUT_BYTES`). */
	maxOutBytes: number;
	/** Ends the socket after `idleTimeoutMs` without a request chunk; cleared on close. */
	idleTimer: ReturnType<typeof setTimeout> | undefined;
}

/** Bounds of one IPC server: how long a connection may sit idle, how many requests it may queue, how much reply it may buffer. */
export interface IpcServerOptions {
	/** A connection with no request chunk for this long is ended; 0 disables it. Default `IPC_IDLE_TIMEOUT_MS`. */
	idleTimeoutMs?: number;
	/** Requests queued but unanswered on one connection. Default `IPC_MAX_PENDING`. */
	maxPending?: number;
	/** Buffered replies on one connection. Default `IPC_MAX_OUT_BYTES`. */
	maxOutBytes?: number;
}

/** A connection with no request chunk for this long is ended (a client that connects and sends nothing holds its FD). */
export const IPC_IDLE_TIMEOUT_MS = 120_000;
/** Requests queued but unanswered on one connection; `callDaemon` never pipelines, the pipelining tests send 2. */
export const IPC_MAX_PENDING = 32;

/** Fresh per-connection state: an empty line buffer and an empty reply. */
export function newConnection(options: Pick<IpcServerOptions, "maxOutBytes"> = {}): ServerConnection {
	return {
		decoder: new StringDecoder("utf8"),
		buffer: "",
		bytes: 0,
		dropped: false,
		out: { rest: Buffer.alloc(0) },
		pending: 0,
		queue: Promise.resolve(),
		maxOutBytes: options.maxOutBytes ?? IPC_MAX_OUT_BYTES,
		idleTimer: undefined,
	};
}

/**
 * (Re-)arms the per-connection idle timer. It fires only when nothing is in flight: a slow handler (a landing the
 * client waits minutes for) is never cut off, the timer just waits for the next idle stretch instead.
 */
export function armIdleTimer(socket: Bun.Socket<ServerConnection>, timeoutMs: number): void {
	if (timeoutMs <= 0) {
		clearIdleTimer(socket);
		return;
	}
	// Each completed request line re-arms the idle clock: restarting the live timer is one call where clear+set allocates two.
	const armed = socket.data.idleTimer;
	if (armed !== undefined) {
		armed.refresh();
		return;
	}
	socket.data.idleTimer = setTimeout(() => {
		if (socket.data.pending === 0) socket.end();
		else armIdleTimer(socket, timeoutMs);
	}, timeoutMs);
}

/** Clears the per-connection idle timer, if any. */
export function clearIdleTimer(socket: Bun.Socket<ServerConnection>): void {
	if (socket.data.idleTimer !== undefined) {
		clearTimeout(socket.data.idleTimer);
		socket.data.idleTimer = undefined;
	}
}

/** The server socket's `open`: fresh state with the idle timer armed, so a client that sends nothing still times out. */
export function openConnection(socket: Bun.Socket<ServerConnection>, options: IpcServerOptions): void {
	socket.data = newConnection({ maxOutBytes: options.maxOutBytes });
	armIdleTimer(socket, options.idleTimeoutMs ?? IPC_IDLE_TIMEOUT_MS);
}

/** The longest request line (bytes, newline excluded) a connection may send; the largest real request is far below it. */
export const IPC_MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Buffered replies on one connection; the same 16 MiB as the request-line cap. */
export const IPC_MAX_OUT_BYTES = 16 * 1024 * 1024;

/**
 * Counts the bytes of the request line chunk by chunk and says whether it went over `max`, whether or not its newline has
 * arrived yet. Once over, every later chunk of the connection is over as well. Bytes after a newline in the same
 * chunk count toward the next line, so a pipelined line cannot slip past the cap on the previous line's credit.
 */
export function overCap(state: { bytes: number; dropped: boolean }, chunk: Uint8Array, max: number): boolean {
	if (state.dropped) return true;
	let start = 0;
	let carried = state.bytes;
	for (;;) {
		const newline = chunk.indexOf(10, start);
		if (newline === -1) {
			// No newline left: the rest belongs to the next (partial) line, so it counts toward that line's cap.
			const total = carried + (chunk.length - start);
			state.bytes = total;
			state.dropped = total > max;
			return state.dropped;
		}
		const total = carried + (newline - start);
		if (total > max) {
			state.dropped = true;
			state.bytes = 0;
			return true;
		}
		carried = 0;
		start = newline + 1;
	}
}

/**
 * The server socket's `data`: counts the chunk toward the line cap, then answers each complete line in arrival
 * order. A connection that pipelines past `maxPending` unanswered requests is ended instead of queueing without
 * bound; a partial line still waits for the rest of it (the idle timer bounds that wait).
 */
export function handleServerData(
	socket: Bun.Socket<ServerConnection>,
	chunk: Uint8Array,
	handler: (request: unknown) => Promise<unknown>,
	options: IpcServerOptions,
): void {
	if (overCap(socket.data, chunk, IPC_MAX_LINE_BYTES)) {
		socket.data.buffer = "";
		socket.end();
		return;
	}
	socket.data.buffer += socket.data.decoder.write(chunk);
	// One request per line, answered in arrival order: the chain keeps a slow first request's
	// reply (a second line used to overwrite it, or be dropped with the rest of the buffer).
	let completedLine = false;
	for (;;) {
		const newline = socket.data.buffer.indexOf("\n");
		if (newline === -1) break;
		completedLine = true;
		const line = socket.data.buffer.slice(0, newline);
		socket.data.buffer = socket.data.buffer.slice(newline + 1);
		if (socket.data.pending >= (options.maxPending ?? IPC_MAX_PENDING)) {
			socket.end();
			return;
		}
		socket.data.pending += 1;
		socket.data.queue = socket.data.queue.then(() => answerLine(socket, line, handler)).catch(() => undefined);
	}
	// Only a complete request line earns a fresh idle window; trickling partial bytes must still time out.
	if (completedLine) armIdleTimer(socket, options.idleTimeoutMs ?? IPC_IDLE_TIMEOUT_MS);
}

/** Queues one reply line behind whatever is still draining: no copy when the queue is empty (the one-request case). */
function appendReply(socket: Bun.Socket<ServerConnection>, json: string): void {
	const line = Buffer.from(`${json}\n`);
	const rest = socket.data.out.rest;
	socket.data.out.rest = rest.length === 0 ? line : Buffer.concat([rest, line]);
}

/**
 * Answers one request line on `socket`: the handler's answer, or `{ ok: false, error }` when the line is not
 * JSON or the handler throws (a reply is always attempted, so a bad line never hangs the client). The answer is
 * appended behind any reply still draining, so a slow first request's remainder is never overwritten by the next
 * one. The socket closes in {@link endWhenIdle} once this was the last waiting answer.
 */
export async function answerLine(
	socket: Bun.Socket<ServerConnection>,
	line: string,
	handler: (request: unknown) => Promise<unknown>,
): Promise<void> {
	try {
		const response = await handler(JSON.parse(line));
		appendReply(socket, JSON.stringify(response));
	} catch (error) {
		appendReply(socket, JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
	} finally {
		pump(socket, socket.data.out);
		// A client that never reads must not grow the daemon's memory without bound: over the cap, the rest is dropped with the socket.
		if (socket.data.out.rest.length > socket.data.maxOutBytes) socket.end();
		socket.data.pending -= 1;
		endWhenIdle(socket);
	}
}

/**
 * Ends the socket once the last queued answer drained and no line waits: the per-connection close. A partial
 * line still in the buffer means the client is mid-request, so the socket stays open for the rest of it; a
 * client that wants to send more after its answers must reconnect, as before.
 */
export function endWhenIdle(socket: Bun.Socket<ServerConnection>): void {
	const data = socket.data;
	if (data.pending === 0 && data.out.rest.length === 0 && data.buffer === "") socket.end();
}

/**
 * Waits until no tracked connection has an unanswered request, or `boundMs` passes. A connection that takes on
 * more work while waiting is waited on again, up to the same bound. The per-connection queue resolves even when
 * its handler throws, so the wait always ends. The bound is monotonic (I23): a wall-clock step does not cut it short.
 */
export async function drainConnections(
	connections: ReadonlySet<Bun.Socket<ServerConnection>>,
	boundMs: number,
): Promise<void> {
	const deadline = performance.now() + boundMs;
	for (;;) {
		const busy = [...connections].filter((socket) => socket.data.pending > 0);
		if (busy.length === 0) return;
		const remaining = deadline - performance.now();
		if (remaining <= 0) return;
		const settled = await Promise.race([
			Promise.all(busy.map((socket) => socket.data.queue)).then(() => true),
			Bun.sleep(remaining).then(() => false),
		]);
		if (!settled) return;
	}
}

/**
 * Waits until every tracked connection's reply fully drained onto the wire (no bytes left in `out.rest`), or
 * `boundMs` passes. The socket's `drain` handler re-pumps and ends the socket when idle, so polling the rest
 * length is enough; a connection whose reader never drains is closed by the caller when the bound expires.
 * Without this, `stopIpcServer` closed a connection right after its answers were queued, and the part of a
 * large reply still in `out.rest` never reached the client.
 */
export async function drainOutbound(
	connections: ReadonlySet<Bun.Socket<ServerConnection>>,
	boundMs: number,
): Promise<void> {
	const deadline = performance.now() + boundMs;
	for (;;) {
		const draining = [...connections].filter((socket) => socket.data.out.rest.length > 0);
		if (draining.length === 0) return;
		const remaining = deadline - performance.now();
		if (remaining <= 0) return;
		await Bun.sleep(Math.min(remaining, 10));
	}
}

/**
 * Stops an IPC server the way a daemon shutdown needs: the socket file goes first, so nothing new can connect
 * from here on, while the live connections keep answering; in-flight answers drain up to `STOP_DRAIN_MS`, and
 * only then are the remaining connections closed.
 */
export async function stopIpcServer(
	server: { stop(closeActiveConnections?: boolean): void },
	path: string,
	connections: ReadonlySet<Bun.Socket<ServerConnection>>,
): Promise<void> {
	rmSync(path, { force: true });
	server.stop(false);
	await drainConnections(connections, STOP_DRAIN_MS);
	await drainOutbound(connections, STOP_DRAIN_MS);
	server.stop(true);
}
