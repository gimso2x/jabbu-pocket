// The rules a card spec needs so json-render draws it without losing content: reserved ids, the reference graph, and which
// column each cell of a keyed table row belongs to.
import type * as JsonRenderChat from "@json-render/chat";
import { getByPath, type RepeatStatePath, resolveRepeatItemStatePath, resolveRepeatStatePath } from "@json-render/core";
import type * as Zod from "zod";
import { isRecord } from "../omp/type-guards";

/** Ids json-render would store with `out[id] = …`, where they hit the prototype instead of an own key. */
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);

/** The most element visits `repeatIssues` allows; a longer children array is rejected without being scanned. */
const MAX_REPEAT_VISITS = 4000;

/** The reserved ids the spec uses as its root, an element key or a child reference, each once in order. */
export function reservedIds(spec: Record<string, unknown>): string[] {
	const elements = isRecord(spec.elements) ? spec.elements : {};
	const ids = [spec.root, ...Object.keys(elements)];
	for (const element of Object.values(elements))
		if (isRecord(element) && Array.isArray(element.children) && element.children.length <= MAX_REPEAT_VISITS)
			for (const child of element.children) ids.push(child);
	return [...new Set(ids.filter((id): id is string => typeof id === "string" && RESERVED_IDS.has(id)))];
}

/** Props that only style an element: alone they are nothing a reader would miss. */
const STYLE_PROPS = new Set(["style", "tone", "align"]);

/** Whether an element's props hold any text or number. A stack, not recursion: props may be nested arbitrarily deep. */
function holdsContent(props: unknown): boolean {
	if (!isRecord(props)) return false;
	const pending = Object.entries(props).flatMap(([key, value]) => (STYLE_PROPS.has(key) ? [] : [value]));
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) return true;
		if (typeof value === "object" && value !== null) for (const inner of Object.values(value)) pending.push(inner);
	}
	return false;
}

/**
 * One issue per element id the spec cannot express without losing content. json-render keeps each output key once and
 * drops a revisit silently, so a reference to an element already reached (a cycle, a self reference, a second parent)
 * and an id with `#` (the key `repeat` gives its n-th copy, `id#n`) would make part of the card vanish. So would an
 * element with text or values that no `children` list leads to; an empty one (a Divider, a bare Section) is let go.
 */
export function graphIssues(spec: Record<string, unknown>): string[] {
	const elements = isRecord(spec.elements) ? spec.elements : {};
	const issues = Object.keys(elements)
		.filter((id) => id.includes("#"))
		.map((id) => `element id "${id}" must not contain "#"`);
	// `children` is a list of element ids; a string would be read as one reference per character. An over-limit
	// array is rejected by `repeatIssues`, so it is not scanned here.
	for (const [id, element] of Object.entries(elements)) {
		if (!isRecord(element)) continue;
		const children = element.children;
		if (
			!(
				Array.isArray(children) &&
				(children.length > MAX_REPEAT_VISITS || children.every((c) => typeof c === "string"))
			)
		)
			issues.push(`element "${id}": children must be an array of element ids`);
	}
	// A `repeat` parent draws its child once per item under `id#n` keys, so that child may also have one plain parent;
	// two plain parents, or two `repeat` ones (their `id#n` keys collide), would drop content. `reached`: id → via repeat.
	const reached = new Map<string, { plain: boolean; repeat: boolean }>();
	// Walked with a stack, not recursion: a card nested tens of thousands deep must not overflow the call stack.
	const pending: Array<[id: unknown, viaRepeat: boolean]> = [[spec.root, false]];
	while (pending.length > 0) {
		const [id, viaRepeat] = pending.pop() ?? [];
		if (typeof id !== "string") continue;
		const seen = reached.get(id) ?? { plain: false, repeat: false };
		if (viaRepeat ? seen.repeat : seen.plain) {
			issues.push(`element "${id}" is referenced more than once (cycle or shared child)`);
			continue;
		}
		if (viaRepeat) seen.repeat = true;
		else seen.plain = true;
		reached.set(id, seen);
		const element = elements[id];
		if (!isRecord(element) || !Array.isArray(element.children) || element.children.length > MAX_REPEAT_VISITS) continue;
		const childViaRepeat = viaRepeat || isRecord(element.repeat);
		for (let i = element.children.length - 1; i >= 0; i--) pending.push([element.children[i], childViaRepeat]);
	}
	// Only when every children list was followed: a missing root, a bad list or an over-limit one has an issue of its own.
	const followed = Object.values(elements).every(
		(element) => !isRecord(element) || !Array.isArray(element.children) || element.children.length <= MAX_REPEAT_VISITS,
	);
	if (issues.length === 0 && followed && typeof spec.root === "string" && isRecord(elements[spec.root]))
		for (const [id, element] of Object.entries(elements))
			if (!reached.has(id) && isRecord(element) && holdsContent(element.props))
				issues.push(`element "${id}" has content but is in no children list the root leads to`);
	return [...new Set(issues)];
}

/**
 * One issue per element whose `repeat` is not an object with a `statePath` pointing at an array of the spec's state:
 * the renderer draws such an element's children once per item and drops them all otherwise. The walk mirrors the
 * renderer: from the root, a `repeat` child sees `resolveRepeatItemStatePath(path, index)` as its base path, which a
 * nested `{ $item }` statePath resolves against.
 */
export function repeatIssues(spec: Record<string, unknown>): string[] {
	if (!isRecord(spec.elements)) return [];
	const elements = spec.elements;
	const issues: string[] = [];
	for (const [id, element] of Object.entries(elements)) {
		if (!isRecord(element) || !Object.hasOwn(element, "repeat")) continue;
		if (!isRecord(element.repeat)) issues.push(`element "${id}": repeat must be an object with a statePath`);
		// json-render expands a repeat Table's rows and drops its children without a word; without repeat it refuses them.
		if (element.type === "Table" && Array.isArray(element.children) && element.children.length > 0)
			issues.push(`${id}: Table cannot have children`);
	}
	const visited = new Set<string>();
	const pending: Array<[id: unknown, base: string | undefined]> = [[spec.root, undefined]];
	let enqueued = 1;
	const overflow = (id: string) => `element "${id}": repeat expansion exceeds limit (${MAX_REPEAT_VISITS})`;
	while (pending.length > 0) {
		const [id, base] = pending.pop() ?? [];
		if (typeof id !== "string") continue;
		const key = JSON.stringify([id, base ?? null]);
		if (visited.has(key)) continue;
		visited.add(key);
		const element = elements[id];
		if (!isRecord(element)) continue;
		const children = Array.isArray(element.children) ? element.children : [];
		const { repeat } = element;
		if (!isRecord(repeat)) {
			if (children.length === 0) continue;
			if (children.length > MAX_REPEAT_VISITS - enqueued) {
				issues.push(overflow(id));
				break;
			}
			enqueued += children.length;
			for (const child of children) pending.push([child, base]);
			continue;
		}
		const { statePath } = repeat;
		const resolved =
			typeof statePath === "string" || (isRecord(statePath) && typeof statePath.$item === "string")
				? resolveRepeatStatePath(statePath as RepeatStatePath, base)
				: undefined;
		const items = resolved ? getByPath(spec.state, resolved) : undefined;
		if (!Array.isArray(items)) {
			issues.push(`element "${id}": repeat.statePath must point at an array in state`);
			continue;
		}
		if (items.length === 0) continue;
		// The renderer evaluates `visible` once per item even with no children, so a childless item costs one visit.
		const perItem = Math.max(1, children.length);
		if (items.length > Math.floor((MAX_REPEAT_VISITS - enqueued) / perItem)) {
			issues.push(overflow(id));
			break;
		}
		enqueued += items.length * perItem;
		for (let index = 0; index < items.length; index++)
			for (const child of children) pending.push([child, resolveRepeatItemStatePath(resolved as string, index)]);
	}
	return [...new Set(issues)];
}

type Standard = typeof JsonRenderChat.standardComponentDefinitions;
let jr:
	| {
			mod: typeof JsonRenderChat;
			components: Omit<Standard, "Actions" | "Button" | "Table"> & {
				Table: Omit<Standard["Table"], "props"> & { props: Zod.ZodType };
			};
	  }
	| undefined;

const normalizeKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const ID_KEYS = new Set(["id", "key", "uuid"]);
const countNames = (names: readonly string[]): Map<string, number> => {
	const counts = new Map<string, number>();
	for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
	return counts;
};

/**
 * A keyed table row as cells in header order; undefined when some column's key cannot be told. A key equal to the header
 * wins; else json-render's own rule holds (case and punctuation aside, then leftover keys in order with id-like ones last),
 * but only where that rule can tell the columns apart: it reads ASCII letters and digits alone, so every Hangul key looks
 * the same to it. One column and one key left over belong together.
 */
function rowCells(
	headers: readonly string[],
	names: readonly string[],
	columns: ReadonlyMap<string, number>,
	row: Record<string, unknown>,
): unknown[] | undefined {
	const exact = new Set(headers.filter((header) => Object.hasOwn(row, header)));
	const others = Object.keys(row).filter((key) => !exact.has(key));
	const alike = countNames(others.map(normalizeKey));
	const byName = new Map(others.map((key) => [normalizeKey(key), key]));
	const taken = new Set<string>();
	const keys = headers.map((header, i) => {
		if (exact.has(header)) return header;
		const name = names[i] ?? "";
		const key = name !== "" && columns.get(name) === 1 && alike.get(name) === 1 ? byName.get(name) : undefined;
		if (key !== undefined) taken.add(key);
		return key;
	});
	const left = others.filter((key) => !taken.has(key));
	if (keys.includes(undefined)) {
		const single = left.length === 1 && keys.indexOf(undefined) === keys.lastIndexOf(undefined);
		const told = single || (!columns.has("") && columns.size === headers.length);
		if (!told || left.some((key) => columns.has(normalizeKey(key)))) return undefined;
	}
	const isId = (key: string): boolean => ID_KEYS.has(normalizeKey(key));
	const rest = [...left.filter((key) => !isId(key)), ...left.filter(isId)].values();
	return keys.map((key) => {
		const from = key ?? rest.next().value;
		return from === undefined ? undefined : row[from];
	});
}

/**
 * Wraps every Table's headers so json-render leaves its keyed rows alone (it only rewrites them next to a headers array).
 * The Table definition of `loadJsonRender` unwraps them after `$state`/`$item` are resolved and lines the rows up itself.
 */
export function holdTableHeaders(spec: Record<string, unknown>): void {
	if (!isRecord(spec.elements)) return;
	for (const element of Object.values(spec.elements))
		if (
			isRecord(element) &&
			element.type === "Table" &&
			isRecord(element.props) &&
			Object.hasOwn(element.props, "headers")
		)
			element.props.headers = { held: element.props.headers };
}

type TableLimits = { tableRows: number; tableColumns: number };

/** Why a table is too large to build, told from its counts alone, worded as json-render words its own limits. */
function sizeIssues(headers: unknown, rows: unknown, limits: TableLimits): string[] {
	const issues: string[] = [];
	const body: unknown[] = Array.isArray(rows) ? rows : [];
	if (body.length + 1 > limits.tableRows) issues.push(`at most ${limits.tableRows} rows including the header`);
	const tooWide = (cells: unknown): boolean => Array.isArray(cells) && cells.length > limits.tableColumns;
	if (tooWide(headers) || body.some(tooWide)) issues.push(`at most ${limits.tableColumns} columns`);
	return issues;
}

/**
 * A Table's resolved props with the headers unwrapped and keyed rows as cell arrays; one issue per row without a clear
 * order. An oversized table is refused first: keyed rows grow to one cell per header each.
 */
function tableProps(props: unknown, ctx: Zod.RefinementCtx, limits: TableLimits): unknown {
	if (!isRecord(props)) return props;
	const headers = isRecord(props.headers) ? props.headers.held : props.headers;
	const oversize = sizeIssues(headers, props.rows, limits);
	if (oversize.length > 0) {
		for (const message of oversize) ctx.addIssue({ code: "custom", message });
		return props;
	}
	if (!isRecord(props.headers)) return props;
	if (!Array.isArray(headers) || !headers.every((h) => typeof h === "string") || !Array.isArray(props.rows))
		return { ...props, headers };
	const names = headers.map(normalizeKey);
	const columns = countNames(names);
	const repeated = new Set(headers).size !== headers.length;
	const rows = props.rows.map((row, i) => {
		if (!isRecord(row) || Array.isArray(row)) return row;
		const cells = repeated ? undefined : rowCells(headers, names, columns, row);
		if (cells === undefined)
			ctx.addIssue({
				code: "custom",
				path: ["rows", i],
				message: "keys do not match the headers; use each header's exact text as the key, or give the row as an array",
			});
		return cells ?? headers.map(() => "");
	});
	return { ...props, headers, rows };
}

export function loadJsonRender(limits: TableLimits) {
	if (jr) return jr;
	const mod = require("@json-render/chat") as typeof JsonRenderChat;
	const { z } = require("zod") as typeof Zod;
	const { Actions: _a, Button: _b, Table, ...rest } = mod.standardComponentDefinitions;
	const table = { ...Table, props: z.preprocess((props, ctx) => tableProps(props, ctx, limits), Table.props) };
	const components = { ...rest, Table: table };
	jr = { mod, components };
	return jr;
}
