import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";

const RENAME_RETRY_TIMEOUT_MS = 1_500;
const RENAME_RETRY_INTERVAL_MS = 20;

interface AtomicRenameWait {
	now(): number;
	sleep(ms: number): void;
	platform?: NodeJS.Platform;
}

const REAL_RENAME_WAIT: AtomicRenameWait = {
	now: () => performance.now(),
	sleep: (ms) => Bun.sleepSync(ms),
};

function isRetryableRenameError(error: unknown, platform: NodeJS.Platform): boolean {
	const code =
		typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	if (code === "EBUSY") return true;
	return platform === "win32" && (code === "EPERM" || code === "EACCES");
}

function cleanupPreserving(tmp: string, original: unknown): never {
	try {
		rmSync(tmp, { force: true });
	} catch (cleanupError) {
		if (original instanceof Error) {
			const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
			original.message += `; temporary file cleanup failed: ${detail}`;
		}
	}
	throw original;
}

function renameWithRetry(tmp: string, path: string, wait: AtomicRenameWait): void {
	const platform = wait.platform ?? process.platform;
	const deadline = wait.now() + RENAME_RETRY_TIMEOUT_MS;
	for (;;) {
		try {
			renameSync(tmp, path);
			return;
		} catch (error) {
			if (!isRetryableRenameError(error, platform) || wait.now() >= deadline) throw error;
		}
		wait.sleep(RENAME_RETRY_INTERVAL_MS);
	}
}

/**
 * Creates a new regular file strictly without following symlinks (`O_CREAT | O_EXCL | O_NOFOLLOW`). A given `mode`
 * is set exactly (`fchmod`, so the umask cannot narrow it); without one the file gets `0o666` minus the umask. With
 * `fsync` the bytes reach the disk before the descriptor closes. A failed write removes the partial file.
 */
export function writeExclusiveNoFollow(
	path: string,
	data: string | Uint8Array,
	options: { mode?: number; fsync?: boolean } = {},
): void {
	const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
	// The open stays outside the `try`: an EEXIST means the file is someone else's, and the cleanup must not remove it.
	const fd = openSync(
		path,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		options.mode ?? 0o666,
	);
	try {
		try {
			for (let offset = 0; offset < buf.length; ) {
				offset += writeSync(fd, buf, offset, buf.length - offset);
			}
			if (options.mode !== undefined) fchmodSync(fd, options.mode);
			if (options.fsync) fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		cleanupPreserving(path, error);
	}
}

/**
 * The one atomic write: an unpredictable `<path>.tmp-<uuid>` file created exclusively without following links, then
 * renamed over `path`, so a reader never sees a half-written file and a link or FIFO planted at a guessed temp name
 * is never opened. A symlink standing at `path` is replaced, not followed. `mode` sets the permission bits exactly
 * (default: `0o666` minus the umask); `fsync` makes the bytes durable before the rename. `beforeRename` runs after
 * the temp file is written and immediately before the rename; if it throws, the temp file is removed, the target is
 * left alone, and the error propagates — so a caller can re-check the target (a concurrent append, a vanished
 * directory) and abort the swap instead of overwriting it. A failure removes the temp file and rethrows.
 * Returns `path`.
 */
export function writeFileAtomic(
	path: string,
	data: string | Uint8Array,
	options: { mode?: number; fsync?: boolean; beforeRename?: () => void; renameWait?: AtomicRenameWait } = {},
): string {
	const tmp = `${path}.tmp-${randomUUID()}`;
	writeExclusiveNoFollow(tmp, data, options);
	try {
		options.beforeRename?.();
		renameWithRetry(tmp, path, options.renameWait ?? REAL_RENAME_WAIT);
	} catch (error) {
		cleanupPreserving(tmp, error);
	}
	return path;
}

/** `writeFileAtomic` options for owner-only state (stamps, receipts, journals): mode 0600, durable before the rename. */
export const PRIVATE_DURABLE = { mode: 0o600, fsync: true } as const;

/**
 * `writeFileAtomic` options for owner-only state that is rewritten on a fixed cadence (the sweep heartbeat): mode
 * 0600 without the fsync. Losing the last beat in a power cut only leaves the stamp stale, which is exactly what the
 * stall gate reads it for, so paying a disk flush on every beat buys nothing.
 */
export const PRIVATE_MODE = { mode: 0o600 } as const;
