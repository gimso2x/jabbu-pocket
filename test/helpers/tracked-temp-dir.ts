import { afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Makes a directory under the OS temp dir and pushes it onto `dirs`, so the test's cleanup can remove it. */
export function trackedTempDir(dirs: string[], prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

/** `trackedTempDir` with the symlinks of the temp dir resolved (macOS `/var` is `/private/var`), for tests that compare git paths. */
export function trackedRealTempDir(dirs: string[], prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	dirs.push(dir);
	return dir;
}

/** Makes a directory under the OS temp dir and queues its removal on `cleanups`, which the test runs in `afterEach`/`afterAll`. */
export function disposableTempDir(cleanups: (() => void)[], prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * Call once at the top level of a test file: `const tempDir = useTempDirs();`. `tempDir(prefix)` makes a directory
 * under the OS temp dir; every directory it made is removed in this file's `afterAll`, after all of the file's tests
 * (and the `afterEach` hooks) ran. Not for tests that need the directory gone earlier or released late by a process.
 */
export function useTempDirs(): (prefix: string) => string {
	const dirs: string[] = [];
	afterAll(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});
	return (prefix) => {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		dirs.push(dir);
		return dir;
	};
}
