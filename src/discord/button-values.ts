/**
 * Where a button's `value` is kept: Discord components carry only `custom_id`, so the value is
 * stored under `btn:<message id>:<custom_id>` while the buttons are up (the store's key-value
 * table).
 */
export interface ButtonValueLedger {
	getCursor(key: string): string | undefined;
	setCursor(key: string, value: string): void;
	deleteCursor(key: string): void;
	listCursorKeys(prefix: string): string[];
}

export const buttonKeyPrefix = (messageId: string): string => `btn:${messageId}:`;

/** Snapshot of `messageId`'s button values: `{ actionId, value }` per stored button. */
export function readButtonValues(
	ledger: ButtonValueLedger,
	messageId: string,
): Array<{ actionId: string; value: string }> {
	const prefix = buttonKeyPrefix(messageId);
	const values: Array<{ actionId: string; value: string }> = [];
	for (const key of ledger.listCursorKeys(prefix)) {
		const value = ledger.getCursor(key);
		if (value !== undefined) values.push({ actionId: key.slice(prefix.length), value });
	}
	return values;
}

/**
 * Replaces `messageId`'s stored button values with `buttons`: a button without a `value` drops
 * out, and an empty list clears every key of the message.
 */
export function writeButtonValues(
	ledger: ButtonValueLedger,
	messageId: string,
	buttons: ReadonlyArray<{ actionId: string; value?: string }>,
): void {
	const prefix = buttonKeyPrefix(messageId);
	for (const key of ledger.listCursorKeys(prefix)) ledger.deleteCursor(key);
	for (const button of buttons) {
		if (button.value === undefined) continue;
		ledger.setCursor(`${prefix}${button.actionId}`, button.value);
	}
}
