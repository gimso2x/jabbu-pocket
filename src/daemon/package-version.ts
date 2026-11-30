import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The HEAD commit of this checkout; `unknown` when git cannot say (not a repo, no git, wedged git). */
export function checkoutHead(): string {
	try {
		const proc = Bun.spawnSync(["git", "-C", join(import.meta.dir, "..", ".."), "rev-parse", "HEAD"], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
		});
		const head = proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
		return /^[0-9a-f]{40}$/.test(head) ? head : "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * What `status` warns about a daemon older than this checkout: the HEAD when both sides know it (the version only
 * changes on releases, so it stays silent for months between them), else the version when that differs, else nothing.
 */
export function staleDaemonDetail(head: string | undefined, version: string | undefined): string | undefined {
	const checkout = head === undefined || head === "unknown" ? undefined : checkoutHead();
	if (head !== undefined && checkout !== undefined && checkout !== "unknown" && head !== checkout)
		return `head ${head.slice(0, 7)} differs from this checkout ${checkout.slice(0, 7)}`;
	const current = packageVersion();
	return version !== undefined && version !== current
		? `version ${version} differs from this checkout ${current}`
		: undefined;
}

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
