import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestSessionFile } from "../src/omp/session-heal";

const root = mkdtempSync(join(tmpdir(), "jabbu-session-heal-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const line = (id: string): string => `{"type":"session","id":"${id}"}\n`;

function dirOf(name: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function fileAt(dir: string, name: string, mtimeMs: number, content = line(name)): string {
	const file = join(dir, name);
	writeFileSync(file, content);
	utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
	return file;
}

describe("newestSessionFile symlink containment (r29 F4)", () => {
	test("a symlink to a session outside the dir is skipped, like listSavedSessions skips it", () => {
		const dir = dirOf("escape");
		const other = dirOf("other-origin");
		const real = fileAt(dir, "a.jsonl", 1_000_000);
		const outside = fileAt(other, "victim.jsonl", 3_000_000);
		symlinkSync(outside, join(dir, "b.jsonl"));
		utimesSync(join(dir, "b.jsonl"), new Date(2_000_000), new Date(2_000_000));
		expect(newestSessionFile(dir)).toBe(real);
	});

	test("a symlink to a session inside the dir is still a session of this dir", () => {
		const dir = dirOf("inside");
		const target = fileAt(dir, "a.jsonl", 1_000_000);
		symlinkSync(target, join(dir, "b.jsonl"));
		utimesSync(join(dir, "b.jsonl"), new Date(2_000_000), new Date(2_000_000));
		expect(newestSessionFile(dir)).toBe(join(dir, "b.jsonl"));
	});

	test("a hard link (nlink > 1) is skipped: it may be another origin's session", () => {
		const dir = dirOf("hardlink");
		const target = fileAt(dir, "t.jsonl", 1_000_000);
		const linked = join(dir, "b.jsonl");
		linkSync(target, linked);
		utimesSync(linked, new Date(2_000_000), new Date(2_000_000));
		const real = fileAt(dir, "a.jsonl", 1_500_000);
		expect(newestSessionFile(dir)).toBe(real);
	});
});
