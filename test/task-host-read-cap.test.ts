import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_STDOUT_CAP } from "../src/dispatch/omp";
import { readRegularFile } from "../src/tasks/read-regular-file";

describe("readRegularFile size cap", () => {
	test("a file past 64 KiB is refused, like the SSH read path; a small file still reads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-read-cap-"));
		try {
			const small = join(dir, "small.md");
			const big = join(dir, "big.md");
			writeFileSync(small, "hello\n");
			writeFileSync(big, "x".repeat(DEFAULT_STDOUT_CAP + 1));
			await expect(readRegularFile(small)).resolves.toEqual(Buffer.from("hello\n"));
			await expect(readRegularFile(big)).rejects.toThrow("is too large to read");
			await expect(readRegularFile(join(dir, "missing.md"))).resolves.toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
