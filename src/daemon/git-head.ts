import { closeSync, fstatSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { openRegularFile } from "../safety/prompt-files";

const HEX_SHA = /^[0-9a-f]{40}$/i;

/** Reads a repo's HEAD SHA directly from .git (loose ref or detached); returns undefined to fall back to git. */
export function readGitHeadFast(repo: string): string | undefined {
	try {
		const dotGit = join(repo, ".git");
		const st = statSync(dotGit);
		let gitDir = dotGit;
		if (st.isFile()) {
			const raw = readSmallFile(dotGit)?.trim();
			if (raw === undefined || !raw.startsWith("gitdir:")) return undefined;
			gitDir = resolve(repo, raw.slice("gitdir:".length).trim());
		} else if (!st.isDirectory()) {
			return undefined;
		}
		const head = readSmallFile(join(gitDir, "HEAD"))?.trim();
		if (head === undefined) return undefined;
		if (HEX_SHA.test(head)) return head;
		if (!head.startsWith("ref:")) return undefined;
		const ref = head.slice("ref:".length).trim();
		if (!ref.startsWith("refs/") || ref.includes("..")) return undefined;
		for (const base of [gitDir, commonGitDir(gitDir)]) {
			if (!base) continue;
			// Loose ref may live in commondir or packed-refs; an unreadable one falls through.
			const sha = readSmallFile(join(base, ref))?.trim();
			if (sha !== undefined && HEX_SHA.test(sha)) return sha;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function commonGitDir(gitDir: string): string | undefined {
	const rel = readSmallFile(join(gitDir, "commondir"))?.trim();
	return rel ? resolve(gitDir, rel) : undefined;
}

const MAX_GIT_FILE_BYTES = 4096;

/** A git metadata file's text; undefined when it is not a regular file (a FIFO never blocks), over 4 KiB or unreadable. */
function readSmallFile(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openRegularFile(path);
		const size = fstatSync(fd).size;
		if (size > MAX_GIT_FILE_BYTES) return undefined;
		const buffer = Buffer.alloc(size);
		let got = 0;
		while (got < size) {
			const n = readSync(fd, buffer, got, size - got, got);
			if (n === 0) break;
			got += n;
		}
		return buffer.subarray(0, got).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
