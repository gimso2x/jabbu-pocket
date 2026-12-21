import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readGitHeadFast } from "../turn/turn-heads";

const FULL_SHA1 = /^[0-9a-f]{40}$/;
/** Variables that point git at another repository than the checkout's own `.git`. */
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"];

/**
 * HEAD of the checkout at `root` read from its `.git` directory, where git would read the same: a loose ref or a
 * detached HEAD, the checkout and `.git` owned by the (non-root) user, as git's `safe.directory` check needs, and no
 * variable redirecting git. `undefined` (git is asked) for anything else: a `.git` file (linked worktree), a packed
 * or reftable ref, sha256.
 */
function headFromFiles(root: string): string | undefined {
	const uid = process.geteuid?.();
	if (uid === undefined || uid === 0 || GIT_LOCATION_ENV.some((key) => process.env[key] !== undefined))
		return undefined;
	try {
		const dotGit = statSync(join(root, ".git"));
		if (!dotGit.isDirectory() || dotGit.uid !== uid || statSync(root).uid !== uid) return undefined;
	} catch {
		return undefined;
	}
	const head = readGitHeadFast(root);
	return head !== undefined && FULL_SHA1.test(head) ? head : undefined;
}

/** The HEAD commit of this checkout; `unknown` when git cannot say (not a repo, no git, wedged git). */
export function checkoutHead(): string {
	const root = join(import.meta.dir, "..", "..");
	const fromFiles = headFromFiles(root);
	if (fromFiles !== undefined) return fromFiles;
	try {
		const proc = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
		});
		const head = proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
		return FULL_SHA1.test(head) ? head : "unknown";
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

/** The `engines.bun` floor of the checkout at `repoDir` (this checkout when omitted); `undefined` when unreadable. */
function bunFloor(repoDir?: string): string | undefined {
	try {
		const pkg = JSON.parse(
			readFileSync(join(repoDir ?? join(import.meta.dir, "..", ".."), "package.json"), "utf8"),
		) as {
			engines?: { bun?: unknown };
		};
		const range = typeof pkg.engines?.bun === "string" ? pkg.engines.bun : undefined;
		return range === undefined ? undefined : (/^>=?(\d+\.\d+\.\d+)$/.exec(range)?.[1] ?? undefined);
	} catch {
		return undefined;
	}
}

/** True when `version` is at least `floor` (numeric major.minor.patch; missing parts are 0). */
function versionAtLeast(version: string, floor: string): boolean {
	const parts = (value: string): number[] => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
	const [a, b] = [parts(version), parts(floor)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
}

/** ` (needs bun >=X)` when the running bun is below this checkout's `engines.bun` floor, else ``. */
export function bunFloorNote(repoDir?: string): string {
	const floor = bunFloor(repoDir);
	return floor !== undefined && !versionAtLeast(Bun.version, floor) ? ` (needs bun >=${floor})` : "";
}
