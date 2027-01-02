import { createCipheriv, createHash } from "node:crypto";

// The standard security handler pads every password to 32 bytes with this string, so it also stands for an empty one.
const PADDING = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");
// PDF readers look for %PDF- and %%EOF within 1024 bytes of the start and end (ISO 32000-1 / PDF Reference H.3.4.18).
const BOUNDARY_BYTES = 1024;
const WHITESPACE = /[\0\t\n\f\r ]/;
// Dictionaries and arrays parse recursively, so deeper untrusted nesting parses as unknown instead of overflowing.
const MAX_DEPTH = 64;
const HASH_ALGS = ["sha256", "sha384", "sha512"] as const;

type PdfValue =
	| string
	| number
	| boolean
	| Buffer
	| Map<string, PdfValue>
	| Array<PdfValue>
	| { ref: number; generation: number }
	| undefined;

/**
 * Whether the bytes are missing a `%PDF-` header or a trailing `%%EOF` marker within 1024 bytes of each edge,
 * such as a download cut off mid-transfer.
 */
export function isTruncatedPdf(bytes: Uint8Array): boolean {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const head = buffer.subarray(0, BOUNDARY_BYTES);
	const tail = buffer.subarray(Math.max(0, buffer.byteLength - BOUNDARY_BYTES));
	return !head.includes("%PDF-") || !tail.includes("%%EOF");
}

/**
 * Whether the PDF can only be opened with a password. Permissions-only encryption (an empty open password) opens
 * without one, so only the open password counts. A PDF this cannot parse is assumed to open (fail-open).
 */
export function pdfNeedsPassword(bytes: Uint8Array): boolean {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buffer.indexOf("/Encrypt") === -1) return false;
	const text = buffer.toString("latin1");
	const encrypt = encryptDictionary(text);
	if (encrypt === undefined) return false;
	// Public-key handlers open only with the recipient's certificate.
	const filter = encrypt.get("Filter");
	if (typeof filter === "string" && filter !== "/Standard") return true;
	const revision = encrypt.get("R");
	const owner = encrypt.get("O");
	const user = encrypt.get("U");
	if (typeof revision !== "number" || !Buffer.isBuffer(owner) || !Buffer.isBuffer(user)) return false;
	if (revision >= 5) {
		if (user.length < 40) return false;
		return !hardened(user.subarray(32, 40), revision).equals(user.subarray(0, 32));
	}
	if (revision !== 2 && revision !== 3 && revision !== 4) return false;
	if (owner.length < 32 || user.length < (revision === 2 ? 32 : 16)) return false;
	const id = lastValue(text, "ID", (value) => Array.isArray(value) && Buffer.isBuffer(value[0]));
	const first = Array.isArray(id) && Buffer.isBuffer(id[0]) ? id[0] : Buffer.alloc(0);
	const version = encrypt.get("V");
	const length = encrypt.get("Length");
	const keyBytes = version === 4 ? 16 : revision === 2 || typeof length !== "number" ? 5 : Math.floor(length / 8);
	if (keyBytes < 5 || keyBytes > 16) return false;
	const key = fileKey({
		owner,
		permissions: encrypt.get("P"),
		id: first,
		revision,
		length: keyBytes,
		metadata: encrypt.get("EncryptMetadata") !== false,
	});
	if (revision === 2) return !rc4(key, PADDING).equals(user.subarray(0, 32));
	let check: Buffer = createHash("md5").update(PADDING).update(first).digest();
	for (let round = 0; round < 20; round++) {
		check = rc4(
			key.map((byte) => byte ^ round),
			check,
		);
	}
	return !check.equals(user.subarray(0, 16));
}

/** Algorithm 2 of ISO 32000-1, for the empty open password. */
function fileKey(input: {
	owner: Buffer;
	permissions: PdfValue;
	id: Buffer;
	revision: number;
	length: number;
	metadata: boolean;
}): Buffer {
	const permissions = Buffer.alloc(4);
	permissions.writeInt32LE(typeof input.permissions === "number" ? input.permissions | 0 : 0);
	const hash = createHash("md5")
		.update(PADDING)
		.update(input.owner.subarray(0, 32))
		.update(permissions)
		.update(input.id);
	if (input.revision >= 4 && !input.metadata) hash.update(Buffer.from([0xff, 0xff, 0xff, 0xff]));
	let key = hash.digest().subarray(0, input.length);
	if (input.revision < 3) return key;
	for (let round = 0; round < 50; round++) {
		key = createHash("md5").update(key).digest().subarray(0, input.length);
	}
	return key;
}

/** AES-256 hash for the empty password: plain SHA-256 at revision 5, Algorithm 2.B of ISO 32000-2 at 6+. */
function hardened(salt: Buffer, revision: number): Buffer {
	let key = createHash("sha256").update(salt).digest();
	if (revision === 5) return key;
	let last = 0;
	for (let round = 0; round < 64 || last > round - 32; round++) {
		const cipher = createCipheriv("aes-128-cbc", key.subarray(0, 16), key.subarray(16, 32)).setAutoPadding(false);
		const repeated = Buffer.concat(Array.from({ length: 64 }, () => key));
		const encrypted = Buffer.concat([cipher.update(repeated), cipher.final()]);
		let sum = 0;
		for (let i = 0; i < 16; i++) sum += encrypted[i] ?? 0;
		const alg = HASH_ALGS[sum % 3] ?? "sha256";
		key = createHash(alg).update(encrypted).digest();
		last = encrypted.at(-1) ?? 0;
	}
	return key.subarray(0, 32);
}

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
	const state = Uint8Array.from({ length: 256 }, (_, index) => index);
	for (let i = 0, j = 0; i < 256; i++) {
		const si = state[i] ?? 0;
		const kb = key[i % key.length] ?? 0;
		j = (j + si + kb) & 255;
		const sj = state[j] ?? 0;
		state[i] = sj;
		state[j] = si;
	}
	const out = Buffer.alloc(data.length);
	for (let index = 0, i = 0, j = 0; index < data.length; index++) {
		i = (i + 1) & 255;
		const si = state[i] ?? 0;
		j = (j + si) & 255;
		const sj = state[j] ?? 0;
		state[i] = sj;
		state[j] = si;
		out[index] = (data[index] ?? 0) ^ (state[(si + sj) & 255] ?? 0);
	}
	return out;
}

/**
 * The newest trailer's `/Encrypt` entry, either an inline dictionary or an indirect object reference.
 * Per ISO 32000-1, the encryption dictionary is never placed inside an object stream.
 */
function encryptDictionary(text: string): Map<string, PdfValue> | undefined {
	const value = lastValue(text, "Encrypt");
	if (value instanceof Map) return value;
	if (typeof value !== "object" || value === null || !("ref" in value)) return undefined;
	const object = Array.from(
		text.matchAll(new RegExp(`(?<![0-9])${value.ref}\\s+${value.generation}\\s+obj(?![A-Za-z0-9])`, "g")),
	).at(-1);
	if (object?.index === undefined) return undefined;
	const dictionary = parse(text, object.index + object[0].length)?.value;
	return dictionary instanceof Map ? dictionary : undefined;
}

function lastValue(text: string, key: string, accept?: (value: PdfValue) => boolean): PdfValue {
	for (const match of Array.from(text.matchAll(new RegExp(`/${key}(?![A-Za-z0-9#])`, "g"))).reverse()) {
		if (match.index === undefined) continue;
		const value = parse(text, match.index + match[0].length)?.value;
		if (accept === undefined || accept(value)) return value;
	}
	return undefined;
}

/** Reads the PDF object at `start`; names keep their slash, and anything unknown parses as `undefined`. */
function parse(text: string, start: number, depth = 0): { value: PdfValue; end: number } | undefined {
	if (depth > MAX_DEPTH) return undefined;
	const index = skip(text, start);
	const char = text[index];
	if (char === undefined) return undefined;
	if (text.startsWith("<<", index)) {
		const map = new Map<string, PdfValue>();
		let at = skip(text, index + 2);
		while (at < text.length && !text.startsWith(">>", at)) {
			const key = parse(text, at, depth + 1);
			if (typeof key?.value !== "string" || !key.value.startsWith("/")) return undefined;
			const value = parse(text, key.end, depth + 1);
			if (value === undefined) return undefined;
			map.set(key.value.slice(1), value.value);
			at = skip(text, value.end);
		}
		if (!text.startsWith(">>", at)) return undefined;
		return { value: map, end: at + 2 };
	}
	if (char === "<") {
		const end = text.indexOf(">", index);
		if (end === -1) return undefined;
		const hex = text.slice(index + 1, end).replace(/[^0-9a-fA-F]/g, "");
		return { value: Buffer.from(hex.length % 2 === 1 ? `${hex}0` : hex, "hex"), end: end + 1 };
	}
	if (char === "(") return literal(text, index);
	if (char === "[") {
		const items: Array<PdfValue> = [];
		let at = skip(text, index + 1);
		while (at < text.length && text[at] !== "]") {
			const item = parse(text, at, depth + 1);
			if (item === undefined) return undefined;
			items.push(item.value);
			at = skip(text, item.end);
		}
		if (text[at] !== "]") return undefined;
		return { value: items, end: at + 1 };
	}
	const token = /^\/?[^\0\t\n\f\r ()<>[\]{}/%]*/.exec(text.slice(index, index + 256))?.[0] ?? "";
	const end = index + token.length;
	if (token.startsWith("/")) return { value: token, end };
	if (token === "true" || token === "false") return { value: token === "true", end };
	if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token)) return token.length === 0 ? undefined : { value: undefined, end };
	const reference = /^\s+(\d+)\s+R(?![^\0\t\n\f\r ()<>[\]{}/%])/.exec(text.slice(end, end + 32));
	if (reference?.[1] !== undefined && /^\d+$/.test(token)) {
		return { value: { ref: Number(token), generation: Number(reference[1]) }, end: end + reference[0].length };
	}
	return { value: Number(token), end };
}

function literal(text: string, start: number): { value: Buffer; end: number } | undefined {
	const bytes: Array<number> = [];
	let depth = 1;
	for (let at = start + 1; at < text.length; at++) {
		const char = text[at];
		if (char === undefined) return undefined;
		if (char === ")" && --depth === 0) return { value: Buffer.from(bytes), end: at + 1 };
		if (char === "(") depth++;
		if (char !== "\\") {
			bytes.push(char.charCodeAt(0));
			continue;
		}
		const next = text[++at];
		if (next === undefined) return undefined;
		const octal = /^[0-7]{1,3}/.exec(text.slice(at, at + 3));
		if (octal?.[0] !== undefined) {
			bytes.push(parseInt(octal[0], 8) & 255);
			at += octal[0].length - 1;
			continue;
		}
		if (next === "\r" && text[at + 1] === "\n") at++;
		if (next === "\r" || next === "\n") continue;
		const escaped: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12 };
		bytes.push(escaped[next] ?? next.charCodeAt(0));
	}
	return undefined;
}

function skip(text: string, start: number): number {
	let at = start;
	while (at < text.length) {
		const char = text[at];
		if (char !== undefined && WHITESPACE.test(char)) {
			at++;
			continue;
		}
		if (char !== "%") return at;
		while (at < text.length && text[at] !== "\n" && text[at] !== "\r") at++;
	}
	return at;
}
