/** Validated ` ```card ` specs as Tern TSP v1 wire nodes (`sdk/typescript/src/nodes.ts`). */
import type { CardChild, CardElement } from "chat";
import { isRecord } from "../omp/type-guards";
import { byteLength } from "../redact";
import { type CardTone, cardRuns, validateCard } from "./card";

/** A Tern TSP v1 node: kind, props and children, as it goes on the wire (`NodeJson`). */
export interface TspNodeJson {
	k: string;
	p?: Record<string, unknown>;
	c?: TspNodeJson[];
}

/** A card's serialized TSP node may take at most this many UTF-8 bytes; larger cards stay text. */
export const MAX_TSP_CARD_BYTES = 16_384;

type ChartChild = Extract<CardChild, { type: "chart" }>;

/**
 * `json-render/chat` has no `Link` component, so a card's `Link` element is validated and converted as the equivalent
 * `Image` (`url`, `alt` = label); the TSP side turns both into a linked text span. Malformed JSON is left to
 * `validateCard`, which reports its repair or rejection issues.
 */
function linksAsImages(json: string): string {
	let spec: unknown;
	try {
		spec = JSON.parse(json);
	} catch {
		return json;
	}
	if (!isRecord(spec) || !isRecord(spec.elements)) return json;
	let changed = false;
	for (const element of Object.values(spec.elements)) {
		if (!isRecord(element) || element.type !== "Link" || !isRecord(element.props)) continue;
		const { label, url } = element.props;
		if (typeof label !== "string" || typeof url !== "string") continue;
		element.type = "Image";
		element.props = { url, alt: label };
		changed = true;
	}
	return changed ? JSON.stringify(spec) : json;
}

function textNode(content: string, style?: "plain" | "bold" | "muted"): TspNodeJson {
	if (style === "bold" || style === "muted")
		return { k: "text", p: { spans: [{ t: content, s: style === "bold" ? "strong" : "muted" }] } };
	return { k: "text", p: { text: content } };
}

function chartNode(child: ChartChild): TspNodeJson {
	const chart = child.chart;
	if (chart.type === "pie") {
		return {
			k: "chart",
			p: {
				kind: "donut",
				summary: child.title,
				// Tern's ChartPoint reads `value` (not `v`); `label` labels the segment.
				series: chart.segments.map((segment) => ({ value: segment.value, label: segment.label })),
			},
		};
	}
	const kind = chart.type === "bar" ? "bars" : chart.type;
	return {
		k: "chart",
		p: {
			kind,
			summary: child.title,
			labels: chart.categories,
			series: chart.series.map((series) => {
				const byCategory = new Map(series.data.map((point) => [point.label, point.value]));
				return {
					label: series.name,
					values: chart.categories.map((category) => byCategory.get(category) ?? null),
				};
			}),
		},
	};
}

function childNode(child: CardChild): TspNodeJson | undefined {
	switch (child.type) {
		case "text":
			return textNode(child.content, child.style);
		case "section": {
			const c = child.children.flatMap((nested) => {
				const node = childNode(nested);
				return node === undefined ? [] : [node];
			});
			return c.length > 0 ? { k: "section", c } : { k: "section" };
		}
		case "fields":
			return { k: "kv", p: { items: child.children.map((field) => ({ k: field.label, v: field.value })) } };
		case "table": {
			const cols = child.headers.map((head, index) => ({ id: `c${index}`, head }));
			const rows = child.rows.map((cells, rowIndex) => ({
				id: `r${rowIndex}`,
				cells: Object.fromEntries(cols.map((col, colIndex) => [col.id, cells[colIndex] ?? ""])),
			}));
			return { k: "table", p: { cols, rows } };
		}
		case "chart":
			return chartNode(child);
		case "divider":
			return { k: "rule" };
		case "link":
			return { k: "text", p: { spans: [{ t: child.label, href: child.url }] } };
		case "image":
			return { k: "text", p: { spans: [{ t: child.alt || "image", href: child.url }] } };
		case "actions":
		case "text_input":
			return undefined;
	}
}

function cardToTsp(card: CardElement, tone?: CardTone): TspNodeJson {
	const p: Record<string, unknown> = {};
	if (card.title !== undefined) p.head = card.title;
	if (card.subtitle !== undefined) p.meta = card.subtitle;
	if (tone === "ok") p.status = "done";
	else if (tone === "danger") p.status = "error";
	else if (tone === "warn") p.status = "pending";
	const c = card.children.flatMap((child) => {
		const node = childNode(child);
		return node === undefined ? [] : [node];
	});
	const node: TspNodeJson = { k: "card" };
	if (Object.keys(p).length > 0) node.p = p;
	if (c.length > 0) node.c = c;
	return node;
}

/**
 * `body`'s card fences (`MAX_CARDS` at most) as valid Tern TSP v1 nodes. Refused cards and cards whose serialized
 * UTF-8 JSON exceeds {@link MAX_TSP_CARD_BYTES} are left out and reported in `issues` as `card <n>: <issue>`.
 */
export function extractTspCards(body: string): { cards: TspNodeJson[]; issues: string[] } {
	const issues: string[] = [];
	const runs = cardRuns<{ node: TspNodeJson }>(
		body,
		issues,
		(json) => {
			const validated = validateCard(linksAsImages(json));
			if (!validated.ok) return validated.issues;
			const node = cardToTsp(validated.card, validated.tone);
			const bytes = byteLength(JSON.stringify(node));
			if (bytes > MAX_TSP_CARD_BYTES) return [`TSP card is ${bytes} UTF-8 bytes (limit ${MAX_TSP_CARD_BYTES})`];
			return { node };
		},
		0,
	);
	const cards = runs.flatMap((run) => (run.kind === "card" ? [run.node] : []));
	return { cards, issues };
}
