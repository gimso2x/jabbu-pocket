/** The `<a …>…</a>` element carrying `attr="id"` (default `data-row`); throws when no element does. */
export function anchorRow(html: string, id: string, attr = "data-row"): string {
	const start = html.indexOf(`${attr}="${id}"`);
	if (start < 0) throw new Error(`no row ${id}`);
	return html.slice(html.lastIndexOf("<a ", start), html.indexOf("</a>", start) + 4);
}

/** The visible text of `html`: every tag replaced by `gap`. */
export const textOf = (html: string, gap = ""): string => html.replace(/<[^>]*>/g, gap);
