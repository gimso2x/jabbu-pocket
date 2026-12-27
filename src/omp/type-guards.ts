/** Canonical object guard for this package: narrows to an object; fields stay `unknown`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** `value` without its undefined fields: an answer that is not known leaves its key out. */
export const defined = <T extends object>(value: T): T =>
	Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
/** `value` when it is a string; undefined for anything else. */
export const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
/** `value` when it is a finite number; undefined for anything else. */
export const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;
/** `value` when it is an object, else an empty one: its fields can be read either way. */
export const rec = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
/** The entries of a plain object; none for an array or anything else. */
export const entriesOf = (value: unknown): [string, unknown][] =>
	isRecord(value) && !Array.isArray(value) ? Object.entries(value) : [];
/** `value` when it is an array, else an empty one. */
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
