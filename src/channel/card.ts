/** Platform-neutral ` ```card ` spec parser/validator and ASCII table/chart helpers (Discord embeds live in `src/discord/card.ts`). */
import type { CardChild, CardElement } from "chat";
import { isRecord } from "../omp/type-guards";
import { graphIssues, holdTableHeaders, loadJsonRender, repeatIssues, reservedIds } from "./card-graph";
import { type FenceMark, fenceCloses, fenceOpen, fenceScanner } from "./fence";
import { type ColumnAlign, displayWidth } from "./text";

export type { CardElement } from "chat";

type ChartChild = Extract<CardChild, { type: "chart" }>;

/** Per-card limits the spec is validated against (kept for every platform: 1 table, 2 charts). */
export const CARD_LIMITS = {
	tables: 1,
	charts: 2,
	tableRows: 100,
	tableColumns: 50,
	chartLabel: 20,
	chartTitle: 50,
	chartPoints: 200,
} as const;

/** The longest image URL an embed takes (UTF-16 units). */
const IMAGE_URL_LIMIT = 2048;

/** Card fences one answer turns into card parts at most; later ones stay text. */
export const MAX_CARDS = 3;

export type CardSegment =
	| { kind: "text"; text: string }
	| { kind: "card"; json: string; raw: string }
	| { kind: "copy"; text: string; raw: string };

const BLOCK_OPENER = /^```(card|copy)\s*$/;
const BLOCK_FENCE: FenceMark = { char: "`", len: 3 };

/**
 * For every card/copy opener line, its closing line (absent when it never closes) and the next opener line, in one
 * pass. An opener inside an open copy block is content and takes the next closing line for itself, so the copy block only
 * closes when a closing line is left over. Another fence opening after such a nested block means the outer never closed;
 * so do bare fence lines that pair up among themselves (a plain code block), and an opener inside a card block, whose
 * JSON has no such line. A bare fence right under the nested block's own closing line always closes the outer.
 */
function blockEnds(
	lines: readonly string[],
	unpaired: (i: number) => boolean,
): { closes: Map<number, number>; nextOpener: Array<number | undefined> } {
	const closes = new Map<number, number>();
	const nextOpener = new Array<number | undefined>(lines.length);
	const open: Array<{ line: number; card: boolean; nested: boolean }> = [];
	let previous: number | undefined;
	let lastClose = -2;
	/** From each line on, the bare fence lines before the next line that opens a block of its own (info string, list mark or text). */
	const bareLeft: number[] = [];
	for (let i = lines.length - 1, left = 0; i >= 0; i--) {
		const line = lines[i] ?? "";
		if (fenceCloses(line, BLOCK_FENCE)) left += 1;
		else if (fenceOpen(line) !== undefined || unpaired(i)) left = 0;
		bareLeft[i] = left;
	}
	for (const [i, line] of lines.entries()) {
		if (BLOCK_OPENER.test(line)) {
			if (open.at(-1)?.card) open.pop();
			const outer = open.at(-1);
			if (outer !== undefined) outer.nested = true;
			open.push({ line: i, card: line.startsWith("```card"), nested: false });
			if (previous !== undefined) nextOpener[previous] = i;
			previous = i;
		} else if (fenceCloses(line, BLOCK_FENCE)) {
			// More closing lines than open blocks, by an odd number: the last two are a block of their own.
			const spare = (bareLeft[i] ?? 0) - open.length;
			if (open.at(-1)?.nested && lastClose !== i - 1 && spare > 0 && spare % 2 === 1) open.shift();
			lastClose = i;
			const top = open.pop();
			if (top !== undefined) closes.set(top.line, i);
		} else if (open.at(-1)?.nested && fenceOpen(line) !== undefined) {
			open.length = 0;
		}
	}
	return { closes, nextOpener };
}

/** Cuts `body` at ` ```card ` and ` ```copy ` fences (joining segments with "\n" preserves `body` byte for byte). */
export function splitCards(body: string): CardSegment[] {
	const { lines, blockAt, unpaired } = fenceScanner(body);
	const segments: CardSegment[] = [];
	let text: string[] = [];
	let cards = 0;
	const { closes, nextOpener } = blockEnds(lines, unpaired);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const opens = BLOCK_OPENER.exec(line)?.[1];
		if (opens !== undefined && (opens === "copy" || cards < MAX_CARDS)) {
			const close = closes.get(i);
			if (close !== undefined) {
				if (text.length > 0) segments.push({ kind: "text", text: text.join("\n") });
				text = [];
				const inner = lines.slice(i + 1, close).join("\n");
				const raw = lines.slice(i, close + 1).join("\n");
				if (opens === "card") {
					segments.push({ kind: "card", json: inner, raw });
					cards += 1;
				} else {
					segments.push({ kind: "copy", text: inner, raw });
				}
				i = close;
				continue;
			}
			// This fence never closed: its lines stay text and scanning restarts at the next card/copy opener.
			const next = nextOpener[i];
			if (next !== undefined) {
				text.push(...lines.slice(i, next));
				i = next - 1;
				continue;
			}
		}
		const last = blockAt(i)?.lastLine ?? i;
		text.push(...lines.slice(i, last + 1));
		i = last;
	}
	if (text.length > 0) segments.push({ kind: "text", text: text.join("\n") });
	return segments;
}

export type CardRun<T> =
	| { kind: "text"; text: string }
	| { kind: "copy"; text: string }
	| ({ kind: "card"; raw: string } & T);

/** `body` as text runs and validated cards (`issues` collects `card <n>: <issue>` for refused cards; blank/long `copy` stays text). */
export function cardRuns<T extends object>(
	body: string,
	issues: string[],
	accept: (json: string, first: boolean) => T | readonly string[],
	copyLimit: number,
): CardRun<T>[] {
	const runs: CardRun<T>[] = [];
	let text: string[] = [];
	let n = 0;
	const flush = (): void => {
		const joined = text
			.join("\n")
			.replace(/^(?:[ \t]*\n)+/, "")
			.trimEnd();
		if (joined.trim() !== "") runs.push({ kind: "text", text: joined });
		text = [];
	};
	for (const segment of splitCards(body)) {
		if (segment.kind === "text") {
			text.push(segment.text);
			continue;
		}
		if (segment.kind === "copy") {
			const copy = segment.text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
			if (copy.trim() === "" || copy.length > copyLimit) {
				text.push(segment.raw);
				continue;
			}
			flush();
			runs.push({ kind: "copy", text: copy });
			continue;
		}
		n += 1;
		const card = accept(segment.json, runs.length === 0 && text.join("\n").trim() === "");
		if (Array.isArray(card)) {
			for (const issue of card.slice(0, 50)) issues.push(`card ${n}: ${issue}`);
			text.push(segment.raw);
			continue;
		}
		flush();
		runs.push({ kind: "card", raw: segment.raw, ...(card as T) });
	}
	flush();
	return runs;
}

/** A card's risk colour (root Card prop `tone`): Discord draws it as the embed's colour. */
export type CardTone = "ok" | "warn" | "danger" | "info";

/** The tone palette (hex); Discord takes the same value as an integer (`toneColorInt`). */
export const CARD_TONE_COLORS: Readonly<Record<CardTone, string>> = {
	ok: "#2EB67D",
	warn: "#ECB22E",
	danger: "#E01E5A",
	info: "#36C5F0",
};

/** A tone's colour as the integer a Discord embed's `color` takes. */
export const toneColorInt = (tone: CardTone): number => Number.parseInt(CARD_TONE_COLORS[tone].slice(1), 16);

export type ValidatedCard = { ok: true; card: CardElement; tone?: CardTone } | { ok: false; issues: string[] };

/**
 * The root Card's `tone` prop, taken out of the spec before `toCard` (whose `buildCard` copies only title, subtitle
 * and imageUrl). A value outside the palette is dropped without an issue: the card goes out without a colour.
 */
function takeTone(spec: Record<string, unknown>): CardTone | undefined {
	const elements = spec.elements;
	if (!isRecord(elements) || typeof spec.root !== "string" || !Object.hasOwn(elements, spec.root)) return undefined;
	const root = elements[spec.root];
	if (!isRecord(root) || !isRecord(root.props) || !Object.hasOwn(root.props, "tone")) return undefined;
	const tone = root.props.tone;
	delete root.props.tone;
	return typeof tone === "string" && Object.hasOwn(CARD_TONE_COLORS, tone) ? (tone as CardTone) : undefined;
}

/**
 * Light repair before validation: an element without `children` gets `[]`, without `props` `{}`; a spec without
 * `root` whose elements hold exactly one `Card` gets that key as root; a null `visible` or `repeat` counts as absent.
 * Nothing else is touched.
 */
function repairSpec(spec: Record<string, unknown>): void {
	const elements = spec.elements;
	if (!isRecord(elements)) return;
	for (const element of Object.values(elements)) {
		if (!isRecord(element)) continue;
		element.children ??= [];
		element.props ??= {};
		if (element.visible === null) delete element.visible;
		if (element.repeat === null) delete element.repeat;
	}
	if (spec.root === undefined) {
		const cards = Object.entries(elements).filter(([, element]) => isRecord(element) && element.type === "Card");
		if (cards.length === 1) spec.root = cards[0]?.[0];
	}
}

/**
 * The first top-level JSON object of `json` when only stray closing brackets follow it (a model that wrote one `}`
 * too many); undefined otherwise. Brackets inside strings are skipped.
 */
function withoutStrayClosers(json: string): string | undefined {
	const start = json.indexOf("{");
	if (start < 0) return undefined;
	let depth = 0;
	let inString = false;
	for (let i = start; i < json.length; i++) {
		const ch = json[i];
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === '"') inString = false;
		} else if (ch === '"') inString = true;
		else if (ch === "{" || ch === "[") depth++;
		else if (ch === "}" || ch === "]") {
			depth--;
			if (depth === 0) {
				const rest = json.slice(i + 1);
				return /^[\s}\]]+$/.test(rest) ? json.slice(0, i + 1) : undefined;
			}
		}
	}
	return undefined;
}

const SIMPLE_ESCAPES = '"\\/bfnrt';

/**
 * `json` with every non-standard string escape (`\.`) turned into a literal backslash plus that character; valid
 * escapes and everything outside strings are copied as is. Undefined for a `\` at the end of input or a `\u` not
 * followed by four hex digits.
 */
function fixStringEscapes(json: string): string | undefined {
	let out = "";
	let inString = false;
	for (let i = 0; i < json.length; ) {
		const ch = json[i] as string;
		if (!inString) {
			if (ch === '"') inString = true;
			out += ch;
			i++;
		} else if (ch === '"') {
			inString = false;
			out += ch;
			i++;
		} else if (ch === "\\") {
			const next = json[i + 1];
			if (next === undefined) return undefined;
			if (SIMPLE_ESCAPES.includes(next)) {
				out += ch + next;
				i += 2;
			} else if (next === "u") {
				const hex = json.slice(i + 2, i + 6);
				if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
				out += json.slice(i, i + 6);
				i += 6;
			} else {
				out += `\\\\${next}`;
				i += 2;
			}
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/**
 * `json` plus one closing `}` when exactly the top-level root object is left open at the end; undefined for a
 * mismatched or reopened bracket, an unterminated string, or more than one open bracket. Expects valid escapes.
 */
function closeUnclosed(json: string): string | undefined {
	const stack: string[] = [];
	let inString = false;
	let rootClosed = false;
	for (let i = 0; i < json.length; i++) {
		const ch = json[i] as string;
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === '"') inString = false;
			continue;
		}
		if (rootClosed && !/\s/.test(ch)) return undefined;
		if (ch === '"') inString = true;
		else if (ch === "{" || ch === "[") stack.push(ch);
		else if (ch === "}" || ch === "]") {
			if (stack.pop() !== (ch === "}" ? "{" : "[")) return undefined;
			if (stack.length === 0) rootClosed = true;
		}
	}
	if (inString || stack.length !== 1 || stack[0] !== "{") return undefined;
	const closed = `${json}}`;
	try {
		JSON.parse(closed);
	} catch {
		return undefined;
	}
	return closed;
}

/** The parsed value of the first of `candidates` that is valid JSON; undefined for none. */
function parseFirst(candidates: Iterable<string | undefined>): { value: unknown } | undefined {
	for (const candidate of candidates) {
		if (candidate === undefined) continue;
		let value: unknown;
		try {
			value = JSON.parse(candidate);
		} catch {
			continue;
		}
		return { value };
	}
	return undefined;
}

/**
 * One issue per URL (the card's own image, every Image and every Link, sections searched too) that is not an
 * `http(s)` URL, which no platform may be handed, plus one when the image the card shows (its own, else the first Image)
 * has a longer URL than an embed takes. Later images are plain links and have no such limit.
 */
export function cardUrlIssues(card: CardElement): string[] {
	const issues: string[] = [];
	let shown = false;
	const check = (k: "image" | "link", u: string): void => {
		if (!/^https?:\/\/[^\s\p{Cc}]*$/iu.test(u)) issues.push(`${k} url "${u.slice(0, 60)}" must be an http(s) URL`);
		else if (k === "image" && !shown && u.length > IMAGE_URL_LIMIT)
			issues.push(`image url is ${u.length} UTF-16 units (limit ${IMAGE_URL_LIMIT})`);
		if (k === "image") shown = true;
	};
	const walk = (children: readonly CardChild[]): void => {
		for (const child of children) {
			if (child.type === "image" || child.type === "link") check(child.type, child.url);
			else if (child.type === "section") walk(child.children);
		}
	};
	if (card.imageUrl) check("image", card.imageUrl);
	walk(card.children);
	return issues;
}

/**
 * One issue per chart category given twice (sections searched too): every platform draws a chart's values by
 * category, so a repeated one would show the first value twice.
 */
function repeatedCategories(children: readonly CardChild[]): string[] {
	const issues: string[] = [];
	for (const child of children) {
		if (child.type === "section") issues.push(...repeatedCategories(child.children));
		if (child.type !== "chart" || child.chart.type === "pie") continue;
		const seen = new Set<string>();
		for (const category of child.chart.categories) {
			if (seen.has(category)) issues.push(`chart "${child.title}": category "${category}" is repeated`);
			seen.add(category);
		}
	}
	return issues;
}

/** One issue per non-pie chart axis label (xLabel/yLabel, sections searched too) over `CARD_LIMITS.chartLabel` UTF-16 units. */
function overlongChartLabels(children: readonly CardChild[]): string[] {
	const issues: string[] = [];
	for (const child of children) {
		if (child.type === "section") issues.push(...overlongChartLabels(child.children));
		if (child.type !== "chart" || child.chart.type === "pie") continue;
		for (const field of ["xLabel", "yLabel"] as const) {
			const label: unknown = child.chart[field];
			if (typeof label === "string" && label.length > CARD_LIMITS.chartLabel)
				issues.push(
					`chart "${child.title}": ${field} is ${label.length} UTF-16 units (limit ${CARD_LIMITS.chartLabel})`,
				);
		}
	}
	return issues;
}

/** One issue per nested `Card` with an `imageUrl`: `toCard` keeps only the root's, so it would vanish unchecked. */
function nestedCardImageIssues(spec: Record<string, unknown>): string[] {
	if (!isRecord(spec.elements)) return [];
	return Object.entries(spec.elements)
		.filter(
			([id, el]) =>
				id !== spec.root && isRecord(el) && el.type === "Card" && isRecord(el.props) && el.props.imageUrl != null,
		)
		.map(([id]) => `element "${id}": imageUrl is only supported on the root Card`);
}

/** A card fence's JSON as a validated card; never throws. Bad JSON and a `CardSpecError` come back as `issues`. */
export function validateCard(json: string): ValidatedCard {
	let spec: unknown;
	try {
		spec = JSON.parse(json);
	} catch (err) {
		const escaped = fixStringEscapes(json);
		const repaired =
			escaped === undefined
				? undefined
				: parseFirst(
						(function* () {
							yield escaped;
							yield withoutStrayClosers(escaped);
							yield closeUnclosed(escaped);
						})(),
					);
		if (!repaired) return { ok: false, issues: [`JSON: ${err instanceof Error ? err.message : String(err)}`] };
		spec = repaired.value;
	}
	if (!isRecord(spec) || Array.isArray(spec))
		return { ok: false, issues: ["spec must be a JSON object with root and elements"] };
	repairSpec(spec);
	const reserved = reservedIds(spec);
	if (reserved.length > 0) return { ok: false, issues: reserved.map((id) => `element id "${id}" is reserved`) };
	const graph = [...graphIssues(spec), ...repeatIssues(spec), ...nestedCardImageIssues(spec)];
	if (graph.length > 0) return { ok: false, issues: graph };
	const tone = takeTone(spec);
	holdTableHeaders(spec);
	const { mod, components } = loadJsonRender(CARD_LIMITS);
	try {
		// The spec's shape is checked by toCard itself (zod catalog and structure validation).
		const card = mod.toCard(spec as unknown as Parameters<typeof mod.toCard>[0], {
			components,
			limits: CARD_LIMITS,
		});
		const badUrls = cardUrlIssues(card);
		if (badUrls.length > 0) return { ok: false, issues: badUrls };
		const repeated = repeatedCategories(card.children);
		if (repeated.length > 0) return { ok: false, issues: repeated };
		const longLabels = overlongChartLabels(card.children);
		if (longLabels.length > 0) return { ok: false, issues: longLabels };
		return tone === undefined ? { ok: true, card } : { ok: true, card, tone };
	} catch (err) {
		// json-render measures titles and labels in UTF-16 units (an emoji counts 2) but calls them characters.
		// A table refused for its size is reported against the whole props: named like json-render's own limit issues.
		if (err instanceof mod.CardSpecError)
			return {
				ok: false,
				issues: err.issues.map((issue) =>
					issue.replace(/ characters$/, " UTF-16 units").replace(/\.props\.(?=: at most \d+ )/, ""),
				),
			};
		return { ok: false, issues: [err instanceof Error ? err.message : String(err)] };
	}
}

/** A cell on one line with no column separator of its own: either would shift the rest of the table. */
const tableCell = (cell: string): string => cell.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replaceAll("|", "\\|");

/** Padding/rule width cap: one huge cell must not pad every other row of its column to that width. */
const MAX_TABLE_COLUMN_WIDTH = 120;

/**
 * A fixed-width table: columns padded to their widest cell by display width (Hangul = 2), ` | ` between them.
 * With `rule: true`, inserts a `---+---` rule row directly under the header row. `align` pads a column on the left
 * (right), both sides (center) or the right (left, the default); the alignment markers themselves are never printed.
 */
export function tableToAscii(
	table: { headers: readonly string[]; rows: ReadonlyArray<readonly string[]> },
	options?: { rule?: boolean; align?: readonly ColumnAlign[] | undefined },
): string {
	const rows = [table.headers, ...table.rows].map((row) => row.map(tableCell));
	// A loop, not `Math.max(...)`: a spread of a huge table's rows overflows the argument stack.
	const widths = table.headers.map((_, column) => {
		let widest = 0;
		for (const row of rows) {
			widest = Math.max(widest, Math.min(displayWidth(row[column] ?? ""), MAX_TABLE_COLUMN_WIDTH));
		}
		return widest;
	});
	const lines = rows.map((row) =>
		row
			.map((text, column) => {
				const missing = Math.max(0, (widths[column] ?? 0) - displayWidth(text));
				const align = options?.align?.[column] ?? "left";
				// from dbc-hbin/omp-superagent (MIT): `pad` in src/discord-markdown.ts (center splits the gap, left half down)
				if (align === "right") return `${" ".repeat(missing)}${text}`;
				if (align === "center") {
					const left = Math.floor(missing / 2);
					return `${" ".repeat(left)}${text}${" ".repeat(missing - left)}`;
				}
				return `${text}${" ".repeat(missing)}`;
			})
			.join(" | ")
			.trimEnd(),
	);
	if (options?.rule) lines.splice(1, 0, widths.map((width) => "-".repeat(width)).join("-+-"));
	return lines.join("\n");
}

/** A chart as its title over an ASCII table of its values (pie: label/value; others: one column per series). */
export function chartToAscii(element: ChartChild): string {
	const { chart, title } = element;
	if (chart.type === "pie") {
		const table = tableToAscii({
			headers: ["Label", "Value"],
			rows: chart.segments.map((segment) => [segment.label, String(segment.value)]),
		});
		return `${title}\n${table}`;
	}
	const values = chart.series.map((s) => new Map(s.data.map((p) => [p.label, p.value] as const).reverse()));
	const table = tableToAscii({
		headers: [chart.xLabel ?? "", ...chart.series.map((s) => s.name)],
		rows: chart.categories.map((category) => [
			category,
			...values.map((byLabel) => {
				const value = byLabel.get(category);
				return value === undefined ? "" : String(value);
			}),
		]),
	});
	return `${title}\n${table}`;
}
