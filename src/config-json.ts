// Duplicate-key scan for config.json: `JSON.parse` silently keeps the last occurrence of a duplicated key, so a
// hand-edited file can say one thing while the daemon runs another. This brace/string-aware scanner throws
// `config_invalid_json` naming the duplicated key (never its value) before parsing; anything it cannot follow
// structurally is left for `JSON.parse` to report.
import { ConfigError } from "./config-validate";

/**
 * Throws `config_invalid_json` naming the first duplicated key in any object, or returns silently when the text
 * has none (or when it is not structurally followable — `JSON.parse` reports that instead). Keys are compared
 * after JSON unescaping, so `"a"` and `"\u0061"` count as one key. The key is `JSON.stringify`-quoted in the
 * message, so a control character in it cannot forge a log line.
 */
export function assertNoDuplicateKeys(configPath: string, text: string): void {
	const frames: Array<Set<string> | null> = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "{") {
			frames.push(new Set());
			i++;
		} else if (ch === "[") {
			frames.push(null);
			i++;
		} else if (ch === "}" || ch === "]") {
			frames.pop();
			i++;
		} else if (ch === '"') {
			const string = readString(text, i);
			if (string === undefined) return;
			const [raw, end] = string;
			let key: string;
			try {
				key = JSON.parse(raw) as string;
			} catch {
				return;
			}
			let j = end;
			while (j < text.length && /\s/.test(text[j] ?? "")) j++;
			const frame = frames.at(-1);
			if (text[j] === ":" && frame !== undefined && frame !== null) {
				if (frame.has(key))
					throw new ConfigError("config_invalid_json", configPath, `duplicate key ${JSON.stringify(key)}`);
				frame.add(key);
			}
			i = end;
		} else {
			i++;
		}
	}
}

/** A JSON string starting at `start` (the opening quote): its raw token and the index past the closing quote. */
function readString(text: string, start: number): [string, number] | undefined {
	let i = start + 1;
	while (i < text.length) {
		const ch = text[i];
		if (ch === '"') return [text.slice(start, i + 1), i + 1];
		if (ch === "\\") i += 2;
		else i++;
	}
	return undefined;
}
