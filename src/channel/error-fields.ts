// Log fields of a thrown value: its message and the first stack frames, so a recurring `*_failed` line names the point
// that threw. `errorText` (a plain one-line message) stays in `text.ts`.
/** Frames of an error stack kept in the log; the message line is the `error` field, so frames start after it. */
const ERROR_STACK_FRAMES = 5;
/** Cause levels kept in the log; a deeper chain is cut, not chased. */
const ERROR_CAUSE_DEPTH = 2;

/**
 * The `cause` chain of an error as one line (`outer cause: inner cause`), so a wrapped error names its reason in
 * the log instead of only the wrapper. A string cause reads as-is; anything else is not a reason. The logger
 * redacts the result as usual.
 */
export function errorCause(err: unknown): string | undefined {
	let cause: unknown = err instanceof Error ? err.cause : undefined;
	if (cause === undefined) return undefined;
	const parts: string[] = [];
	for (let depth = 0; depth < ERROR_CAUSE_DEPTH; depth++) {
		const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : undefined;
		if (message === undefined) return parts.length === 0 ? undefined : parts.join(": ");
		parts.push(message);
		cause = cause instanceof Error ? cause.cause : undefined;
		if (cause === undefined) break;
	}
	return parts.join(": ");
}

/** Log fields for an error: message + first stack frames, so a recurring `*_failed` line names the throw site. */
export function errorFields(err: unknown): { error: string; stack?: string; cause?: string } {
	if (err instanceof Error) {
		const lines = (err.stack ?? "").split("\n");
		const frames = lines.slice(1, 1 + ERROR_STACK_FRAMES).join("\n");
		const fields: { error: string; stack?: string; cause?: string } =
			frames === "" ? { error: err.message } : { error: err.message, stack: frames };
		const cause = errorCause(err);
		if (cause !== undefined) fields.cause = cause;
		return fields;
	}
	return { error: String(err) };
}
