import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fsSync from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../src/atomic-write";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-atomic-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("writeFileAtomic beforeRename", () => {
	test("runs after the temp file is written and before the rename", () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		const seen: string[] = [];
		writeFileAtomic(target, "new", {
			beforeRename: () => {
				seen.push(readFileSync(target, "utf8"));
			},
		});
		expect(seen).toEqual(["old"]);
		expect(readFileSync(target, "utf8")).toBe("new");
		expect(readdirSync(dir)).toEqual(["f.txt"]);
	});

	test("a throwing beforeRename leaves the target alone and removes the temp file", () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		expect(() =>
			writeFileAtomic(target, "new", {
				beforeRename: () => {
					throw new Error("raced");
				},
			}),
		).toThrow("raced");
		expect(readFileSync(target, "utf8")).toBe("old");
		expect(readdirSync(dir)).toEqual(["f.txt"]);
	});

	test("a failing write removes the partial temp file and rethrows", async () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		const originalFs = { ...fsSync };
		await mock.module("node:fs", () => ({
			...originalFs,
			writeSync: (() => {
				throw new Error("ENOSPC: no space left on device, write");
			}) as typeof fsSync.writeSync,
		}));
		try {
			expect(() => writeFileAtomic(target, "new")).toThrow("ENOSPC");
			expect(readdirSync(dir)).toEqual(["f.txt"]);
			expect(readFileSync(target, "utf8")).toBe("old");
		} finally {
			await mock.module("node:fs", () => originalFs);
		}
	});
});

function errnoError(code: string, message: string): NodeJS.ErrnoException {
	const error = new Error(message) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

describe("writeFileAtomic rename retry and cleanup error preservation", () => {
	function fakeWait(platform: NodeJS.Platform = "linux") {
		let nowMs = 0;
		const sleeps: number[] = [];
		return {
			sleeps,
			wait: {
				platform,
				now: () => nowMs,
				sleep: (ms: number) => {
					sleeps.push(ms);
					nowMs += ms;
				},
			},
		};
	}

	test("retries transient EBUSY errors and succeeds", async () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		const originalFs = { ...fsSync };
		let calls = 0;
		await mock.module("node:fs", () => ({
			...originalFs,
			renameSync: ((from: fsSync.PathLike, to: fsSync.PathLike) => {
				calls += 1;
				if (calls <= 2) throw errnoError("EBUSY", "EBUSY: resource busy");
				return originalFs.renameSync(from, to);
			}) as typeof fsSync.renameSync,
		}));
		try {
			const { wait, sleeps } = fakeWait();
			writeFileAtomic(target, "new", { renameWait: wait });
			expect(calls).toBe(3);
			expect(sleeps).toEqual([20, 20]);
			expect(readFileSync(target, "utf8")).toBe("new");
			expect(readdirSync(dir)).toEqual(["f.txt"]);
		} finally {
			await mock.module("node:fs", () => originalFs);
		}
	});

	test("persistent EBUSY exhausts timeout, removes temp file, and rethrows EBUSY", async () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		const originalFs = { ...fsSync };
		await mock.module("node:fs", () => ({
			...originalFs,
			renameSync: (() => {
				throw errnoError("EBUSY", "EBUSY: still busy");
			}) as typeof fsSync.renameSync,
		}));
		try {
			const { wait, sleeps } = fakeWait();
			let caught: unknown;
			try {
				writeFileAtomic(target, "new", { renameWait: wait });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as NodeJS.ErrnoException).code).toBe("EBUSY");
			expect(sleeps.length).toBeGreaterThan(0);
			expect(readFileSync(target, "utf8")).toBe("old");
			expect(readdirSync(dir)).toEqual(["f.txt"]);
		} finally {
			await mock.module("node:fs", () => originalFs);
		}
	});

	test("EPERM fails immediately on linux and retries on win32", async () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		const originalFs = { ...fsSync };
		let calls = 0;
		await mock.module("node:fs", () => ({
			...originalFs,
			renameSync: ((from: fsSync.PathLike, to: fsSync.PathLike) => {
				calls += 1;
				if (calls === 1) throw errnoError("EPERM", "EPERM: locked");
				return originalFs.renameSync(from, to);
			}) as typeof fsSync.renameSync,
		}));
		try {
			const linux = fakeWait("linux");
			expect(() => writeFileAtomic(target, "new", { renameWait: linux.wait })).toThrow("EPERM");
			expect(calls).toBe(1);
			expect(linux.sleeps).toEqual([]);

			calls = 0;
			const win = fakeWait("win32");
			writeFileAtomic(target, "new", { renameWait: win.wait });
			expect(calls).toBe(2);
			expect(win.sleeps).toEqual([20]);
			expect(readFileSync(target, "utf8")).toBe("new");
		} finally {
			await mock.module("node:fs", () => originalFs);
		}
	});

	test("preserves original error code and message when cleanup rmSync also fails", async () => {
		const target = join(dir, "f.txt");
		writeFileSync(target, "old");
		const originalFs = { ...fsSync };
		const trackedTmps: string[] = [];
		await mock.module("node:fs", () => ({
			...originalFs,
			writeSync: (() => {
				throw errnoError("ENOSPC", "ENOSPC: no space left");
			}) as typeof fsSync.writeSync,
			rmSync: ((path: fsSync.PathLike) => {
				trackedTmps.push(String(path));
				throw errnoError("EACCES", "EACCES: cannot unlink");
			}) as typeof fsSync.rmSync,
		}));
		try {
			let writeErr: unknown;
			try {
				writeFileAtomic(target, "new");
			} catch (error) {
				writeErr = error;
			}
			expect(writeErr).toBeInstanceOf(Error);
			expect((writeErr as NodeJS.ErrnoException).code).toBe("ENOSPC");
			expect((writeErr as Error).message).toBe(
				"ENOSPC: no space left; temporary file cleanup failed: EACCES: cannot unlink",
			);
		} finally {
			await mock.module("node:fs", () => originalFs);
			for (const tmp of trackedTmps) rmSync(tmp, { force: true });
		}

		const trackedRenameTmps: string[] = [];
		await mock.module("node:fs", () => ({
			...originalFs,
			renameSync: (() => {
				throw errnoError("EIO", "EIO: rename failed");
			}) as typeof fsSync.renameSync,
			rmSync: ((path: fsSync.PathLike) => {
				trackedRenameTmps.push(String(path));
				throw errnoError("EACCES", "EACCES: cleanup denied");
			}) as typeof fsSync.rmSync,
		}));
		try {
			let renameErr: unknown;
			try {
				writeFileAtomic(target, "new", { renameWait: fakeWait().wait });
			} catch (error) {
				renameErr = error;
			}
			expect(renameErr).toBeInstanceOf(Error);
			expect((renameErr as NodeJS.ErrnoException).code).toBe("EIO");
			expect((renameErr as Error).message).toBe(
				"EIO: rename failed; temporary file cleanup failed: EACCES: cleanup denied",
			);
		} finally {
			await mock.module("node:fs", () => originalFs);
			for (const tmp of trackedRenameTmps) rmSync(tmp, { force: true });
		}
	});
});
