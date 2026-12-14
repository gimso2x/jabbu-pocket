/**
 * Logs a repeating failure once per cause: `first(false, cause)` is true only when a failed check's cause differs from
 * the last one, and `first(true, …)` (a success) forgets it, so the same cause after a success warns again.
 */
export class CauseOnce {
	#last: string | undefined;

	first(ok: boolean, cause: string | undefined): boolean {
		const next = ok ? undefined : (cause ?? "");
		const isNew = next !== undefined && next !== this.#last;
		this.#last = next;
		return isNew;
	}
}
