import { join } from "node:path";
import { readRegularText } from "./stamp";

/**
 * `<home>/unfrozen-at`: ISO instant of the last `clearFreeze`. FROZEN itself is gone by then, so this is how
 * `monitors_stalled` knows the monitors the freeze held back have only just been let go.
 */
export function unfrozenAtPath(homeDir: string): string {
	return join(homeDir, "unfrozen-at");
}

/** `<home>/unfrozen-from`: ISO instant the lifted freeze started — the lower bound of the unfreeze grace. */
export function unfrozenFromPath(homeDir: string): string {
	return join(homeDir, "unfrozen-from");
}

/** ms epoch of an ISO stamp file; `undefined` without a readable stamp. */
const readStamp = (path: string): number | undefined => {
	try {
		const at = Date.parse(readRegularText(path).trim());
		return Number.isNaN(at) ? undefined : at;
	} catch {
		return undefined;
	}
};

/** When the last freeze was lifted (ms epoch); `undefined` without a readable stamp. */
export function readUnfrozenAt(homeDir: string): number | undefined {
	return readStamp(unfrozenAtPath(homeDir));
}

/** When the lifted freeze started (ms epoch); `undefined` without a readable stamp. */
export function readUnfrozenFrom(homeDir: string): number | undefined {
	return readStamp(unfrozenFromPath(homeDir));
}
