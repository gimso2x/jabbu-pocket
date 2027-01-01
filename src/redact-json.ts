/*
 * Masking for values shown as JSON (tool arguments): every string and object key is masked before serializing, since
 * an escaped line break or quote hides a secret's edge from the text patterns.
 */
import { AUTH_SCHEME, CREDENTIAL_FIELDS, isShellReference, REDACTED, redact } from "./redact";

interface FieldRule {
	floor: number;
	scheme: RegExp;
}

const CREDENTIAL_KEYS = CREDENTIAL_FIELDS.map(({ names, floor, reference, scheme, flags }) => ({
	key: new RegExp(`\\b${names}$`, flags),
	floor,
	reference,
	scheme,
}));
const AUTH_NAME_KEY = /^(?:proxy-)?authorization$/i;
const AUTH_RULE: FieldRule = { floor: 16, scheme: AUTH_SCHEME };

function isHarAuthObject(holder: object): boolean {
	if (Array.isArray(holder)) return false;
	for (const [k, v] of Object.entries(holder)) {
		const lower = k.toLowerCase();
		if ((lower === "name" || lower === "key") && typeof v === "string" && AUTH_NAME_KEY.test(v)) return true;
	}
	return false;
}

/**
 * A `JSON.stringify` replacer for one serialization. A value under a credential name is masked whole from the same
 * length as in `name: value` text; an object or array under such a name passes the name on to everything inside.
 */
export function maskingReplacer(): (this: object, key: string, value: unknown) => unknown {
	const inherited = new WeakMap<object, FieldRule>();
	return function (this: object, key: string, value: unknown): unknown {
		const field = CREDENTIAL_KEYS.find((field) => field.key.test(key));
		const rule: FieldRule | undefined =
			inherited.get(this) ??
			(field !== undefined
				? field.reference && isShellReference(String(value))
					? undefined
					: { floor: field.floor, scheme: field.scheme }
				: key.toLowerCase() === "value" && isHarAuthObject(this)
					? AUTH_RULE
					: undefined);
		if (typeof value !== "object" || value === null) {
			const scalar = typeof value === "string" || typeof value === "number";
			if (rule !== undefined && scalar && String(value).replace(rule.scheme, "").length >= rule.floor) return REDACTED;
			return typeof value === "string" ? redact(value) : value;
		}
		// Rebuilt only when a key needs masking, so an ordinary object (and a cycle through it) is serialized as is.
		const shown =
			Array.isArray(value) || Object.keys(value).every((name) => redact(name) === name)
				? value
				: Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name), item]));
		if (rule !== undefined) inherited.set(shown, rule);
		return shown;
	};
}
