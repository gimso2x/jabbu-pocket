/** HTTP 429 or a route whose bucket is spent; `retryAfterMs` is when the route opens again. */
export class DiscordRateLimitedError extends Error {
	readonly retryAfterMs: number;
	readonly global: boolean;
	constructor(retryAfterMs: number, global = false) {
		super(`discord rate limited, retry after ${retryAfterMs}ms`);
		this.name = "DiscordRateLimitedError";
		this.retryAfterMs = retryAfterMs;
		this.global = global;
	}
}

/**
 * `definitive`: Discord refused the call (4xx) or it was refused before sending, nothing was posted. `ambiguous`:
 * network/5xx/timeout, a message may or may not exist, so a delivery must not be blindly retried.
 */
export class DiscordCallError extends Error {
	readonly kind: "definitive" | "ambiguous";
	/** HTTP status when Discord answered. */
	readonly status: number | undefined;
	/** Discord JSON error code (e.g. 50001 Missing Access, 160004 thread already exists). */
	readonly code: number | undefined;
	/** The transport failure underneath an `ambiguous` error (timeout, TLS, DNS, truncated body). */
	readonly cause: unknown;
	constructor(kind: "definitive" | "ambiguous", message: string, status?: number, code?: number, cause?: unknown) {
		super(message);
		this.name = "DiscordCallError";
		this.kind = kind;
		this.status = status;
		this.code = code;
		this.cause = cause;
	}
}
