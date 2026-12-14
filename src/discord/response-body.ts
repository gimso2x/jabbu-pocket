import { DiscordCallError } from "../channel/discord-errors";

/** Largest Discord response body accepted: success/error bodies are small (a 100-message list is the largest). */
export const DISCORD_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** `JSON.parse(text)`, or `undefined` when the body is not JSON (an empty 204 body, an HTML error page). */
export function parseJsonOrUndefined(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Reads a response body with a byte cap (`Content-Length` pre-check, then a streaming read). A body that fails to
 * read or runs past the cap is an `ambiguous` call error carrying the original failure as `cause` — never an empty
 * string, so a truncated body cannot masquerade as a legitimately empty one.
 */
export async function readCappedResponseText(
	res: Response,
	maxBytes: number = DISCORD_BODY_MAX_BYTES,
): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		throw new DiscordCallError("ambiguous", `discord response body too large: ${declared} bytes`);
	}
	const reader = res.body?.getReader();
	if (reader === undefined) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new DiscordCallError("ambiguous", `discord response body over ${maxBytes} bytes`);
			}
			chunks.push(value);
		}
	} catch (err) {
		if (err instanceof DiscordCallError) throw err;
		const error = err as Error;
		throw new DiscordCallError(
			"ambiguous",
			`discord response body unreadable: ${error.name}: ${error.message}`,
			undefined,
			undefined,
			err,
		);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(out);
}
