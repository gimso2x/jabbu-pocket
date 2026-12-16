// Splitting one GFM table row into cells (shared by the table helpers in text.ts and the Discord table renderer).

/** Splits one GFM table row into trimmed cells; `\|` is a literal pipe, and a pipe inside a backtick span or a Slack token (`<scheme:…>`, `<@U…>`, `<#C…>`) stays cell content. */
export function splitRowCells(line: string): string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
	// An unclosed backtick run opens no span (GFM: the pipe still separates): split the row plainly.
	return scanRowCells(trimmed, true) ?? scanRowCells(trimmed, false) ?? [];
}

/** Cells of a row with pipes outside backtick runs splitting it; undefined when a run is still open at the end. */
// from dbc-hbin/omp-superagent (MIT): the backtick-run tracking of `splitRow` in src/discord-markdown.ts
function scanRowCells(trimmed: string, ticks: boolean): string[] | undefined {
	const cells: string[] = [];
	let cell = "";
	let tick = 0;
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === "\\" && trimmed[i + 1] === "|") {
			cell += "|";
			i++;
			continue;
		}
		if (tick === 0 && ch === "<") {
			// A Slack token keeps its pipe: `<scheme:…|label>` links, `<@U…|name>` users, `<#C…|name>` channels, `<!here…>`.
			const link = /^<(?:[a-z][a-z0-9+.-]*:[^<>\s|]+(?:\|[^<>]*)?|[@#!][^<>\s|]+(?:\|[^<>]*)?)>/i.exec(
				trimmed.slice(i),
			);
			if (link) {
				cell += link[0];
				i += link[0].length - 1;
				continue;
			}
		}
		if (ticks && ch === "`") {
			// GFM: a code span opens with a run of N backticks and closes with the next run of exactly N.
			let run = 1;
			while (trimmed[i + run] === "`") run++;
			tick = tick === run ? 0 : tick === 0 ? run : tick;
			cell += "`".repeat(run);
			i += run - 1;
			continue;
		}
		if (ch === "|" && tick === 0) {
			cells.push(cell.trim());
			cell = "";
			continue;
		}
		cell += ch;
	}
	if (tick !== 0) return undefined;
	cells.push(cell.trim());
	return cells;
}
