import type { OmpEvent } from "../../src/omp/driver";
import { FakeOmpDriver } from "../../src/omp/fake-driver";

/** FakeOmpDriver that remembers its event subscribers so a test can push an event through them at a moment it picks. */
export class ListeningDriver extends FakeOmpDriver {
	readonly #listeners = new Set<(event: OmpEvent) => void>();

	override onEvent(listener: (event: OmpEvent) => void): () => void {
		this.#listeners.add(listener);
		const off = super.onEvent(listener);
		return () => {
			this.#listeners.delete(listener);
			off();
		};
	}

	/** Test control: the child reports `event` now. */
	emitEvent(event: OmpEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}
