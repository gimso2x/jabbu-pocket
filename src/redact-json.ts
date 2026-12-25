/*
 * Masking for values shown as JSON (tool arguments): every string and object key is masked before serializing, since
 * an escaped line break or quote hides a secret's edge from the text patterns.
 */
import { CREDENTIAL_FIELDS, CREDENTIAL_SCHEME, isShellReference, REDACTED, redact } from "./redact";

const CREDENTIAL_KEYS = CREDENTIAL_FIELDS.map(({ names, floor, reference, flags }) => ({
	key: new RegExp(`\\b${names}$`, flags),
	floor,
	reference,
}));

/**
 * A `JSON.stringify` replacer for one serialization. A value under a credential name is masked whole from the same
 * length as in `name: value` text; an object or array under such a name passes the name on to everything inside.
 */
export function maskingReplacer(): (this: object, key: string, value: unknown) => unknown {
	const inherited = new WeakMap<object, number>();
	return function (this: object, key: string, value: unknown): unknown {
		const field = CREDENTIAL_KEYS.find((field) => field.key.test(key));
		const floor =
			inherited.get(this) ?? (field?.reference && isShellReference(String(value)) ? undefined : field?.floor);
		if (typeof value !== "object" || value === null) {
			const scalar = typeof value === "string" || typeof value === "number";
			if (floor !== undefined && scalar && String(value).replace(CREDENTIAL_SCHEME, "").length >= floor)
				return REDACTED;
			return typeof value === "string" ? redact(value) : value;
		}
		// Rebuilt only when a key needs masking, so an ordinary object (and a cycle through it) is serialized as is.
		const shown =
			Array.isArray(value) || Object.keys(value).every((name) => redact(name) === name)
				? value
				: Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name), item]));
		if (floor !== undefined) inherited.set(shown, floor);
		return shown;
	};
}
