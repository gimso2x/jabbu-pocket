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

/**
 * Writes the new buttons' values without dropping the ones the new set retires: a click that races the edit still
 * reads the old value of a retiring button until the edit lands. Returns the snapshot to restore from and the
 * retired action ids to drop once the edit has landed. A button without a `value` retires its key too.
 */
export function stageButtonValues(
	ledger: ButtonValueLedger,
	messageId: string,
	buttons: ReadonlyArray<{ actionId: string; value?: string }>,
): { previous: Array<{ actionId: string; value: string }>; held: string[] } {
	const previous = readButtonValues(ledger, messageId);
	const prefix = buttonKeyPrefix(messageId);
	const kept = new Set(buttons.filter((button) => button.value !== undefined).map((button) => button.actionId));
	const held = previous.filter((item) => !kept.has(item.actionId)).map((item) => item.actionId);
	for (const button of buttons) {
		if (button.value === undefined) continue;
		ledger.setCursor(`${prefix}${button.actionId}`, button.value);
	}
	return { previous, held };
}

/** Drops `actionIds` of `messageId` from the ledger (the edit that retired them has landed). */
export function deleteButtonValues(ledger: ButtonValueLedger, messageId: string, actionIds: readonly string[]): void {
	const prefix = buttonKeyPrefix(messageId);
	for (const actionId of actionIds) ledger.deleteCursor(`${prefix}${actionId}`);
}

/**
 * One message's in-flight button edits: staging writes the new values while holding the retiring ones, and a
 * restore only runs while no newer edit of the same message has staged since — a stale restore cannot clobber a
 * newer edit's live values. `commit` drops the held values once the edit has landed.
 */
export class ButtonEditGuard {
	readonly #generations = new Map<string, number>();

	stage(
		ledger: ButtonValueLedger,
		messageId: string,
		buttons: ReadonlyArray<{ actionId: string; value?: string }>,
	): { restore: () => void; commit: () => void } {
		const { previous, held } = stageButtonValues(ledger, messageId, buttons);
		const generation = (this.#generations.get(messageId) ?? 0) + 1;
		this.#generations.set(messageId, generation);
		const current = (): boolean => this.#generations.get(messageId) === generation;
		return {
			restore: () => {
				if (current()) writeButtonValues(ledger, messageId, previous);
			},
			commit: () => {
				if (!current()) return;
				deleteButtonValues(ledger, messageId, held);
				this.#generations.delete(messageId);
			},
		};
	}
}
