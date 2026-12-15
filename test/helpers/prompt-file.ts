import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { SYSTEM_PROMPT_FILE } from "../../src/omp/system-prompt-file";

/**
 * A fake runner's view of an `omp -p` argv with the `--append-system-prompt` file's text in its path's place. Call it
 * inside the run: the temp file is removed once the run settles (`withSystemPromptFile`). An argv without the flag,
 * or whose value is not such a file, comes back as it is.
 */
export function inlinePromptFile(cmd: readonly string[]): string[] {
	const at = cmd.indexOf("--append-system-prompt");
	const path = at === -1 ? undefined : cmd[at + 1];
	if (path === undefined || !isAbsolute(path) || basename(path) !== SYSTEM_PROMPT_FILE) return [...cmd];
	const inlined = [...cmd];
	inlined[at + 1] = readFileSync(path, "utf8");
	return inlined;
}
