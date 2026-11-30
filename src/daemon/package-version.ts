import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The package.json version of this checkout, read once; `unknown` when the file is unreadable. */
let cachedPackageVersion: string | undefined;
export function packageVersion(): string {
	if (cachedPackageVersion === undefined) {
		try {
			const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8")) as {
				version?: unknown;
			};
			cachedPackageVersion = typeof pkg.version === "string" ? pkg.version : "unknown";
		} catch {
			cachedPackageVersion = "unknown";
		}
	}
	return cachedPackageVersion;
}
