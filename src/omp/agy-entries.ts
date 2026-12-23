import { OmpDriverError, type OmpEntries, type OmpEntry } from "./driver";

/**
 * Entries kept per live child: the transcript mirror is bounded — the on-disk session file holds the full
 * history, so the mirror keeps only the live window (a turn's cursors are always recent).
 */
export const AGY_ENTRIES_CAP = 2000;

/**
 * Bounded transcript mirror with an O(1) id → position lookup for `entriesSince`.
 *
 * Entries of the CURRENT child only: cleared on every (re)spawn, cursors before it become `unknown_since`.
 * Absolute indices never change once recorded: trimming drops from the front and shifts `#base`, so a turn
 * that started before a trim still slices from its own start (or slices to nothing when that start is
 * itself trimmed away). Shared helpers append to the live array directly; the driver calls `sync()` after
 * them so the index and the cap stay current.
 */
export class AgyEntryLog {
	#entries: OmpEntry[] = [];
	/** id → absolute index (never changes once recorded; trimming only drops from the front). */
	#index = new Map<string, number>();
	/** Absolute index of `#entries[0]`: entries dropped from the front shift it. */
	#base = 0;
	/** Absolute index one past the last entry recorded in `#index`. */
	#synced = 0;

	/** The live array: shared helpers append to it directly, then the driver calls `sync()`. */
	get entries(): OmpEntry[] {
		return this.#entries;
	}

	get length(): number {
		return this.#entries.length;
	}

	/** Absolute index one past the last entry: a turn starting now slices from here. */
	get endIndex(): number {
		return this.#base + this.#entries.length;
	}

	get leafId(): string | null {
		return this.#entries.at(-1)?.id ?? null;
	}

	push(entry: OmpEntry): void {
		this.#entries.push(entry);
		this.sync();
	}

	/** Drops the last entry (a prompt the child never accepted) and forgets its id. */
	pop(): OmpEntry | undefined {
		const entry = this.#entries.pop();
		if (entry !== undefined) {
			this.#index.delete(entry.id);
			this.#synced -= 1;
		}
		return entry;
	}

	clear(): void {
		this.#entries = [];
		this.#index.clear();
		this.#base = 0;
		this.#synced = 0;
	}

	/**
	 * Keeps only the last entry matching `keep` (a lost trajectory keeps its last user entry). Survivors keep
	 * their absolute indices, so a turn that started before the drop still slices from its own start.
	 */
	retainLast(keep: (entry: OmpEntry) => boolean): void {
		let kept: OmpEntry | undefined;
		let keptAt = 0;
		for (const [i, entry] of this.#entries.entries()) {
			if (!keep(entry)) continue;
			kept = entry;
			keptAt = this.#base + i;
		}
		if (kept === undefined) {
			this.#base += this.#entries.length;
			this.#entries = [];
			this.#index.clear();
			this.#synced = this.#base;
			return;
		}
		this.#entries = [kept];
		this.#index.clear();
		this.#index.set(kept.id, keptAt);
		this.#base = keptAt;
		this.#synced = keptAt + 1;
	}

	/** Records entries appended since the last call and drops the oldest past the cap. */
	sync(): void {
		const from = Math.max(0, this.#synced - this.#base);
		for (let i = from; i < this.#entries.length; i++) {
			const entry = this.#entries[i];
			if (entry !== undefined) this.#index.set(entry.id, this.#base + i);
		}
		this.#synced = this.#base + this.#entries.length;
		const excess = this.#entries.length - AGY_ENTRIES_CAP;
		if (excess <= 0) return;
		for (const dropped of this.#entries.splice(0, excess)) this.#index.delete(dropped.id);
		this.#base += excess;
	}

	/**
	 * Entries strictly after `since` (O(1) lookup), or every retained entry with no cursor. A dropped id still
	 * throws `unknown_since`, exactly like an id from before the current child.
	 */
	entriesSince(since?: string): OmpEntries {
		this.sync();
		const leafId = this.leafId;
		if (since === undefined) return { entries: [...this.#entries], leafId };
		const index = this.#index.get(since);
		if (index === undefined) throw new OmpDriverError("unknown_since", `no such entry: ${since}`);
		return { entries: this.#entries.slice(index - this.#base + 1), leafId };
	}

	/** Entries from absolute index `start` on (a turn's handoff slice); empty when `start` itself was dropped, since a
	 * partial turn must not pass for the whole one. */
	sliceFrom(start: number): readonly OmpEntry[] {
		return start < this.#base ? [] : this.#entries.slice(start - this.#base);
	}
}
