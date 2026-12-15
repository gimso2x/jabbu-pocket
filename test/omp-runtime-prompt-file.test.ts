import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { SYSTEM_PROMPT_FILE, writeSystemPromptFile } from "../src/daemon/omp-runtime";

describe("writeSystemPromptFile", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const tmp = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-prompt-file-"));
		dirs.push(dir);
		return dir;
	};

	test("a prompt past one argv element's 128 KiB is written whole to an owner-only file in the session dir", () => {
		const sessionDir = join(tmp(), "sessions", "discord-dm-1");
		const prompt = `머리\n${"가".repeat(100_000)}\n꼬리`;
		expect(Buffer.byteLength(prompt)).toBeGreaterThan(128 * 1024);
		const path = writeSystemPromptFile(sessionDir, prompt);
		expect(path).toBe(join(sessionDir, SYSTEM_PROMPT_FILE));
		expect(readFileSync(path, "utf8")).toBe(prompt);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	test("the returned value is an absolute path without a newline, so omp reads it as a file", () => {
		const path = writeSystemPromptFile(join(tmp(), "s"), "a\nb");
		expect(isAbsolute(path)).toBe(true);
		expect(path.includes("\n")).toBe(false);
	});

	test("a later spawn replaces the file with its own prompt", () => {
		const sessionDir = join(tmp(), "s");
		writeSystemPromptFile(sessionDir, "첫 프롬프트");
		const path = writeSystemPromptFile(sessionDir, "둘째 프롬프트");
		expect(readFileSync(path, "utf8")).toBe("둘째 프롬프트");
	});

	test("rejects a sessionDir containing a newline so omp never treats the path as inline prompt text", () => {
		expect(() => writeSystemPromptFile(join(tmp(), "bad\ndir"), "prompt")).toThrow(/newline/);
		expect(() => writeSystemPromptFile(join(tmp(), "bad\rdir"), "prompt")).toThrow(/newline/);
	});
});
