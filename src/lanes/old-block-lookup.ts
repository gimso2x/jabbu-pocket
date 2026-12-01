import { GUARD_WORD, type IntegrityInput, JS_EXT, NEGATIVE_TEST, unquoteGitPath } from "./integrity";

/** Whether line `oldLine` of `oldPath` starts inside a block comment; undefined = not known (`IntegrityInput.oldBlockAt`). */
export type OldBlockAt = NonNullable<IntegrityInput["oldBlockAt"]>;

/** Non-JavaScript files whose syntax has `//` and slash-star comments, so a scan of them is trusted. */
const C_BLOCK_EXT = /\.(?:c|h|cc|cpp|cxx|hpp|cs|java|kt|kts|scala|groovy|scss)$/i;

const supportsBlockComments = (path: string): boolean => JS_EXT.test(path) || C_BLOCK_EXT.test(path);

/**
 * For each line of `text`, whether it starts inside a slash-star comment. In a JavaScript-family file a backtick string
 * may span lines: it and the comment exclude each other (a comment opener inside a template is text, a backtick inside
 * a comment opens nothing). Quoted strings and `//` comments end with their line. `undefined` for a file type whose
 * comment syntax is not scanned here, and for text that ends inside a comment or template (the scan lost its place).
 */
export function blockStartStates(path: string, text: string): boolean[] | undefined {
	if (!supportsBlockComments(path)) return undefined;
	const js = JS_EXT.test(path);
	const states: boolean[] = [];
	let block = false;
	let template = false;
	for (const line of text.split("\n")) {
		states.push(block);
		for (let i = 0; i < line.length; i++) {
			const ch = line[i] as string;
			if (block) {
				if (ch === "*" && line[i + 1] === "/") block = false;
				if (!block) i += 1;
			} else if (template) {
				if (ch === "\\") i += 1;
				else if (ch === "`") template = false;
			} else if (ch === "/" && line[i + 1] === "/") {
				break;
			} else if (ch === "/" && line[i + 1] === "*") {
				block = true;
				i += 1;
			} else if (js && ch === "`") {
				template = true;
			} else if (ch === '"' || ch === "'") {
				let end = i + 1;
				while (end < line.length && line[end] !== ch) end += line[end] === "\\" ? 2 : 1;
				if (end < line.length) i = end;
			}
		}
	}
	return block || template ? undefined : states;
}

/**
 * Old paths worth reading: a hunk starting after line 1 that deletes a line with a guard or negative-test word, in a
 * file whose block comments are scanned. A rename names its old path; a created file has none.
 */
function candidatePaths(diff: string): string[] {
	const paths = new Set<string>();
	const lines = diff.split("\n");
	let oldPath = "";
	let inHunk = false;
	let oldStart = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		if (line.startsWith("diff ")) {
			inHunk = false;
		} else if (!inHunk && line.startsWith("--- ") && (lines[i + 1] as string | undefined)?.startsWith("+++ ")) {
			oldPath = unquoteGitPath(line.slice(4)).replace(/^[ab]\//, "");
			i += 1;
		} else if (line.startsWith("@@")) {
			inHunk = true;
			oldStart = Number(/^@@ -(\d+)/.exec(line)?.[1] ?? 0);
		} else if (inHunk && line.startsWith("-") && oldStart > 1 && oldPath !== "/dev/null") {
			if ((GUARD_WORD.test(line) || NEGATIVE_TEST.test(line)) && supportsBlockComments(oldPath)) paths.add(oldPath);
		}
	}
	return [...paths];
}

/**
 * The block-comment lookup of a diff's old side, built by the one reader of old files `readOld` (text of `oldPath` at
 * the diff's base; undefined when it cannot be read or is too large). Only the files `candidatePaths` names are read,
 * once each; undefined when none could be scanned, so the classifier keeps its line-local reading.
 */
export async function oldBlockLookup(
	diff: string,
	readOld: (oldPath: string) => Promise<string | undefined>,
): Promise<OldBlockAt | undefined> {
	const scanned = new Map<string, boolean[]>();
	for (const path of candidatePaths(diff)) {
		const text = await readOld(path);
		const states = text === undefined ? undefined : blockStartStates(path, text);
		if (states !== undefined) scanned.set(path, states);
	}
	return scanned.size === 0 ? undefined : (path, line) => scanned.get(path)?.[line - 1];
}
