const MAX_POST_BODY_BYTES = 64 * 1024;
/** Total wall time allowed for reading one JSON POST body: a trickling client must not hold the handler forever. */
const JSON_READ_TIMEOUT_MS = 60_000;
/** Rejects the body-read race when the wall-clock deadline expires. */
const JSON_READ_TIMEOUT = Symbol("json-read-timeout");

/** The POST body as a JSON object; `allowEmpty` reads an empty body as `{}` (a pause or resume carries nothing). */
export async function readJsonBody(
	request: Request,
	allowEmpty = false,
	readTimeoutMs: number = JSON_READ_TIMEOUT_MS,
): Promise<
	{ ok: true; value: Record<string, unknown> } | { ok: false; tooLarge: boolean; timedOut: boolean; readError: boolean }
> {
	// The cap is enforced while streaming, like the upload path: a body far past 64KiB is cancelled after one chunk
	// too many instead of being buffered whole first. A lying Content-Length is caught by the same streaming check.
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_POST_BODY_BYTES)
		return { ok: false, tooLarge: true, timedOut: false, readError: false };
	const decoder = new TextDecoder();
	let raw = "";
	let total = 0;
	if (request.body !== null) {
		const reader = request.body.getReader();
		// A client trickling bytes must not hold the handler forever: the whole body read has one deadline,
		// like the upload path (R19 F6). A fully idle connection is killed sooner by Bun.serve's idleTimeout.
		const deadline = Date.now() + readTimeoutMs;
		try {
			for (;;) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					await reader.cancel().catch(() => undefined);
					return { ok: false, tooLarge: false, timedOut: true, readError: false };
				}
				let timer: ReturnType<typeof setTimeout> | undefined;
				const next = await Promise.race([
					reader.read(),
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(() => reject(JSON_READ_TIMEOUT), remaining);
					}),
				]).catch(async (error) => {
					await reader.cancel().catch(() => undefined);
					throw error;
				});
				clearTimeout(timer);
				if (next.done) break;
				total += next.value.byteLength;
				if (total > MAX_POST_BODY_BYTES) {
					await reader.cancel().catch(() => undefined);
					return { ok: false, tooLarge: true, timedOut: false, readError: false };
				}
				raw += decoder.decode(next.value, { stream: true });
			}
		} catch (error) {
			if (error === JSON_READ_TIMEOUT) return { ok: false, tooLarge: false, timedOut: true, readError: false };
			// A transport error mid-body is a server-side fault, not a malformed body: the caller answers 502.
			return { ok: false, tooLarge: false, timedOut: false, readError: true };
		} finally {
			reader.releaseLock();
		}
	}
	raw += decoder.decode();
	if (allowEmpty && raw.trim() === "") return { ok: true, value: {} };
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			return { ok: false, tooLarge: false, timedOut: false, readError: false };
		return { ok: true, value: parsed as Record<string, unknown> };
	} catch {
		return { ok: false, tooLarge: false, timedOut: false, readError: false };
	}
}
