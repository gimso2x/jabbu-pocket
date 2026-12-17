import { Database } from "bun:sqlite";
import { openStore } from "../../src/store/db";

/** Creates the store schema at `path` (timezone Asia/Seoul, clock fixed at `now`) and closes it again. */
export function createStore(path: string, now: number): void {
	openStore({ timezone: "Asia/Seoul", path, clock: { now: () => now }, redact: (text) => text }).close();
}

/** `createStore`, then a strict connection to it for raw seeding; the caller closes it. */
export function openSeeded(path: string, now: number): Database {
	createStore(path, now);
	return new Database(path, { strict: true });
}
