// Shared line-head code-fence detection (backtick and tilde) and linear-time markdown link scanning.

export interface FenceMark {
	char: "`" | "~";
	len: number;
}

/**
 * A link's label and URL may each run to about one chunk: the caps only keep the scan bounded, and a link that fits
 * in one part must still be a keep-whole span (the `end - start <= limit` filter in `chunkPlain` does the bounding).
 */
const LINK_LABEL_MAX = 4096;
const LINK_URL_MAX = 4096;

/**
 * Code-fence opener at a line's start (`0..3` leading spaces, `3+` backticks or tildes). Backtick fences forbid
 * backticks in the info string so inline spans like ```` ```bash cmd``` ```` do not open a block.
 */
export function fenceOpen(line: string): FenceMark | undefined {
	const match = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/.exec(line);
	if (match === null) return undefined;
	const run = match[1] as string;
	const char = run[0] as "`" | "~";
	if (char === "`" && (match[2] ?? "").includes("`")) return undefined;
	return { char, len: run.length };
}

/** Whether `line` closes `open` (same fence character, run length at least `open.len`, only spaces/CR after). */
export function fenceCloses(line: string, open: FenceMark): boolean {
	const match = /^ {0,3}(`+|~+)[ \t]*\r?$/.exec(line);
	if (match === null) return false;
	const run = match[1] as string;
	return run[0] === open.char && run.length >= open.len;
}

/**
 * Moves a cut off a code fence mark: a cut inside a line opening with ``` or ~~~ goes to that line's start, a cut
 * inside a fence-char run to the run's start, and a cut inside a language tag right after a mid-line run to that run.
 */
export function fenceSafeCut(text: string, cut: number): number {
	if (cut <= 0 || cut >= text.length) return cut;
	const lineStart = text.lastIndexOf("\n", cut - 1) + 1;
	const newline = text.indexOf("\n", lineStart);
	const lineEnd = newline === -1 ? text.length : newline;
	if (cut < lineEnd && /^[ \t]*(?:```|~~~)/.test(text.slice(lineStart, lineEnd))) return lineStart;
	const runStart = (end: number, ch: string): number => {
		let start = end;
		while (start > 0 && text[start - 1] === ch) start -= 1;
		return start;
	};
	const prev = text[cut - 1];
	if ((prev === "`" || prev === "~") && text[cut] === prev) return runStart(cut - 1, prev);
	if (/\s/.test(text[cut] ?? " ")) return cut;
	let tag = cut;
	while (tag > lineStart && !/[\s`~]/.test(text[tag - 1] ?? " ")) tag -= 1;
	const ch = text[tag - 1];
	if (ch !== "`" && ch !== "~") return cut;
	const start = runStart(tag, ch);
	return tag - start >= 3 ? start : cut;
}

/** One code block of a text: where its opening run, content and closing run are (offsets) and the lines it spans. */
export interface FenceBlock extends FenceMark {
	start: number;
	/** Just past the opening run. */
	body: number;
	/** The closing run's start and end; both the text's length when the block never closes. */
	close: number;
	end: number;
	line: number;
	lastLine: number;
	/** The fence is the first thing on its line (indentation, list and quote marks aside), not a run after other text. */
	leads: boolean;
}

/** Whether a cut at `pos` falls inside `block`: past its opening run and before its closing run is complete. */
export const inFence = (block: FenceBlock, pos: number): boolean => block.body <= pos && pos < block.close + block.len;

/** Indentation, quote marks and list markers before a line's own content. */
const CONTAINER = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*/;
/** An info string that starts with an ASCII word (`ts`, `ts:src/a.ts`); prose after a run (`` ```는 … ``) does not. */
const TAGGED = /^[A-Za-z0-9][!-_a-~]*(?:[ \t]|\r?$)/;
/** One word of any script: a block's title (`` ```예시 ``) or what follows a closing run (`` ```) ``, `` ```입니다. ``). */
const WORD = /^[^\s`]+\r?$/;
/** Nothing but an optional language tag after the run. */
const TAG_ONLY = /^[\w+.#-]*[ \t]*\r?$/;
const BARE_TICKS = /^[ \t]*`{3,}[ \t]*\r?$/;
const BARE_TILDES = /^[ \t]*(~{3,})[ \t]*\r?$/;

interface TickRun {
	at: number;
	len: number;
}

/**
 * A line's runs of 3+ backticks as code marks: `pairs` open and close on the line, `first` is the first run and `odd` the one
 * left over. Escaped backticks and runs quoted in an inline code span (`` ` ``` ` ``) are text, and so is a mark quoted
 * without spaces: its quote joins the run (`` ````card` `` is ``` between single backticks).
 */
function tickRuns(line: string): { pairs: Array<[TickRun, TickRun]>; first?: TickRun; odd?: TickRun } {
	const pairs: Array<[TickRun, TickRun]> = [];
	if (!line.includes("```")) return { pairs };
	/** The runs of each length, last one on top once reversed: a search drops the ones it has passed. */
	const byLength = new Map<number, number[]>();
	const runs = [...line.matchAll(/`+/g)].map((m, i) => {
		const raw = m[0].length;
		let slashes = 0;
		while (line[m.index - slashes - 1] === "\\") slashes++;
		const escaped = slashes % 2;
		const same = byLength.get(raw);
		if (same === undefined) byLength.set(raw, [i]);
		else same.push(i);
		return { at: m.index + escaped, len: raw - escaped };
	});
	for (const same of byLength.values()) same.reverse();
	const after = (i: number, length: number): number | undefined => {
		const same = byLength.get(length) ?? [];
		while (same.length > 0 && (same.at(-1) ?? 0) <= i) same.pop();
		return same.at(-1);
	};
	const loose: TickRun[] = [];
	let first: TickRun | undefined;
	for (let i = 0; i < runs.length; i++) {
		const run = runs[i] as (typeof runs)[number];
		if (run.len === 0) continue;
		if (run.len >= 3) first ??= run;
		// A code span closes on a run of its own length, where a backslash escapes nothing.
		const close = after(i, run.len);
		if (close !== undefined) {
			if (run.len >= 3) pairs.push([run, runs[close] as TickRun]);
			i = close;
			continue;
		}
		const quote = run.len > 3 ? after(i, run.len - 3) : undefined;
		if (quote !== undefined) i = quote;
		else if (run.len >= 3) loose.push(run);
	}
	for (let i = 0; i + 1 < loose.length; i += 2) pairs.push([loose[i] as TickRun, loose[i + 1] as TickRun]);
	pairs.sort((a, b) => a[0].at - b[0].at);
	const odd = loose.length % 2 === 1 ? loose.at(-1) : undefined;
	return { pairs, ...(first === undefined ? {} : { first }), ...(odd === undefined ? {} : { odd }) };
}

/** The fence a line opens with after its container marks, with the text after the run. */
function leadingFence(line: string): (FenceMark & { at: number; info: string; indented: boolean }) | undefined {
	const at = CONTAINER.exec(line)?.[0].length ?? 0;
	const mark = fenceOpen(line.slice(at));
	if (mark === undefined) return undefined;
	return { ...mark, at, info: line.slice(at + mark.len), indented: fenceOpen(line) === undefined };
}

/**
 * Where code blocks start and end, decided in one place for chunking, tables, cards and embeds. `blockAt(i)` is the block
 * opening on line `i` and running past it, given that none is open there; callers walk forward and continue after `lastLine`.
 * `unpaired(i)` tells whether line `i` holds a run that opens or closes something beyond the line.
 *
 * - A fence at the line's start (0–3 spaces) closes on `fenceCloses`, or at the end of a code line when another block opens
 *   before such a line comes or the bare fence lines from there on pair up; without either it runs to the end of the text.
 * - A fence indented deeper or after list/quote marks, and a ``` ``` ``` after other text, count only when a closing run follows:
 *   on a line of its own at any depth or at the end of a line. A new block's opener is not one, whether it has an info string
 *   (a word that is no language tag only when a bare fence is left to close it)
 *   or is the first of bare fence lines that pair up. A run without a partner is text.
 */
export function fenceScanner(text: string) {
	const lines = text.split("\n");
	const offsets: number[] = [];
	let offset = 0;
	for (const line of lines) {
		offsets.push(offset);
		offset += line.length + 1;
	}
	const ticks = new Map<number, ReturnType<typeof tickRuns>>();
	const ticksAt = (i: number): ReturnType<typeof tickRuns> => {
		let runs = ticks.get(i);
		if (runs === undefined) {
			runs = tickRuns(lines[i] ?? "");
			ticks.set(i, runs);
		}
		return runs;
	};
	// The next line after `from` that `hit` accepts (`lines.length` for none), remembered per question: lines are asked in order, so
	// each question reads the text once however many openers never close.
	const answers = new Map<string, { from: number; at: number }>();
	const nextLine = (question: string, from: number, hit: (line: string, i: number) => boolean): number => {
		const known = answers.get(question);
		if (known !== undefined && known.from <= from && from < known.at) return known.at;
		let at = from + 1;
		while (at < lines.length && !hit(lines[at] ?? "", at)) at++;
		answers.set(question, { from, at });
		return at;
	};
	/** Lines inside a closed `~~~` block, whose backticks are content. */
	const tildeLines = (): Set<number> => {
		const inside = new Set<number>();
		for (let i = 0; i < lines.length; i++) {
			const mark = lines[i]?.includes("~~~") ? fenceOpen(lines[i] ?? "") : undefined;
			if (mark?.char !== "~") continue;
			const close = nextLine(`tilde${mark.len}`, i, (l) => fenceCloses(l, mark));
			if (close === lines.length) continue;
			for (let j = i + 1; j < close; j++) inside.add(j);
			i = close;
		}
		return inside;
	};
	/** From each line on, how many lines with an unpaired run in a row hold nothing but the run. */
	let bareRuns: number[] | undefined;
	const bareRunAt = (i: number): number => {
		if (bareRuns === undefined) {
			bareRuns = [];
			const quoted = tildeLines();
			let run = 0;
			for (let j = lines.length - 1; j >= 0; j--) {
				if (ticksAt(j).odd !== undefined && !quoted.has(j)) run = BARE_TICKS.test(lines[j] ?? "") ? run + 1 : 0;
				bareRuns[j] = run;
			}
		}
		return bareRuns[i] ?? 0;
	};
	const opensTagged = (i: number, len: number): boolean => {
		const line = lines[i] ?? "";
		if (!line.includes("```")) return false;
		const lead = leadingFence(line);
		if (lead?.char !== "`" || lead.len < len) return false;
		return TAGGED.test(lead.info) || (WORD.test(lead.info) && bareRunAt(i + 1) % 2 === 1);
	};
	/** The line closing a run that has to have a partner; `after` is the text behind the run on its line. */
	const partner = (i: number, len: number, after: string): number | undefined => {
		const at = nextLine(`close${len}`, i, (_, j) => (ticksAt(j).odd?.len ?? 0) >= len);
		const line = lines[at];
		if (line === undefined || opensTagged(at, 3)) return undefined;
		const code = TAG_ONLY.test(after);
		// An even row of bare fences pairs up on its own, unless the first is indented like the end of a list's block.
		if (BARE_TICKS.test(line)) return bareRunAt(at) % 2 === 1 || (code && /^[ \t]/.test(line)) ? at : undefined;
		// Prose about the mark: a table cell showing it is no partner.
		return code || !/^[ \t]*\|/.test(line) ? at : undefined;
	};
	const block = (
		mark: FenceMark,
		i: number,
		open: TickRun,
		last: number,
		close: TickRun | undefined,
		leads: boolean,
	): FenceBlock => {
		const closeAt = close === undefined ? text.length : (offsets[last] ?? 0) + close.at;
		const start = (offsets[i] ?? 0) + open.at;
		return {
			char: mark.char,
			len: mark.len,
			start,
			body: start + open.len,
			close: closeAt,
			end: closeAt + (close?.len ?? 0),
			line: i,
			lastLine: last,
			leads,
		};
	};
	/** The run alone on a closing line. */
	const bareRun = (i: number): TickRun => {
		const line = lines[i] ?? "";
		const at = line.search(/[`~]/);
		return { at, len: line.trimEnd().length - at };
	};
	const blockAt = (i: number): FenceBlock | undefined => {
		const line = lines[i] ?? "";
		if (!line.includes("```") && !line.includes("~~~")) return undefined;
		const lead = leadingFence(line);
		if (lead !== undefined && !lead.indented) {
			const { char, len } = lead;
			const bare = nextLine(`bare${char}${len}`, i, (l) => fenceCloses(l, lead));
			if (char === "`") {
				const opener = nextLine(`open${len}`, i, (_, j) => opensTagged(j, len));
				if (bare === lines.length || opener < bare || bareRunAt(bare) % 2 === 0) {
					const tail = nextLine(`tail${len}`, i, (l, j) => {
						const { odd } = ticksAt(j);
						return odd !== undefined && odd.len >= len && l.trimEnd().length === odd.at + odd.len;
					});
					if (tail < Math.min(opener, bare)) return block(lead, i, lead, tail, ticksAt(tail).odd, true);
				}
			}
			if (bare < lines.length) return block(lead, i, lead, bare, bareRun(bare), true);
			if (char === "~" || TAGGED.test(lead.info) || TAG_ONLY.test(lead.info))
				return block(lead, i, lead, lines.length - 1, undefined, true);
		} else if (lead !== undefined) {
			const { char, len } = lead;
			if (char === "~") {
				if (!TAGGED.test(lead.info) && !TAG_ONLY.test(lead.info)) return undefined;
				const at = nextLine(`bare ~${len}`, i, (l) => (BARE_TILDES.exec(l)?.[1]?.length ?? 0) >= len);
				return at < lines.length ? block(lead, i, lead, at, bareRun(at), true) : undefined;
			}
			const at = partner(i, len, lead.info);
			if (at === undefined) return undefined;
			return block(lead, i, lead, at, len === 3 ? ticksAt(at).first : ticksAt(at).odd, true);
		}
		const { odd } = ticksAt(i);
		if (odd === undefined) return undefined;
		const at = partner(i, 3, line.slice(odd.at + odd.len));
		return at === undefined ? undefined : block({ char: "`", len: 3 }, i, odd, at, ticksAt(at).first, false);
	};
	/** Every block in order, the ones that open and close on one line included (`line === lastLine`). */
	const blocks = (): FenceBlock[] => {
		const found: FenceBlock[] = [];
		for (let i = 0; i < lines.length; i++) {
			const opened = blockAt(i);
			for (const [open, close] of ticksAt(i).pairs)
				if (opened === undefined || (offsets[i] ?? 0) + close.at < opened.start)
					found.push(block({ char: "`", len: 3 }, i, open, i, close, false));
			if (opened === undefined) continue;
			found.push(opened);
			i = opened.lastLine;
		}
		return found;
	};
	return { lines, blockAt, blocks, unpaired: (i: number): boolean => ticksAt(i).odd !== undefined };
}

/**
 * Scans `segment` in O(n) without backtracking for markdown links/images (`[label](url)`, `![alt](url)`), allowing
 * balanced nested brackets inside the label (`1..4096` chars) and balanced parentheses inside the URL (`0..4096` chars)
 * without newlines. Returns `[baseOffset + start, baseOffset + end)` spans.
 */
export function findLinkSpans(segment: string, baseOffset = 0): Array<readonly [number, number]> {
	const spans: Array<readonly [number, number]> = [];
	const stack: Array<{ spanStart: number; bracketStart: number; isImage: boolean }> = [];
	// Position of the first `)` at or after the last URL start; it only moves forward, so all lookups cost O(n) together.
	let nextClose = segment.indexOf(")");
	// A matched link disables earlier link openers, not image openers. Keep inactive openers for bracket pairing.
	let lastLinkStart = -1;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (ch === "\n") {
			stack.length = 0;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length && segment[i + 1] !== "\n") {
			i += 1;
			continue;
		}
		if (ch === "!" && segment[i + 1] === "[") {
			stack.push({ spanStart: i, bracketStart: i + 1, isImage: true });
			i += 1;
			continue;
		}
		if (ch === "[") {
			stack.push({ spanStart: i, bracketStart: i, isImage: false });
			continue;
		}
		if (ch !== "]") continue;
		const open = stack.pop();
		if (open === undefined || (!open.isImage && open.spanStart < lastLinkStart)) continue;
		const labelLen = i - open.bracketStart - 1;
		if (labelLen < 1 || labelLen > LINK_LABEL_MAX || segment[i + 1] !== "(") continue;
		const urlStart = i + 2;
		if (nextClose !== -1 && nextClose < urlStart) nextClose = segment.indexOf(")", urlStart);
		if (nextClose === -1 || nextClose - urlStart > LINK_URL_MAX) continue;
		let depth = 1;
		let k = urlStart;
		const maxEnd = Math.min(segment.length, urlStart + LINK_URL_MAX + 1);
		while (k < maxEnd) {
			const u = segment[k];
			if (u === "\n") break;
			if (u === "\\" && k + 1 < maxEnd && segment[k + 1] !== "\n") {
				k += 2;
				continue;
			}
			if (u === "(") depth += 1;
			else if (u === ")") {
				depth -= 1;
				if (depth === 0) break;
			}
			k += 1;
		}
		if (depth === 0 && k - urlStart <= LINK_URL_MAX) {
			spans.push([baseOffset + open.spanStart, baseOffset + k + 1]);
			if (!open.isImage) lastLinkStart = open.spanStart;
			i = k;
		}
	}
	return spans;
}
