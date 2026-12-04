// A small JSON reader that keeps the line and column of every value, so a scenario file's mistake is reported
// where it is (`JSON.parse` only says "unexpected token"). Strict JSON: no comments, no trailing commas.

export interface JsonNode {
	line: number;
	col: number;
	value: JsonValueNode;
}

export type JsonValueNode =
	| { kind: "string"; text: string }
	| { kind: "number"; num: number }
	| { kind: "literal"; text: "true" | "false" | "null" }
	| { kind: "array"; items: JsonNode[] }
	| { kind: "object"; props: Array<{ key: string; keyNode: JsonNode; node: JsonNode }> };

/** A syntax error with the 1-based position it was found at. */
export class JsonSyntaxError extends Error {
	constructor(
		message: string,
		readonly line: number,
		readonly col: number,
	) {
		super(message);
	}
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const ESCAPES: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const MAX_DEPTH = 32;

export function parseJsonLoc(text: string): JsonNode {
	let pos = 0;
	let line = 1;
	let lineStart = 0;
	const here = () => ({ line, col: pos - lineStart + 1 });
	const fail = (message: string): never => {
		throw new JsonSyntaxError(message, here().line, here().col);
	};
	const skipSpace = () => {
		while (pos < text.length) {
			const ch = text[pos];
			if (ch === "\n") {
				line++;
				lineStart = pos + 1;
			} else if (ch !== " " && ch !== "\t" && ch !== "\r") return;
			pos++;
		}
	};
	const readString = (): string => {
		pos++; // opening quote
		let out = "";
		while (pos < text.length) {
			const ch = text[pos] as string;
			if (ch === '"') {
				pos++;
				return out;
			}
			if (ch === "\n") return fail("줄 끝까지 닫히지 않은 문자열");
			// JSON.parse rejects every raw U+0000–U+001F inside a string, not just a newline.
			if (ch < " ") return fail("제어 문자는 이스케이프해야 함");
			if (ch === "\\") {
				const esc = text[pos + 1] ?? "";
				if (esc === "u") {
					const hex = text.slice(pos + 2, pos + 6);
					if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail("잘못된 \\u 이스케이프");
					out += String.fromCharCode(Number.parseInt(hex, 16));
					pos += 6;
				} else if (Object.hasOwn(ESCAPES, esc)) {
					out += ESCAPES[esc];
					pos += 2;
				} else return fail(`잘못된 이스케이프 \\${esc}`);
			} else {
				out += ch;
				pos++;
			}
		}
		return fail("닫히지 않은 문자열");
	};
	const readValue = (depth: number): JsonNode => {
		skipSpace();
		const at = here();
		const ch = text[pos];
		if (depth > MAX_DEPTH) return fail("중첩이 너무 깊음");
		if (ch === '"') return { ...at, value: { kind: "string", text: readString() } };
		if (ch === "[") {
			pos++;
			const items: JsonNode[] = [];
			skipSpace();
			if (text[pos] === "]") {
				pos++;
				return { ...at, value: { kind: "array", items } };
			}
			for (;;) {
				items.push(readValue(depth + 1));
				skipSpace();
				if (text[pos] === ",") pos++;
				else if (text[pos] === "]") {
					pos++;
					return { ...at, value: { kind: "array", items } };
				} else return fail("`,` 또는 `]`가 와야 함");
			}
		}
		if (ch === "{") {
			pos++;
			const props: Array<{ key: string; keyNode: JsonNode; node: JsonNode }> = [];
			skipSpace();
			if (text[pos] === "}") {
				pos++;
				return { ...at, value: { kind: "object", props } };
			}
			for (;;) {
				skipSpace();
				if (text[pos] !== '"') return fail("키는 큰따옴표 문자열이어야 함");
				const keyAt = here();
				const key = readString();
				skipSpace();
				if (text[pos] !== ":") return fail("`:`가 와야 함");
				pos++;
				props.push({ key, keyNode: { ...keyAt, value: { kind: "string", text: key } }, node: readValue(depth + 1) });
				skipSpace();
				if (text[pos] === ",") pos++;
				else if (text[pos] === "}") {
					pos++;
					return { ...at, value: { kind: "object", props } };
				} else return fail("`,` 또는 `}`가 와야 함");
			}
		}
		for (const word of ["true", "false", "null"] as const) {
			if (text.startsWith(word, pos)) {
				pos += word.length;
				return { ...at, value: { kind: "literal", text: word } };
			}
		}
		NUMBER.lastIndex = pos;
		const match = NUMBER.exec(text);
		if (match === null)
			return fail(ch === undefined ? "값이 필요한데 파일이 끝남" : `예상하지 못한 글자 ${JSON.stringify(ch)}`);
		pos += match[0].length;
		return { ...at, value: { kind: "number", num: Number(match[0]) } };
	};
	const root = readValue(0);
	skipSpace();
	if (pos < text.length) fail("값 뒤에 글자가 더 있음");
	return root;
}
