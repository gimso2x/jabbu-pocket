/**
 * Chunks the stream may buffer for a reader that stopped pulling before `send` starts shedding: a burst of a few
 * events still goes out at once, but a stalled reader cannot grow the queue without bound.
 */
const SSE_HIGH_WATER_MARK = 8;
/**
 * Data chunks shed in a row for a stalled reader before the stream is closed: the client reconnects with its cursor
 * (an `EventSource` reopens the stream, and the web chat re-asks from its last received id) instead of the server
 * buffering forever. Comment lines (keep-alives) are shed without counting: they carry nothing to catch up on.
 */
const SSE_MAX_SHED_CHUNKS = 8;

/**
 * A `text/event-stream` response: `subscribe` registers the stream's sender (and may send at once) and returns its
 * removal, run once when the client goes; a comment line goes out every `keepAliveMs` while the stream is open.
 * When `maxMs` is set the stream also closes once it is that old, so a client that only sees keep-alives
 * reconnects (and re-authenticates) instead of holding a stream past its credentials' lifetime.
 *
 * Backpressure: `enqueue()` past the high-water mark never blocks or throws — it just buffers — so `send` consults
 * `controller.desiredSize` and sheds while the reader stalls, closing the stream once the stall persists. Without
 * this a client that stops reading while the server keeps producing (a dead tab, a half-open connection) accumulates
 * events unboundedly in memory.
 */
export function eventStream(
	request: Request,
	keepAliveMs: number,
	subscribe: (send: (chunk: string) => void) => () => void,
	maxMs?: number,
): Response {
	const encoder = new TextEncoder();
	let finish = (): void => undefined;
	const body = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				let open = true;
				let shed = 0;
				const send = (chunk: string): void => {
					if (!open) return;
					try {
						if ((controller.desiredSize ?? 1) <= 0) {
							if (chunk.startsWith(":")) return;
							shed += 1;
							if (shed >= SSE_MAX_SHED_CHUNKS) finish();
							return;
						}
						shed = 0;
						controller.enqueue(encoder.encode(chunk));
					} catch {
						finish();
					}
				};
				let remove = (): void => undefined;
				const timer = setInterval(() => send(": keep-alive\n\n"), keepAliveMs);
				// Declared before `finish` so a close during `subscribe` never hits the TDZ.
				let lifetime: ReturnType<typeof setTimeout> | undefined;
				finish = () => {
					if (!open) return;
					open = false;
					remove();
					clearInterval(timer);
					clearTimeout(lifetime);
					try {
						controller.close();
					} catch {
						// already closed by the client going away
					}
				};
				request.signal.addEventListener("abort", () => finish());
				remove = subscribe(send);
				// Absolute lifetime: set after `finish` is the real closer, so the timer closes the stream.
				lifetime = maxMs === undefined ? undefined : setTimeout(() => finish(), maxMs);
			},
			cancel() {
				finish();
			},
		},
		{ highWaterMark: SSE_HIGH_WATER_MARK },
	);
	return new Response(body, {
		headers: {
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"content-type": "text/event-stream; charset=utf-8",
		},
	});
}
