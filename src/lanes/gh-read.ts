import type { PrTools } from "./pr";

/**
 * The one way a GitHub API answer is read (a PR's CI verdict, the pr-watch): a call as JSON, a listing page by page,
 * and a row checked against the field types it must have. A partial or malformed answer throws.
 */

export type Row = Record<string, unknown>;
export type Api = (endpoint: string) => Promise<unknown>;
/** `gh api graphql` 한 번: 질의와 변수로 JSON 하나를 돌려준다. */
export type Graphql = (query: string, variables: Record<string, string | number>) => Promise<unknown>;
type GhCall = { cwd: string; signal: AbortSignal };

/** `gh api …` as JSON; a failure message carries the start of gh's stderr. */
async function ghApi(tools: PrTools, run: GhCall, name: string, args: string[]): Promise<unknown> {
	const result = await tools.gh(["api", ...args], run);
	if (result.code !== 0) {
		throw new Error(`gh api ${name}: exit ${result.code}: ${result.stderr.trim().slice(0, 300)}`);
	}
	try {
		return JSON.parse(result.stdout) as unknown;
	} catch {
		throw new Error(`gh api ${name}: invalid JSON`);
	}
}

/** `gh api --method GET <endpoint>` as a JSON reader. */
export const ghApiOf =
	(tools: PrTools, run: GhCall): Api =>
	(endpoint) =>
		ghApi(tools, run, endpoint, ["--method", "GET", endpoint]);

/** `gh api graphql -f query=… -F <var>=…` as a JSON reader. */
export const ghGraphqlOf =
	(tools: PrTools, run: GhCall): Graphql =>
	(query, variables) => {
		const fields = Object.entries(variables).flatMap(([key, value]) => [
			typeof value === "number" ? "-F" : "-f",
			`${key}=${value}`,
		]);
		return ghApi(tools, run, "graphql", ["graphql", "-f", `query=${query}`, ...fields]);
	};

/** The login `gh` is signed in as. */
export const ghLoginOf = async (api: Api): Promise<string> => {
	const name = rec(await api("user"))?.login;
	if (typeof name !== "string" || name === "") throw new Error("gh api user: no login");
	return name;
};

export const rec = (value: unknown): Row | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : undefined;

interface FieldTypes {
	string: string;
	number: number;
	/** A whole number, safe to compare and to print. */
	id: number;
	boolean: boolean;
	object: Row;
	list: unknown[];
	"string?": string | null;
	"object?": Row | null;
}
type Shape = Record<string, keyof FieldTypes>;

/** `value` as a row whose fields have the types `shape` names, else throws `bad`; a `?` type takes `null` too, never a missing key. */
export function shaped<S extends Shape>(
	value: unknown,
	shape: S,
	bad: string,
): Row & { [K in keyof S]: FieldTypes[S[K]] } {
	const row = rec(value);
	const fits = ([key, type]: [string, string]): boolean => {
		const field = row?.[key];
		if (type.endsWith("?") && field === null) return true;
		if (type === "id") return Number.isSafeInteger(field);
		if (type === "list") return Array.isArray(field);
		return type.startsWith("object") ? rec(field) !== undefined : typeof field === type.replace("?", "");
	};
	if (row === undefined || !Object.entries(shape).every(fits)) throw new Error(bad);
	return row as Row & { [K in keyof S]: FieldTypes[S[K]] };
}

const PAGE = 100;

/** The answers of a listing in page order, at most `max`; the reader stops at the page that completes it. */
export async function* pagesOf(api: Api, base: string, max: number): AsyncGenerator<unknown> {
	for (let page = 1; page <= max; page++) {
		yield await api(`${base}${base.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`);
	}
}

/** More rows than the page limit allows: the snapshot would be partial, so the pass reports nothing. */
export class PartialRead extends Error {}

const asList = (body: unknown): unknown[] => {
	if (!Array.isArray(body)) throw new Error("incomplete page");
	return body;
};

/**
 * The rows of a listing (`take` gets them out of one answer), read until a page is not full. Rows past page `max` make
 * the read a `PartialRead` when it must be `whole`; else they are left out.
 */
export async function readRows(
	api: Api,
	base: string,
	{ max, whole }: { max: number; whole: boolean },
	take: (body: unknown) => unknown[] = asList,
): Promise<unknown[]> {
	const rows: unknown[] = [];
	let left = max;
	for await (const body of pagesOf(api, base, whole ? max + 1 : max)) {
		const got = take(body);
		if (left-- === 0 && got.length > 0) throw new PartialRead(`more than ${max * PAGE} rows at ${base}`);
		rows.push(...got);
		if (got.length < PAGE) break;
	}
	return rows;
}

const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** One line without control, format or line-separator characters, at most `limit` characters. */
export function safeText(value: string, limit = 4096): string {
	const text = value.replace(UNSAFE_CHARS, " ").replace(/\s+/g, " ").trim();
	const chars = [...text];
	return chars.length > limit ? chars.slice(0, limit).join("") : text;
}

/** The URL when it is an https link without whitespace; otherwise an empty string. */
export const safeUrl = (value: unknown): string =>
	typeof value === "string" && !/[\s\p{Cc}]/u.test(value) && URL.parse(value)?.protocol === "https:" ? value : "";
