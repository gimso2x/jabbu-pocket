import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PRIVATE_DURABLE, PRIVATE_MODE, writeFileAtomic } from "../atomic-write";

/** The flag whose value is the child's appended system prompt: its text, or a file path omp reads. */
const APPEND_SYSTEM_PROMPT_FLAG = "--append-system-prompt";

/** The file that holds a child's appended system prompt: in its session directory, or a one-shot run's temp dir. */
export const SYSTEM_PROMPT_FILE = "system-prompt.md";

/**
 * An `@` omp would read as an import: at a line start or after a space or tab, before a path-like character (omp's
 * `discovery/at-imports.ts`). A line start may carry a BOM: `Bun.file().text()` strips a leading one before omp matches.
 */
const AT_IMPORT = /(^\uFEFF?|[ \t])@(?=[./~A-Za-z0-9_-])/gm;

/**
 * The appendix as it must sit in a file so omp reads what argv text would have said: omp expands `@path` imports in a
 * system prompt it reads from a file (19.6.1, `expandAtImports`), never in argv text. A zero-width space (U+200B) goes
 * before each such `@`: the visible text is the same, and an owner doc's or role soul's `@~/notes.md` (or a secret's
 * path) is never pulled into the prompt sent to the model. It errs wide: an `@` omp would skip (inside a code fence or
 * span, after a lone `\r`) gets one too, so a code example there carries an invisible U+200B before its `@`.
 */
export function asFilePrompt(text: string): string {
	return text.replace(AT_IMPORT, "$1\u200B@");
}

/**
 * Writes the child's appended system prompt (`asFilePrompt`) to `<dir>/system-prompt.md` (0600) and returns its absolute path, the
 * value of `--append-system-prompt`. omp reads a value without a newline as a file path, so the prompt (owner docs
 * and role souls have no size cap) never rides in argv, where one argument tops out at 128 KiB (Linux `MAX_ARG_STRLEN`).
 */
export function writeSystemPromptFile(
	dir: string,
	systemPrompt: string,
	write: typeof PRIVATE_DURABLE | typeof PRIVATE_MODE = PRIVATE_DURABLE,
): string {
	const path = resolve(join(dir, SYSTEM_PROMPT_FILE));
	if (/[\r\n]/.test(path)) {
		throw new Error(`system prompt dir must not contain a newline (got ${JSON.stringify(path)})`);
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileAtomic(path, asFilePrompt(systemPrompt), write);
	return path;
}

/**
 * Runs a one-shot child (`omp -p`) whose `--append-system-prompt` text is swapped for the path of a 0600 file holding
 * it, in a fresh 0700 temp dir removed once `run` settles: omp reads the file at startup, and the run's promise
 * settles only after the child exits. Args without the flag (or with no value after it) run as they are.
 */
export async function withSystemPromptFile<T>(
	args: readonly string[],
	run: (args: string[]) => Promise<T>,
): Promise<T> {
	const at = args.indexOf(APPEND_SYSTEM_PROMPT_FLAG);
	const text = at === -1 ? undefined : args[at + 1];
	if (text === undefined) return await run([...args]);
	const dir = mkdtempSync(join(tmpdir(), "jabbu-prompt-"));
	try {
		const swapped = [...args];
		swapped[at + 1] = writeSystemPromptFile(dir, text, PRIVATE_MODE); // gone after the run: no flush to pay for
		return await run(swapped);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
