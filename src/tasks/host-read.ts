import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { DEFAULT_STDOUT_CAP } from "../dispatch/omp";

/**
 * A regular file's bytes, read without ever blocking or following the last path component: a FIFO opens at once
 * (`O_NONBLOCK`) and is refused by `fstat`, a symlink fails to open (`O_NOFOLLOW`), `/dev/zero` is not a regular file.
 * With `within`, the file's directory must resolve inside that directory (a symlinked directory leads out of it).
 * `undefined` = the path does not exist. Files past 64 KiB are refused, as the SSH read path refuses them.
 */
export async function readRegularFile(path: string, within?: string): Promise<Buffer | undefined> {
	if (within !== undefined) {
		let real: string;
		let root: string;
		try {
			real = realpathSync(dirname(path));
			root = realpathSync(within);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		if (real !== root && !real.startsWith(`${root}${sep}`)) throw new Error(`${path} is outside ${within}`);
	}
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new Error(`${path} is a symbolic link, not a regular file`);
		throw error;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
		if (stat.size > DEFAULT_STDOUT_CAP) throw new Error(`${path} is too large to read`);
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}
