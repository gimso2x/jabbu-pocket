// Discord message components: Action Rows of Buttons (type 2).
import { DiscordCallError } from "../channel/discord-errors";
import type { ActionButton } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";

/** Buttons per Action Row and max Action Rows per message. */
const ROW_BUTTONS = 5;
const MAX_ACTION_ROWS = 5;
const LABEL_MAX = 80;
const CUSTOM_ID_MAX = 100;
const BUTTON_STYLE = { primary: 1, danger: 4 } as const;
const DEFAULT_STYLE = 2;

function requireCustomId(actionId: string): string {
	if (actionId.length === 0 || actionId.length > CUSTOM_ID_MAX) {
		throw new DiscordCallError(
			"definitive",
			`discord button custom_id must be 1-${CUSTOM_ID_MAX} characters: ${actionId.slice(0, 40)}… (${actionId.length})`,
		);
	}
	return actionId;
}

/** Action Rows (type 1) of at most five buttons (type 2), validating Discord custom_id, label and row limits. */
export function buttonRows(buttons: readonly ActionButton[]): unknown[] {
	const rows: unknown[] = [];
	for (let start = 0; start < buttons.length; start += ROW_BUTTONS) {
		rows.push({
			type: 1,
			components: buttons.slice(start, start + ROW_BUTTONS).map((button) => ({
				type: 2,
				style: button.style === undefined ? DEFAULT_STYLE : BUTTON_STYLE[button.style],
				label: cutCodePointSafe(button.label, LABEL_MAX),
				custom_id: requireCustomId(button.actionId),
			})),
		});
	}
	if (rows.length > MAX_ACTION_ROWS) {
		throw new DiscordCallError(
			"definitive",
			`discord message supports at most ${MAX_ACTION_ROWS} action rows, got ${rows.length}`,
		);
	}
	return rows;
}
