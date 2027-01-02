// The rules `config-keys.ts` declares `config.json` with: one rule per key gives its type, its check and its error field.
// Messages carry the offending path and field names only, never file contents or values.
import { escapeControl } from "./escape-control";

export type ConfigErrorCode =
	| "home_missing"
	| "home_permissions"
	| "home_relative"
	| "config_missing"
	| "config_unreadable"
	| "config_invalid_json"
	| "config_invalid"
	| "secret_missing"
	| "secret_permissions";

export class ConfigError extends Error {
	readonly code: ConfigErrorCode;
	readonly path: string;

	constructor(code: ConfigErrorCode, path: string, detail?: string) {
		super(`${code}: ${path}${detail ? ` (${detail})` : ""}`);
		this.name = "ConfigError";
		this.code = code;
		this.path = path;
	}
}

export interface ConfigWarning {
	field: string;
	reason:
		| "unknown_key"
		| "unsafe_name"
		| "unusable"
		| "config_key_ignored"
		| "unknown_thinking_level"
		| "non_agy_model"
		| "never_fires";
}

/** The file being judged: `home` resolves relative paths, `boot` turns on the checks of files and repositories a start needs. */
export interface ConfigContext {
	path: string;
	home: string;
	boot: boolean;
	warnings: ConfigWarning[];
}

export function invalid(path: string, field: string): never {
	// `field` can carry a key name out of the file, which the CLI and status print as it is.
	throw new ConfigError("config_invalid", path, `field=${escapeControl(field)}`);
}

/** Judges one value of the file and returns what the loaded config holds; `undefined` leaves the key out. */
export interface Rule<T> {
	(value: unknown, field: string, ctx: ConfigContext): T;
	/** Judged even when the key is absent. */
	readonly required?: boolean;
}
export type Spec = Record<string, Rule<unknown>>;
type Required<T> = Rule<T> & { readonly required: true };
/** What a rule loads. */
export type Value<R> = R extends Rule<infer T> ? Exclude<T, undefined> : never;
type RequiredKey<S> = { [K in keyof S]: S[K] extends Required<unknown> ? K : never }[keyof S];
type RemovedKey<S> = { [K in keyof S]: [Value<S[K]>] extends [never] ? K : never }[keyof S];
/** The loaded type of a block: required keys, then optional ones; removed keys have none. */
export type Loaded<S> = { [K in RequiredKey<S>]: Value<S[K]> } & {
	[K in Exclude<keyof S, RequiredKey<S> | RemovedKey<S>>]?: Value<S[K]>;
};

/** Control characters (NUL included) never belong in a path, argument or name that later reaches spawn or the filesystem. */
const CONTROL_CHARS = /\p{Cc}/u;
const isString = (value: unknown): value is string => typeof value === "string";
type Test = RegExp | ((text: string) => boolean);
const passes = (test: Test, text: string): boolean => (test instanceof RegExp ? test.test(text) : test(text));

/** A value `test` accepts, else the field is invalid. */
export const is =
	<T>(test: (value: unknown) => boolean): Rule<T> =>
	(value, field, ctx) =>
		test(value) ? (value as T) : invalid(ctx.path, field);
/** A string `test` accepts, judged by it alone. */
export const match = (test: Test): Rule<string> => is((value) => isString(value) && passes(test, value));
/** A string that is not blank and has no control character, and passes `test` when given. */
export const text = (test: Test = /^/): Rule<string> =>
	match((value) => value.trim() !== "" && !CONTROL_CHARS.test(value) && passes(test, value));
export const bool: Rule<boolean> = is((value) => typeof value === "boolean");
/** An integer in `[min, max]`; a safe one unless `max` says otherwise. */
export const int = (min: number, max = Number.MAX_SAFE_INTEGER): Rule<number> =>
	is((value) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max);
/** A finite number above 0, at most `max`. */
export const positive = (max = Number.MAX_VALUE): Rule<number> =>
	is((value) => typeof value === "number" && value > 0 && value <= max);
/** One of `values`; `note` says in the message what is accepted. */
export const oneOf =
	<const T>(values: readonly T[], note?: string): Rule<T> =>
	(value, field, ctx) =>
		values.includes(value as T) ? (value as T) : invalid(ctx.path, note === undefined ? field : `${field} (${note})`);

/** An array of `min`..`max` items, each judged as the whole field; with `at` a bad item is named by its index. */
export const list =
	<T>(item: Rule<T>, { min = 0, max = Number.POSITIVE_INFINITY, at = false } = {}): Rule<T[]> =>
	(value, field, ctx) => {
		if (!Array.isArray(value) || value.length < min || value.length > max) invalid(ctx.path, field);
		return value.map((entry, i) => item(entry, at ? `${field}.${i}` : field, ctx));
	};

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	const record = typeof value === "object" && value !== null && !Array.isArray(value);
	return record ? (value as Record<string, unknown>) : undefined;
}

/**
 * An object with any keys. `key` returns the loaded form of a key, undefined for a bad one. Two distinct keys that load as
 * one ("/srv/a" and "/srv/a/") are refused: the second would silently overwrite the first.
 * A bad entry is named by its key, or as the whole field with `at: false`.
 */
export const mapOf =
	<T>(entry: Rule<T>, key: (key: string) => string | undefined, { at = true } = {}): Rule<Record<string, T>> =>
	(value, field, ctx) => {
		const out = new Map<string, T>();
		for (const [raw, item] of Object.entries(asRecord(value) ?? invalid(ctx.path, field))) {
			const where = at ? `${field}.${raw}` : field;
			const name = key(raw);
			if (name === undefined || out.has(name)) invalid(ctx.path, where);
			out.set(name, entry(item, where, ctx));
		}
		return Object.fromEntries(out);
	};

/**
 * An object of declared keys. A key not in `spec` is refused as `<field>.<key>` before the declared ones are judged; with
 * `unknown: "last"` after them (a misspelled required key is then reported as missing), with `"warn"` only warned.
 * `blame`: the key a value that is no object is reported as.
 */
export const obj =
	<S extends Spec>(
		spec: S,
		{ blame, unknown = "first" }: { blame?: string; unknown?: "warn" | "first" | "last" } = {},
	): Rule<Loaded<S>> =>
	(value, field, ctx) => {
		const at = (key: string): string => (field === "" ? key : `${field}.${key}`);
		const record = asRecord(value) ?? invalid(ctx.path, blame === undefined ? field : at(blame));
		const undeclared = Object.keys(record).filter((key) => !Object.hasOwn(spec, key));
		if (unknown === "first" && undeclared[0] !== undefined) invalid(ctx.path, at(undeclared[0]));
		if (unknown === "warn")
			ctx.warnings.push(...undeclared.map((key) => ({ field: at(key), reason: "unknown_key" }) as const));
		const out: Record<string, unknown> = {};
		for (const [key, judge] of Object.entries(spec)) {
			if (record[key] === undefined && judge.required !== true) continue;
			const loaded = judge(record[key], at(key), ctx);
			if (loaded !== undefined) out[key] = loaded;
		}
		if (unknown === "last" && undeclared[0] !== undefined) invalid(ctx.path, at(undeclared[0]));
		return out as Loaded<S>;
	};

/** `judge` for a key that must be there. */
export const need = <T>(judge: Rule<T>): Required<T> =>
	Object.assign<Rule<T>, { required: true }>((...args) => judge(...args), { required: true });
/** `judge` for a key that loads as `make()` when absent. */
export const orElse = <T>(judge: Rule<T>, make: () => T): Required<T> =>
	need((value, field, ctx) => (value === undefined ? make() : judge(value, field, ctx)));
/** What `judge` loaded, turned into something else (or refused) by `change`. */
export const to =
	<T, U>(judge: Rule<T>, change: (loaded: T, field: string, ctx: ConfigContext) => U): Rule<U> =>
	(value, field, ctx) =>
		change(judge(value, field, ctx), field, ctx);
/** `judge` plus a check across its parts: `wrong` returns the part to blame (`""`: the field itself), or false. */
export const check = <T>(judge: Rule<T>, wrong: (loaded: T) => string | false | undefined): Rule<T> =>
	to(judge, (loaded, field, ctx) => {
		const part = wrong(loaded);
		if (isString(part)) invalid(ctx.path, part === "" ? field : `${field}.${part}`);
		return loaded;
	});

/** A removed key: a file that still has it is refused with `note`, never loaded as a silent no-op (I12). */
export const removed =
	(note: string, name?: string): Rule<never> =>
	(_value, field, ctx) =>
		invalid(ctx.path, `${name ?? field} (${note})`);
/** A removed key an old file may still hold: dropped with a warning whatever its value, so the daemon still starts. */
export const ignored =
	(reason: ConfigWarning["reason"] = "config_key_ignored"): Rule<undefined> =>
	(_value, field, ctx) => {
		ctx.warnings.push({ field, reason });
		return undefined;
	};
