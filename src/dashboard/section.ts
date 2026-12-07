import { redact } from "../redact";

export const ERROR_CHARS = 200;

/** Every section either carries its data or says why it could not; one failed section never breaks the others. */
export type Section<T> = ({ ok: true } & T) | { ok: false; error: string };

export const message = (error: unknown): string =>
	redact(error instanceof Error ? error.message : String(error)).slice(0, ERROR_CHARS);

export async function section<T>(build: () => T | Promise<T>): Promise<Section<T>> {
	try {
		return { ok: true, ...(await build()) };
	} catch (error) {
		return { ok: false, error: message(error) };
	}
}
