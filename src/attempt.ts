/** `fn()`, or what `onError` makes of the error it throws: the expression form of a try/catch with a fallback value. */
export function attempt<T, F>(fn: () => T, onError: (error: unknown) => F): T | F {
	try {
		return fn();
	} catch (error) {
		return onError(error);
	}
}

/** The message of a thrown value: `Error.message`, else its text. */
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The `code` string of a thrown value (`ENOENT`, …). */
export const errorCode = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
