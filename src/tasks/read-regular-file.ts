import { createHash } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { DEFAULT_STDOUT_CAP } from "../dispatch/omp";

/**
 * The wording of a file guard's permanent refusals (`readRegularFile`, `hashRegularFile`, and the remote read program's
 * `ERROR` tags): a symlink, a non-regular file, a file past the cap, a path outside the base. The same path is refused
 * on every read, unlike an I/O or ssh failure that may pass.
 */
const GUARD_REJECTION =
	/^\S+ is (?:a symbolic link, not a regular file|not a regular file|too large to read|outside .+)$/;

export function isFileGuardRejection(message: string): boolean {
	return GUARD_REJECTION.test(message);
}

/**
 * A regular file's bytes, read without blocking or following the last path component (`O_NONBLOCK` + `fstat` refuse a
 * FIFO or device, `O_NOFOLLOW` a symlink). With `within`, the file's directory must resolve inside it.
 * `undefined` = the path does not exist. Files past 64 KiB are refused, as the SSH read path refuses them.
 */
export async function readRegularFile(path: string, within?: string): Promise<Buffer | undefined> {
	if (within !== undefined) {
		let real: string, root: string;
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

/**
 * The sha256 of a regular file, streamed (never loaded whole) with `readRegularFile`'s guards: a symlink, a
 * non-regular file and a path outside `within` are refused the same way. `undefined` = the path does not exist.
 * `maxBytes` caps the hashed size (a file past it is refused, never partially hashed).
 */
export async function hashRegularFile(path: string, within?: string, maxBytes?: number): Promise<string | undefined> {
	if (within !== undefined) {
		let real: string, root: string;
		try {
			real = realpathSync(path);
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
		if (maxBytes !== undefined && stat.size > maxBytes) throw new Error(`${path} is too large to read`);
		const hash = createHash("sha256");
		for await (const chunk of handle.createReadStream()) hash.update(chunk);
		return hash.digest("hex");
	} finally {
		await handle.close();
	}
}
