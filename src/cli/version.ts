import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_DIR = resolve(import.meta.dir, "..", "..");

/** `jabbu-pocket --version`: the package.json version of this checkout; a damaged file names itself on stderr instead of throwing. */
export function versionCommand(pkgPath: string = join(REPO_DIR, "package.json")): number {
	try {
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
		process.stdout.write(`jabbu-pocket ${typeof pkg.version === "string" ? pkg.version : "unknown"}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`--version: cannot read ${pkgPath}: ${error}\n`);
		return 1;
	}
}
