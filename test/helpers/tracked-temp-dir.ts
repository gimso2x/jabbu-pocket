import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Makes a directory under the OS temp dir and pushes it onto `dirs`, so the test's cleanup can remove it. */
export function trackedTempDir(dirs: string[], prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
