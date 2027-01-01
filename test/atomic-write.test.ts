import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fsSync from "node:fs";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneStaleAtomicTmps, writeFileAtomic } from "../src/atomic-write";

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

describe("pruneStaleAtomicTmps", () => {
	const UUID_A = "11111111-1111-1111-1111-111111111111";
	const UUID_B = "22222222-2222-2222-2222-222222222222";
	const UUID_C = "33333333-3333-3333-3333-333333333333";

	test("removes only stale regular .tmp-<uuid> files and supports dryRun", () => {
		const now = Date.now();
		const oldSec = (now - 2 * 60 * 60 * 1000) / 1000;
		const freshSec = (now - 10 * 60 * 1000) / 1000;
		const staleName = `state.json.tmp-${UUID_A}`;
		const freshName = `state.json.tmp-${UUID_B}`;
		const dirName = `dir.json.tmp-${UUID_C}`;
		const linkName = `link.json.tmp-${UUID_A}`;
		const lookalike = "state.json.tmp-abc";
		const target = join(dir, "real.txt");
		writeFileSync(target, "keep");
		for (const [name, sec] of [
			[staleName, oldSec],
			[freshName, freshSec],
			[lookalike, oldSec],
		] as const) {
			const path = join(dir, name);
			writeFileSync(path, "tmp");
			utimesSync(path, sec, sec);
		}
		mkdirSync(join(dir, dirName));
		utimesSync(join(dir, dirName), oldSec, oldSec);
		symlinkSync(target, join(dir, linkName));

		expect(pruneStaleAtomicTmps(dir, { now, dryRun: true })).toEqual([staleName]);
		expect(readdirSync(dir)).toContain(staleName);

		expect(pruneStaleAtomicTmps(dir, { now })).toEqual([staleName]);
		const remaining = readdirSync(dir).sort();
		expect(remaining).toEqual([dirName, freshName, linkName, "real.txt", lookalike].sort());
		expect(readFileSync(target, "utf8")).toBe("keep");
	});

	test("returns empty array for a missing directory", () => {
		expect(pruneStaleAtomicTmps(join(dir, "does-not-exist"))).toEqual([]);
	});
});
