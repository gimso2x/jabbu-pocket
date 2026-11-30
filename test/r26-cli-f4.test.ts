import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { versionCommand } from "../src/cli/index";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-r26-f4-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `fn` with stdout/stderr writes captured (restored afterwards, also on throw). */
function capture(fn: () => number): { code: number; stdout: string; stderr: string } {
	const out: string[] = [];
	const err: string[] = [];
	const realOut = process.stdout.write;
	const realErr = process.stderr.write;
	process.stdout.write = ((chunk: unknown) => {
		out.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown) => {
		err.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		return { code: fn(), stdout: out.join(""), stderr: err.join("") };
	} finally {
		process.stdout.write = realOut;
		process.stderr.write = realErr;
	}
}

describe("r26 F4: --version on an unreadable or malformed package.json", () => {
	test("malformed package.json names the file and exits 1 instead of throwing raw", () => {
		const bad = join(dir, "package.json");
		writeFileSync(bad, "{bad json");
		const run = capture(() => versionCommand(bad));
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("--version: cannot read");
		expect(run.stderr).toContain(bad);
		expect(run.stderr).not.toMatch(/^--version: SyntaxError/);
	});

	test("a missing package.json also exits 1 with the file named", () => {
		const missing = join(dir, "package.json");
		const run = capture(() => versionCommand(missing));
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("--version: cannot read");
		expect(run.stderr).toContain(missing);
	});

	test("a readable package.json still prints its version and exits 0", () => {
		const good = join(dir, "package.json");
		writeFileSync(good, JSON.stringify({ version: "9.9.9" }));
		const run = capture(() => versionCommand(good));
		expect(run.code).toBe(0);
		expect(run.stdout).toBe("jabbu-pocket 9.9.9\n");
		expect(run.stderr).toBe("");
	});

	test("a readable package.json without a version prints unknown", () => {
		const noVersion = join(dir, "package.json");
		writeFileSync(noVersion, JSON.stringify({ name: "x" }));
		const run = capture(() => versionCommand(noVersion));
		expect(run.code).toBe(0);
		expect(run.stdout).toBe("jabbu-pocket unknown\n");
	});
});
