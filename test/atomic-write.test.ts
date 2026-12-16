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
