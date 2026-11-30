/**
 * `JSON.stringify` that never throws, for log field values: a top-level bigint prints as a number, a nested bigint
 * prints as a quoted number, a repeated (circular) reference reads `"[circular]"`, and a throwing `toJSON` (or any
 * other failure) reads `[unstringifiable]`. A shared but non-circular reference also reads `"[circular]"` on its
 * second occurrence — a replacer cannot tell it from a cycle, and a wrong label beats a lost log line.
 */
export function safeStringify(value: unknown): string {
	if (typeof value === "bigint") return String(value);
	const seen = new Set<object>();
	try {
		return (
			JSON.stringify(value, (_key, item) => {
				if (typeof item === "bigint") return String(item);
				if (typeof item === "object" && item !== null) {
					if (seen.has(item)) return "[circular]";
					seen.add(item);
				}
				return item;
			}) ?? "null"
		);
	} catch {
		return "[unstringifiable]";
	}
}
