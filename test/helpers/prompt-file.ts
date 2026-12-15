import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { SYSTEM_PROMPT_FILE } from "../../src/omp/system-prompt-file";

/**
 * A fake `omp -p` runner's view of its argv with the `--append-system-prompt` file's text in its path's place. Call it
 * inside the run: the temp file is removed once the run settles (`withSystemPromptFile`). An argv without the flag
 * comes back as it is; a flag whose value is not such a file throws, so the appendix riding argv text (even a small
 * one) fails the test that inlines it.
 */
export function inlinePromptFile(cmd: readonly string[]): string[] {
	const at = cmd.indexOf("--append-system-prompt");
	if (at === -1) return [...cmd];
	const path = cmd[at + 1];
	if (path === undefined || !isAbsolute(path) || basename(path) !== SYSTEM_PROMPT_FILE) {
		throw new Error(
			`--append-system-prompt is not a ${SYSTEM_PROMPT_FILE} path: ${JSON.stringify(path?.slice(0, 80))}`,
		);
	}
	const inlined = [...cmd];
	inlined[at + 1] = readFileSync(path, "utf8");
	return inlined;
}
