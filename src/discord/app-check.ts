// Preflight of the bot's application record before a gateway session starts: the intent flags decide whether
// Discord accepts the connection at all, the interactions endpoint decides where button clicks would go.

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

/** A lifecycle warning for an app whose button clicks go to its own HTTP endpoint instead of the gateway. */
export function interactionsEndpointWarning(url: string | undefined): string | undefined {
	return url !== undefined && url !== ""
		? "디스코드 앱에 Interactions Endpoint URL이 잡혀 있어 게이트웨이로 버튼 클릭이 오지 않습니다"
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
}

/** Runs once before the first gateway connection: a blocked app fails the start, an endpoint URL only warns. */
export async function preflightApplication(
	rest: PreflightRest,
	options: PreflightOptions,
	handlers: Pick<DiscordHandlers, "fatal">,
): Promise<void> {
	const app = await rest.getCurrentApplication();
	const fatal = messageContentIntentError(app.flags);
	if (fatal !== undefined) {
		options.onFatal?.(fatal);
		handlers.fatal?.(fatal);
		throw fatal;
	}
	const warning = interactionsEndpointWarning(app.interactionsEndpointUrl);
	if (warning !== undefined) {
		const onLifecycle = options.onLifecycle ?? (() => {});
		onLifecycle({ type: "error", detail: warning });
	}
}
