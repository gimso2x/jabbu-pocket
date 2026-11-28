import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { secretInodes } from "../ops/backup-tree";
import { isOutside } from "./portable-files";

export interface PortableCopyTarget {
	target: string;
	name: string;
	root: string;
}

/**
 * Replaces `<dir>/files/{scripts,workspace}` and copies every referenced script and procedure file that stays inside
 * its root, outside `secrets/` (including hard links to `secrets/`), and preserves mode bits. The new trees are staged
 * beside `<dir>/files` and swapped in, so a failed copy never wipes the previous good trees first; a file that can no
 * longer be copied keeps the previous export's copy (warned), so the specs never point at a file that is not there.
 */
export function copyPortableFiles(input: {
	scriptsRoot: string;
	filesRoots: Record<string, string>;
	copies: ReadonlyMap<string, PortableCopyTarget>;
	warnings: string[];
}): void {
	const { scriptsRoot, filesRoots, copies, warnings } = input;
	const secretsPath = join(dirname(scriptsRoot), "secrets");
	let secretsDir = secretsPath;
	try {
		secretsDir = realpathSync(secretsPath);
	} catch {
		// No secrets directory: nothing can resolve into it, and the spelled path still matches.
	}
	const roots = Object.values(filesRoots);
	const firstRoot = roots[0];
	if (firstRoot === undefined) return;
	const filesDir = dirname(firstRoot);
	const staging = join(dirname(filesDir), `.files.tmp-${randomUUID()}`);
	for (const filesRoot of roots) mkdirSync(join(staging, basename(filesRoot)), { recursive: true });
	const secrets = secretInodes(secretsDir);
	/** The previous export's copy of `target` into the staged tree, when there is one (a regular file only). */
	const keepPrevious = (target: string, staged: string): boolean => {
		try {
			if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()) return false;
			rmSync(staged, { force: true });
			copyFileSync(target, staged);
			return true;
		} catch {
			return false;
		}
	};
	for (const [source, { target, name, root }] of copies) {
		// The staged path mirrors the target's place under `<dir>/files`.
		const staged = join(staging, relative(filesDir, target));
		// The path is under its root as spelled; a symlink on the way may still lead out (`<workspace>/p.md -> /etc/…`),
		// so the copy goes by where it really leads. A dangling link reads as not found.
		let real: string;
		let mode: number;
		try {
			real = realpathSync(source);
			if (isOutside(relative(realpathSync(root), real))) {
				warnings.push(`${name}: referenced file resolves outside ${root}, not copied: ${source}`);
				continue;
			}
			// A workspace that falls back to the home (no usable config) would otherwise copy the bot's tokens out.
			if (!isOutside(relative(secretsDir, real))) {
				warnings.push(`${name}: referenced file is in the secrets directory, not copied: ${source}`);
				continue;
			}
			const stat = statSync(real);
			if (!stat.isFile()) continue;
			// A hard link under a root shares the secret's inode: no path check sees it.
			if (stat.nlink > 1 && secrets.has(`${stat.dev}:${stat.ino}`)) {
				warnings.push(`${name}: referenced file is a hard link to a secrets/ file, not copied: ${source}`);
				continue;
			}
			mode = stat.mode & 0o7777;
		} catch {
			if (keepPrevious(target, staged)) warnings.push(`referenced file not found, previous copy kept: ${source}`);
			else warnings.push(`referenced file not found, not copied: ${source}`);
			continue;
		}
		try {
			mkdirSync(dirname(staged), { recursive: true });
			copyFileSync(real, staged);
			chmodSync(staged, mode);
		} catch (error) {
			const kept = keepPrevious(target, staged);
			warnings.push(
				kept
					? `${name}: referenced file not copied: ${source} (${error instanceof Error ? error.message : String(error)}), previous copy kept`
					: `${name}: referenced file not copied: ${source} (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
	mkdirSync(filesDir, { recursive: true });
	for (const filesRoot of roots) {
		rmSync(filesRoot, { recursive: true, force: true });
		renameSync(join(staging, basename(filesRoot)), filesRoot);
	}
	rmSync(staging, { recursive: true, force: true });
}
