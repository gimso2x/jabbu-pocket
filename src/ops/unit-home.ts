// The home a systemd unit runs a daemon with, read back from `systemctl show -p Environment`.

/** A unit whose `Environment=` names `JABBU_HOME` in a form `unitJabbuHome` cannot read: the apply must not guess its home. */
export class UnitHomeUnreadableError extends Error {
	/** Units the scan read before hitting the unreadable one; empty when the throw came from a single-unit read. */
	readonly found: Array<{ unit: string; homeDir: string }>;
	/** Every unit whose `Environment=` was unparseable, in scan order. */
	readonly unreadable: string[];
	constructor(unit: string, found: Array<{ unit: string; homeDir: string }> = [], unreadable: string[] = [unit]) {
		super(`cannot read JABBU_HOME of unit ${unit}: unparseable Environment= (apply stopped; nothing restarted)`);
		this.name = "UnitHomeUnreadableError";
		this.found = found;
		this.unreadable = unreadable;
	}
}

/**
 * `JABBU_HOME` of a `systemctl show -p Environment` value: whitespace-separated assignments, each possibly quoted
 * like systemd does (`"JABBU_HOME=/h/with space"`, backslash escapes inside quotes). Undefined when it is not set.
 */
export function unitJabbuHome(unit: string, environment: string): string | undefined {
	const words: string[] = [];
	let current = "";
	let quote: string | undefined;
	let started = false;
	for (let i = 0; i < environment.length; i++) {
		const ch = environment[i] as string;
		if (quote !== undefined) {
			if (ch === "\\" && i + 1 < environment.length) current += environment[++i];
			else if (ch === quote) quote = undefined;
			else current += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			started = true;
		} else if (/\s/.test(ch)) {
			if (started) words.push(current);
			current = "";
			started = false;
		} else {
			current += ch;
			started = true;
		}
	}
	if (quote !== undefined) throw new UnitHomeUnreadableError(unit);
	if (started) words.push(current);
	const found = words.find((word) => word.startsWith("JABBU_HOME="));
	if (found === undefined) return undefined;
	const home = found.slice("JABBU_HOME=".length);
	if (home === "") throw new UnitHomeUnreadableError(unit);
	return home;
}

/**
 * `unitJabbuHome` for a multi-unit scan: an unreadable unit records its name in `unreadable` and yields `undefined`
 * (the caller keeps scanning and reports the unreadable units itself); other errors still throw.
 */
export function unitJabbuHomeLenient(
	unit: string,
	environment: string,
	unreadable: string[],
	defaultHome: string,
): string | undefined {
	try {
		return unitJabbuHome(unit, environment) ?? defaultHome;
	} catch (error) {
		if (error instanceof UnitHomeUnreadableError) {
			unreadable.push(unit);
			return undefined;
		}
		throw error;
	}
}
