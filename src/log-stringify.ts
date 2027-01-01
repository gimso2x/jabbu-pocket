/**
 * `JSON.stringify` that never throws, for log field values: a top-level bigint prints as a number, a nested bigint
 * prints as a quoted number, a repeated (circular) reference reads `"[circular]"`, and a throwing `toJSON` (or any
 * other failure) reads `[unstringifiable]`. A shared but non-circular reference also reads `"[circular]"` on its
 * second occurrence — a replacer cannot tell it from a cycle, and a wrong label beats a lost log line.
 */
export function safeStringify(value: unknown, redactText?: (text: string) => string): string {
	if (typeof value === "bigint") return String(value);
	let redactFailed = false;
	let redactError: unknown;
	const mask = (text: string): string => {
		if (redactText === undefined) return text;
		try {
			return redactText(text);
		} catch (error) {
			redactFailed = true;
			redactError = error;
			throw error;
		}
	};
	try {
		if (typeof value === "string") return JSON.stringify(mask(value));
		const seen = new Set<object>();
		return (
			JSON.stringify(value, (_key, item) => {
				if (typeof item === "bigint") return String(item);
				if (typeof item === "string") return mask(item);
				if (typeof item === "object" && item !== null) {
					if (seen.has(item)) return "[circular]";
					seen.add(item);
					if (redactText !== undefined && !Array.isArray(item)) {
						let changed = false;
						const entries = Object.entries(item).map(([k, v]) => {
							const clean = mask(k);
							if (clean !== k) changed = true;
							return [clean, v] as const;
						});
						if (changed) return Object.fromEntries(entries);
					}
				}
				return item;
			}) ?? "null"
		);
	} catch {
		if (redactFailed) throw redactError;
		return "[unstringifiable]";
	}
}
