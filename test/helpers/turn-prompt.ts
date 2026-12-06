import { CURRENT_REQUEST_MARKER } from "../../src/core/types";
import { injectTargetLine } from "../../src/safety/inject-target";

/** The prompt (or steer) a Discord origin's `text` reaches the child with: the `[inject 대상]` line, then the request. */
export function turnPrompt(originKey: string, text: string): string {
	const target = injectTargetLine(originKey, text);
	return `${target === undefined ? "" : `${target}\n\n`}${CURRENT_REQUEST_MARKER}\n${text}`;
}

/** The fake driver's default answer to a Discord turn of `text` (it echoes the whole prompt). */
export function echoBody(originKey: string, text: string): string {
	return `ECHO ${turnPrompt(originKey, text)}`;
}

/** Matches a posted fake-driver answer to a turn whose request was `text`, on whichever origin it ran. */
export function echoes(text: string): (posted: string) => boolean {
	return (posted) => posted.includes("ECHO ") && posted.includes(`${CURRENT_REQUEST_MARKER}\n${text}`);
}
