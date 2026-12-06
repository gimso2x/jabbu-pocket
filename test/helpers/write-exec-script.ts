import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Writes `body` as an executable file `name` under `dir` and returns its path. */
export function writeExecScript(dir: string, name: string, body: string): string {
	const path = join(dir, name);
	writeFileSync(path, body);
	chmodSync(path, 0o755);
	return path;
}
