// Rate-limit route keys of the Discord REST client: rest.ts reads both exports, the major parents stay private here.

/**
 * Path segments that name the resource a rate-limit bucket belongs to (Discord's "major parameters"). An
 * interaction's id and token, and a webhook's id and token, stay whole: each interaction is its own bucket.
 */
const MAJOR_PARENTS: Record<string, true> = { channels: true, guilds: true, webhooks: true, interactions: true };

/** Routes outside the bot's global rate limit (Discord: interaction endpoints are not bound to it). */
export const GLOBAL_EXEMPT = /^\/(interactions|webhooks)\//;

/** Rate-limit key: method (none for reactions) plus the path with minor ids and emoji collapsed (messages 2 and 3 share one). Keys can hold a token: never logged. */
export function routeKey(method: string, path: string): string {
	const parts = (path.split("?")[0] ?? "").split("/");
	const normalized = parts.map((segment, i) => {
		if (MAJOR_PARENTS[parts[i - 1] ?? ""] === true) return segment;
		if (parts[i - 2] === "webhooks" || parts[i - 2] === "interactions") return segment;
		if (parts[i - 1] === "reactions") return ":emoji";
		return /^[0-9]+$/.test(segment) ? ":id" : segment;
	});
	const route = normalized.join("/");
	// Discord counts a reaction's PUT and DELETE in one bucket: a method-free key lets a spent PUT block the DELETE.
	return parts.includes("reactions") ? `reaction ${route}` : `${method} ${route}`;
}
