import { existsSync, lstatSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import { BackupError } from "./backup-error";

function secretsFs<T>(path: string, read: () => T): T {
	try {
		return read();
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
		throw new BackupError("bundle_failed", `cannot read ${path} (${code})`);
	}
}

/** `dev:ino` of every regular file under `secrets/`, a symlinked token resolved to its real file (a missing directory has none). */
export function secretInodes(secretsReal: string): Set<string> {
	const inodes = new Set<string>();
	if (!existsSync(secretsReal)) return inodes;
	// Real paths of directories already walked: a symlinked subdirectory is followed to its real target, and a
	// cyclic link (e.g. `secrets/loop -> secrets/`) must not walk forever — each real directory is walked once.
	const visited = new Set<string>([secretsReal]);
	const stack = [secretsReal];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		for (const entry of secretsFs(dir, () => readdirSync(dir, { withFileTypes: true }))) {
			const path = join(dir, entry.name);
			const stat = secretsFs(path, () => lstatSync(path));
			if (stat.isDirectory()) stack.push(path);
			else if (stat.isFile()) inodes.add(`${stat.dev}:${stat.ino}`);
			else if (stat.isSymbolicLink()) {
				// A link's own inode is not the token's: a hard link in a source shares the link target's inode.
				const target = secretsFs(path, () => statSync(path, { throwIfNoEntry: false }));
				if (target?.isFile()) inodes.add(`${target.dev}:${target.ino}`);
				else if (target?.isDirectory()) {
					// A link to a directory was neither recorded nor walked, so a token under it stayed invisible
					// to the hard-link guard: follow it to its real target (once — see `visited`).
					const real = secretsFs(path, () => realpathSync(path));
					if (!visited.has(real)) {
						visited.add(real);
						stack.push(real);
					}
				}
			}
		}
	}
	return inodes;
}

/** A hard-linked regular file that shares its inode with a secret would carry the token's bytes into the tar. */
export function refuseSecretHardLink(stat: Stats, name: string, secrets: Set<string>): void {
	if (stat.isFile() && stat.nlink > 1 && secrets.has(`${stat.dev}:${stat.ino}`)) {
		throw new BackupError("bundle_failed", `${name} is a hard link to a secrets/ file`);
	}
}

/** On-disk size of a directory tree (symlinks count as their own link size, never their target). */
export function treeBytes(
	root: string,
	label: string,
	secrets: Set<string>,
	exclude?: (relPath: string, name: string, isDir: boolean) => boolean,
): number {
	let total = 0;
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			const stat = lstatSync(path);
			if (exclude?.(path.slice(root.length), entry.name, stat.isDirectory())) continue;
			refuseSecretHardLink(stat, `${label}${path.slice(root.length)}`, secrets);
			if (stat.isDirectory()) stack.push(path);
			else total += stat.size;
		}
	}
	return total;
}
