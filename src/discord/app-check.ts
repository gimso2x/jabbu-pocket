// Preflight of the bot's application record before a gateway session starts: the intent flags decide whether
// Discord accepts the connection at all, the interactions endpoint decides where button clicks would go.

import { DiscordCallError, DiscordRateLimitedError } from "../channel/discord-errors";
import { DiscordGatewayFatalError, type DiscordHandlers } from "./transport";

/** The application fields the preflight reads; both may be absent (a stub answer still counts as an answer). */
export interface ApplicationInfo {
	flags: number | undefined;
	interactionsEndpointUrl: string | undefined;
}

export function parseApplicationInfo(body: unknown): ApplicationInfo {
	const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
	const endpoint = fields.interactions_endpoint_url;
	return {
		flags: typeof fields.flags === "number" ? fields.flags : undefined,
		interactionsEndpointUrl: typeof endpoint === "string" ? endpoint : undefined,
	};
}

// 이 비트가 모두 꺼진 앱은 게이트웨이 접속이 거절된다.
const MESSAGE_CONTENT_INTENTS = (1 << 18) | (1 << 19);

/** The 4014 reason: Discord closes the gateway of an app that has neither Message Content intent bit. */
const INTENT_REASON = "디스코드 개발자 포털에서 봇의 Message Content Intent를 켜야 합니다";

/** A fatal 4014 when the app has neither Message Content intent bit; `undefined` when the app may connect. */
export function messageContentIntentError(flags: number | undefined): DiscordGatewayFatalError | undefined {
	if (typeof flags !== "number" || (flags & MESSAGE_CONTENT_INTENTS) !== 0) return undefined;
	return new DiscordGatewayFatalError(4014, INTENT_REASON);
}

/** Exit status of a daemon whose start Discord refused for good; the unit names it in `RestartPreventExitStatus`. */
export const EXIT_START_REFUSED = 78;

/**
 * Whether `error` or a cause in its chain is a gateway close Discord never retries (4004 token, 4010–4014 intents):
 * a restart meets the same refusal, so the daemon exits `EXIT_START_REFUSED` instead of looping every few seconds.
 */
export function startRefusedForGood(error: unknown): boolean {
	let at: unknown = error;
	for (let depth = 0; at instanceof Error && depth < 8; depth++) {
		if (at instanceof DiscordGatewayFatalError) return true;
		at = at.cause;
	}
	return false;
}

/** A fatal start refusal when the app routes button clicks to its own HTTP endpoint instead of the gateway:
 * every button would silently die, so the start fails like the 4014 intent refusal instead of warning into the log. */
export function interactionsEndpointError(url: string | undefined): Error | undefined {
	return url !== undefined && url !== ""
		? new Error(
				"디스코드 앱에 Interactions Endpoint URL이 잡혀 있어 게이트웨이로 버튼 클릭이 오지 않습니다. 개발자 포털에서 URL을 지워야 버튼이 동작합니다",
			)
		: undefined;
}

/** Gateway lifecycle event surfaced to the daemon's structured log; `detail` is body-less (never the token). */
export interface GatewayLifecycleEvent {
	type: "connected" | "reconnecting" | "error" | "display_name_failed";
	detail?: string;
}

interface PreflightRest {
	getCurrentApplication(): Promise<ApplicationInfo>;
}

/** Structural on purpose (no socket-transport import), so neither module pulls the other in at runtime. */
interface PreflightOptions {
	onFatal?: (error: DiscordGatewayFatalError) => void;
	onLifecycle?: (event: GatewayLifecycleEvent) => void;
	/** Wait between preflight retries; tests inject an instant one, production waits on a real timer. */
	sleepMs?: (ms: number) => Promise<void>;
	/** Aborted by a stop: the retry wait ends at once and the preflight rejects with the abort reason. */
	signal?: AbortSignal;
}

/** Wait after the first ambiguous (5xx/network/timeout) preflight failure, doubled per failure up to the cap. */
const PREFLIGHT_BACKOFF_BASE_MS = 1_000;
const PREFLIGHT_BACKOFF_MAX_MS = 60_000;

/** The preflight read, retried for as long as the failure is transient: a 429 waits out `retry_after`, a
 * 5xx/network failure backs off. A definitive refusal (4xx: bad token, no access) fails at once — retrying cannot
 * help. Giving up on a transient one would detach Discord for good while the daemon keeps running. */
async function getApplicationWithRetry(rest: PreflightRest, options: PreflightOptions): Promise<ApplicationInfo> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await rest.getCurrentApplication();
		} catch (err) {
			options.signal?.throwIfAborted();
			let wait: number;
			if (err instanceof DiscordRateLimitedError) wait = err.retryAfterMs;
			else if (err instanceof DiscordCallError && err.kind === "ambiguous")
				wait = Math.min(PREFLIGHT_BACKOFF_MAX_MS, PREFLIGHT_BACKOFF_BASE_MS * 2 ** attempt);
			else throw err;
			options.onLifecycle?.({ type: "error", detail: `discord preflight retry in ${wait}ms: ${err.message}` });
			await pause(wait, options);
			options.signal?.throwIfAborted();
		}
	}
}

/** One retry wait that a stop cuts short, leaving no timer behind. */
async function pause(ms: number, { sleepMs, signal }: PreflightOptions): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const wake = (): void => resolve();
	signal?.addEventListener("abort", wake, { once: true });
	let timer: ReturnType<typeof setTimeout> | undefined;
	if (sleepMs === undefined) timer = setTimeout(wake, ms);
	else sleepMs(ms).then(wake, reject);
	try {
		await promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", wake);
	}
}

/** Runs before the first gateway connection: a blocked app fails the start, and so does an endpoint URL. */
export async function preflightApplication(
	rest: PreflightRest,
	options: PreflightOptions,
	handlers: Pick<DiscordHandlers, "fatal">,
): Promise<void> {
	const app = await getApplicationWithRetry(rest, options);
	const fatal = messageContentIntentError(app.flags);
	if (fatal !== undefined) {
		options.onFatal?.(fatal);
		handlers.fatal?.(fatal);
		throw fatal;
	}
	const endpoint = interactionsEndpointError(app.interactionsEndpointUrl);
	if (endpoint !== undefined) throw endpoint;
}
