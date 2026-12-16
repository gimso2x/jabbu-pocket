import { parseCommand } from "../core/types";
import { snowflakeTime } from "./backfill";
import type { DiscordMessageEvent } from "./transport";

/** An owner edit counts only this long after the original post; later ones are dropped. */
export const EDIT_WINDOW_MS = 30 * 60_000;

/** `edited_timestamp` of a backfill edit to take: owner edit within the window, edited text no command, and `recorded` (the bot took the original); a row it never took is the message itself. */
export function backfillEditAt(event: DiscordMessageEvent, recorded: boolean): string | undefined {
	const editedAt = event.edited_timestamp;
	if (!recorded || typeof editedAt !== "string" || parseCommand(event.content) !== undefined) return undefined;
	const editedMs = Date.parse(editedAt);
	return Number.isNaN(editedMs) || editedMs - snowflakeTime(event.id) > EDIT_WINDOW_MS ? undefined : editedAt;
}

/** A backfill row carrying `edited_timestamp` whose original the bot never took: `backfillEditAt` leaves it the message itself, but a command in it is not run. */
export function isUnrecordedBackfillEdit(event: DiscordMessageEvent, recorded: boolean): boolean {
	return !recorded && typeof event.edited_timestamp === "string";
}
