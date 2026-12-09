// The gjc (Gajae Code) version and error-code contract jabbu classifies against, in one place. gjc is the user's global
// runtime and is upgraded under a running daemon, so every classification below is only as good as the release it was
// verified against. Errors are judged by their structured `code`, never by their message text.

/** Oldest gjc whose relay frames (top-level plus mirrored lifecycle events) this driver understands. */
export const MIN_GJC_VERSION = "0.17.5";

/** Newest gjc minor whose envelopes the classification below was verified against; a newer one runs with a warning. */
export const VERIFIED_GJC_THROUGH = "0.18";

type Version = readonly [number, number, number];

function versionOf(text: string): Version | undefined {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** The `major.minor.patch` in `gjc --version` output (`gjc/0.17.5`, `gjc v0.18.2`); undefined when there is none. */
export function parseGjcVersion(output: string): string | undefined {
	const parts = versionOf(output);
	return parts === undefined ? undefined : parts.join(".");
}

/** True when `version` is at least `MIN_GJC_VERSION`. */
export function isGjcVersionSupported(version: string): boolean {
	const parts = versionOf(version);
	const min = versionOf(MIN_GJC_VERSION);
	if (parts === undefined || min === undefined) return false;
	for (let i = 0; i < 3; i++) {
		const [have, need] = [parts[i] as number, min[i] as number];
		if (have !== need) return have > need;
	}
	return true;
}

/** True when `version` is at most the verified minor (any patch); an unparseable version is unverified. */
export function isVerifiedGjcVersion(version: string): boolean {
	const parts = versionOf(version);
	const ceiling = /^(\d+)\.(\d+)$/.exec(VERIFIED_GJC_THROUGH);
	if (parts === undefined || ceiling === null) return false;
	const [maxMajor, maxMinor] = [Number(ceiling[1]), Number(ceiling[2])];
	return parts[0] < maxMajor || (parts[0] === maxMajor && parts[1] <= maxMinor);
}

/** Codes meaning "the broker no longer serves this session id" (gjc <= 0.17 `session_unavailable`, 0.18 `endpoint_stale`). */
const SESSION_GONE = new Set(["session_unavailable", "endpoint_stale", "not_found"]);

/** Codes meaning the idempotency key of a session bind is condemned: one rebind to the next epoch may succeed. */
const REBINDABLE = new Set([
	"resource_gone",
	"spawn_failed",
	"terminal_uncertain",
	"managed_append_identity_mismatch",
	"resume_unusable",
	"idempotency_conflict",
]);

export function isSessionGoneCode(code: unknown): boolean {
	return typeof code === "string" && SESSION_GONE.has(code);
}

export function isRebindableCode(code: unknown): boolean {
	return typeof code === "string" && REBINDABLE.has(code);
}

/** A gjc failure carrying the structured code of its envelope. */
export class GjcError extends Error {
	readonly code: string | undefined;

	constructor(message: string, code?: string) {
		super(message);
		this.name = "GjcError";
		this.code = code;
	}
}
