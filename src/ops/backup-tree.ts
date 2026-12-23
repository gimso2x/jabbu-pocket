import { existsSync, lstatSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { join, relative } from "node:path";
import { errorCode } from "./apply-lock";
import { BackupError } from "./backup-error";

function secretsFs<T>(path: string, read: () => T): T {
	try {
		return read();
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
		throw new BackupError("bundle_failed", `cannot read ${path} (${code})`);
	}
}

/** One file `secrets/` leads to: its real path and, when only a symlink leads there, that link (`secrets/…`). */
export interface SecretFile {
	real: string;
	link: string | undefined;
}

/** Every regular file under `secrets/` by `dev:ino`, a symlinked token resolved to its real file (a missing directory has none). */
export function secretInodes(secretsReal: string): Map<string, SecretFile> {
	const inodes = new Map<string, SecretFile>();
	if (!existsSync(secretsReal)) return inodes;
	// Real paths of directories already walked: a symlinked subdirectory is followed to its real target, and a
	// cyclic link (e.g. `secrets/loop -> secrets/`) must not walk forever — each real directory is walked once.
	const visited = new Set<string>([secretsReal]);
	const stack: Array<{ dir: string; link: string | undefined }> = [{ dir: secretsReal, link: undefined }];
	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const { dir, link } = next;
		// Past a link an error names the link: where it leads is the owner's secret layout.
		for (const entry of secretsFs(link ?? dir, () => readdirSync(dir, { withFileTypes: true }))) {
			const path = join(dir, entry.name);
			const stat = secretsFs(link ?? path, () => lstatSync(path));
			if (stat.isDirectory()) stack.push({ dir: path, link });
			else if (stat.isFile()) inodes.set(`${stat.dev}:${stat.ino}`, { real: path, link });
			else if (stat.isSymbolicLink()) {
				// Under a directory link that link is the one to name: `path` is already outside secrets/.
				const via = link ?? `secrets/${relative(secretsReal, path)}`;
				// A link's own inode is not the token's: a hard link in a source shares the link target's inode.
				const target = secretsFs(link ?? path, () => statSync(path, { throwIfNoEntry: false }));
				if (target?.isFile())
					inodes.set(`${target.dev}:${target.ino}`, {
						real: secretsFs(link ?? path, () => realpathSync(path)),
						link: via,
					});
				else if (target?.isDirectory()) {
					// A link to a directory was neither recorded nor walked, so a token under it stayed invisible
					// to the hard-link guard: follow it to its real target (once — see `visited`).
					const real = secretsFs(link ?? path, () => realpathSync(path));
					if (!visited.has(real)) {
						visited.add(real);
						stack.push({ dir: real, link: via });
					}
				}
			}
		}
	}
	return inodes;
}

/** What to say about a `secrets/` link whose real file the bundle would carry: the link only, never where it leads. */
export const secretLinkProblem = (link: string): string =>
	`${link} links to a file inside a bundled directory; move that file into secrets/`;

/**
 * A regular file that shares its inode with a secret would carry the token's bytes into the tar: a hard link to it, or
 * the very file a `secrets/` symlink leads to.
 */
export function refuseSecretFile(stat: Stats, path: string, name: string, secrets: Map<string, SecretFile>): void {
	const secret = stat.isFile() ? secrets.get(`${stat.dev}:${stat.ino}`) : undefined;
	if (secret === undefined) return;
	const linked = secret.link !== undefined && realpathSync(path) === secret.real;
	throw new BackupError(
		"bundle_failed",
		linked ? secretLinkProblem(secret.link as string) : `${name} is a hard link to a secrets/ file`,
	);
}

/** Reads a path a concurrent delete may take away; `undefined` when it is gone. Any other failure still throws. */
function unlessGone<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * On-disk size of a directory tree (symlinks count as their own link size, never their target). A live home deletes
 * files while this walks: what is gone below `root` is not counted and its name is added to `skipped`.
 */
export function treeBytes(
	root: string,
	label: string,
	secrets: Map<string, SecretFile>,
	skipped: string[],
	exclude?: (relPath: string, name: string, isDir: boolean) => boolean,
): number {
	let total = 0;
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		const read = () => readdirSync(dir, { withFileTypes: true });
		const entries = dir === root ? read() : unlessGone(read);
		if (entries === undefined) skipped.push(`${label}${dir.slice(root.length)}`);
		for (const entry of entries ?? []) {
			const path = join(dir, entry.name);
			const stat = unlessGone(() => lstatSync(path));
			if (stat === undefined) {
				skipped.push(`${label}${path.slice(root.length)}`);
				continue;
			}
			if (exclude?.(path.slice(root.length), entry.name, stat.isDirectory())) continue;
			refuseSecretFile(stat, path, `${label}${path.slice(root.length)}`, secrets);
			if (stat.isDirectory()) stack.push(path);
			else total += stat.size;
		}
	}
	return total;
}
