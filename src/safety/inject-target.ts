import { parseChatOrigin } from "../core/origin-key";

/** Head of the turn line that names where `inject` goes; the system prompt only points at it (a thread-specific value there would break the prompt cache of every new thread). */
export const INJECT_TARGET_HEAD = "[inject 대상]";

/** The `inject` target flags of a Discord origin (`--origin discord/<kind>/<channel>`, plus `--thread <id>`); `undefined` for an origin `inject` cannot address. */
export function injectTarget(originKey: string): string | undefined {
	const ref = parseChatOrigin(originKey);
	if (ref?.platform !== "discord") return undefined;
	return `--origin ${ref.platform}/${ref.kind}/${ref.conversationId}${ref.threadId === undefined ? "" : ` --thread ${ref.threadId}`}`;
}

/**
 * The line in front of every turn and steer of a Discord origin: the target the system prompt's background-resume line
 * tells the model to use. `undefined` for an origin without that line, and for a `/` text (omp runs it as a command
 * only when the text starts with the slash, which a line in front would hide).
 */
export function injectTargetLine(originKey: string, text: string): string | undefined {
	const target = injectTarget(originKey);
	return target === undefined || text.startsWith("/") ? undefined : `${INJECT_TARGET_HEAD} ${target}`;
}

/** The blocks in front of a turn's or steer's request: the `injectTargetLine` (when there is one), then the given `blocks` that exist. */
export function injectTargetBlocks(
	originKey: string,
	text: string,
	...blocks: Array<string | false | null | undefined>
): string[] {
	return [injectTargetLine(originKey, text), ...blocks].filter((block): block is string => typeof block === "string");
}
