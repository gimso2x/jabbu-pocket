/** How many answered labels one conversation keeps. */
const KEEP = 20;

/**
 * The option labels the owner confirmed on `ask` cards (button, card reply or number reply), per conversation, in
 * memory only. A deadline's auto-pick never lands here. Each entry is evidence for one onboarding record: `take`
 * removes what it hands out.
 */
export class OwnerClicks {
	readonly #byOrigin = new Map<string, Array<{ label: string; at: number }>>();
	readonly #now: () => number;

	constructor(now: () => number) {
		this.#now = now;
	}

	record(originKey: string, label: string): void {
		const rows = this.#byOrigin.get(originKey) ?? [];
		rows.push({ label, at: this.#now() });
		this.#byOrigin.set(originKey, rows.slice(-KEEP));
	}

	/** Whether the owner confirmed exactly `label` after `after`; the matching entry is used up. */
	take(originKey: string, label: string, after: number | undefined): boolean {
		const rows = this.#byOrigin.get(originKey) ?? [];
		const at = rows.findIndex((row) => row.label === label && (after === undefined || row.at > after));
		if (at < 0) return false;
		rows.splice(at, 1);
		return true;
	}
}
