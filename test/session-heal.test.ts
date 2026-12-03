import { afterAll, describe, expect, test } from "bun:test";
import {
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healSessionModelFile, newestSessionFile } from "../src/omp/session-heal";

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

describe("healSessionModelFile backup staging (r45 F5)", () => {
	test("a symlink at the backup name is replaced, not written through", () => {
		const dir = dirOf("backup-symlink");
		const file = join(dir, "s.jsonl");
		const original = `{"type":"model_change","model":"dead/m"}\n{"type":"session","id":"x"}\n`;
		writeFileSync(file, original);
		const backupDir = join(dir, "backup");
		mkdirSync(backupDir, { recursive: true });
		const now = new Date("2026-12-03T10:00:00.000Z");
		const stamp = now.toISOString().replaceAll(":", "").replaceAll(".", "");
		const sentinel = join(dir, "sentinel.jsonl");
		writeFileSync(sentinel, "do not touch\n");
		symlinkSync(sentinel, join(backupDir, `${stamp}.jsonl`));
		expect(healSessionModelFile(file, "live/m", backupDir, now)).toEqual({ file, from: "dead/m", to: "live/m" });
		expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
		const backup = join(backupDir, `${stamp}.jsonl`);
		expect(lstatSync(backup).isSymbolicLink()).toBe(false);
		expect(readFileSync(backup, "utf8")).toBe(original);
		expect(readFileSync(file, "utf8")).toContain(`"model":"live/m"`);
	});
});

describe("healSessionModelFile line endings", () => {
	test("a line re-serialized as a whole keeps its CRLF ending", () => {
		const dir = dirOf("crlf");
		const file = join(dir, "s.jsonl");
		const untouched = `{"type":"model_change","model":"dead/m","note":"dead/m"}`;
		// The needle `"model":"dead/m"` occurs twice in the target line, so the heal re-serializes the whole record.
		const target = `{"type":"model_change","model":"dead/m","meta":{"model":"dead/m"}}`;
		writeFileSync(file, `${untouched}\r\n${target}\r\n`);
		expect(healSessionModelFile(file, "live/m", join(dir, "backup"))).toEqual({ file, from: "dead/m", to: "live/m" });
		const healed = readFileSync(file, "utf8").split("\n");
		// Two lines and the empty text after the final `\n`.
		expect(healed).toHaveLength(3);
		expect(healed[0]).toBe(`${untouched}\r`);
		expect(JSON.parse(healed[1] ?? "")).toEqual({ type: "model_change", model: "live/m", meta: { model: "dead/m" } });
		expect(healed[1]?.endsWith("\r")).toBe(true);
	});
});
