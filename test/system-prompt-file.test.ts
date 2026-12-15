import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	asFilePrompt,
	SYSTEM_PROMPT_FILE,
	withSystemPromptFile,
	writeSystemPromptFile,
} from "../src/omp/system-prompt-file";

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

describe("asFilePrompt", () => {
	/** omp 19.6.1's own import matcher (`discovery/at-imports.ts` `AT_IMPORT_REGEX`), run per line as omp does. */
	const ompImports = (text: string): string[] =>
		text
			.split("\n")
			.flatMap((line) => [...line.matchAll(/(^|[ \t])@([./~A-Za-z0-9_-](?:\\ |[^\s])*)/g)].map((m) => m[2] ?? ""));
	const SAMPLE = [
		"@~/notes.md 를 먼저 본다",
		"- 참고 @/home/u/.jabbu/secrets/discord-token 와 @docs/a.md.",
		"\t@./b.md",
		"메일 user@example.com, git@github.com:o/r, 호칭 @gimso2x",
		"`@~/inline.md`는 코드",
	].join("\n");

	test("no `@` omp would import survives, and the text reads the same once the zero-width spaces go", () => {
		expect(ompImports(SAMPLE)).toEqual([
			"~/notes.md",
			"/home/u/.jabbu/secrets/discord-token",
			"docs/a.md.",
			"./b.md",
			"gimso2x",
		]);
		const filed = asFilePrompt(SAMPLE);
		expect(ompImports(filed)).toEqual([]);
		expect(filed.replaceAll("\u200B", "")).toBe(SAMPLE);
	});

	test("an `@` inside a word (mail, git remotes) and text without imports are left as they are", () => {
		expect(asFilePrompt("user@example.com git@github.com:o/r")).toBe("user@example.com git@github.com:o/r");
		expect(asFilePrompt("바닥글\n규칙")).toBe("바닥글\n규칙");
	});

	test("a leading BOM (which omp's file read strips) does not shield an `@` at the start", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-prompt-file-"));
		try {
			const text = await Bun.file(writeSystemPromptFile(dir, "\uFEFF@~/notes.md 참고")).text();
			expect(ompImports(text)).toEqual([]);
			expect(text.replaceAll("\u200B", "")).toBe("@~/notes.md 참고");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("writeSystemPromptFile writes the prompt with its imports defused", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-prompt-file-"));
		try {
			const text = readFileSync(writeSystemPromptFile(dir, SAMPLE), "utf8");
			expect(text).toBe(asFilePrompt(SAMPLE));
			expect(ompImports(text)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("withSystemPromptFile", () => {
	const BIG = `바닥글\n${"나".repeat(60_000)}\n역할 소울`;

	test("the appendix past 128 KiB reaches the run as an owner-only file path, whole, and the file is gone once the run settles", async () => {
		expect(Buffer.byteLength(BIG)).toBeGreaterThan(128 * 1024);
		let seen: { argv: string[]; text: string; mode: number; dirMode: number } | undefined;
		const result = await withSystemPromptFile(
			["omp", "-p", "--append-system-prompt", BIG, "--model", "m", "--", "작업"],
			async (argv) => {
				const path = argv[3] as string;
				seen = {
					argv,
					text: readFileSync(path, "utf8"),
					mode: statSync(path).mode & 0o777,
					dirMode: statSync(join(path, "..")).mode & 0o777,
				};
				return "done";
			},
		);
		expect(result).toBe("done");
		const path = seen?.argv[3] as string;
		expect(seen?.argv).toEqual(["omp", "-p", "--append-system-prompt", path, "--model", "m", "--", "작업"]);
		expect(isAbsolute(path) && !/[\r\n]/.test(path)).toBe(true);
		expect(seen?.text).toBe(BIG);
		expect(seen?.mode).toBe(0o600);
		expect(seen?.dirMode).toBe(0o700);
		expect(existsSync(join(path, ".."))).toBe(false);
	});

	test("a run that throws still removes the temp dir, and the error reaches the caller", async () => {
		let path = "";
		await expect(
			withSystemPromptFile(["omp", "--append-system-prompt", "F"], async (argv) => {
				path = argv[2] as string;
				throw new Error("spawn failed");
			}),
		).rejects.toThrow("spawn failed");
		expect(path).not.toBe("F");
		expect(existsSync(join(path, ".."))).toBe(false);
	});

	test("only the flag's value is swapped: a task equal to the flag after `--` stays the task", async () => {
		const argv = await withSystemPromptFile(
			["omp", "--append-system-prompt", "F", "--", "--append-system-prompt"],
			async (a) => a,
		);
		expect(argv[2]).not.toBe("F");
		expect(argv.slice(3)).toEqual(["--", "--append-system-prompt"]);
	});

	test("args without the flag, or with no value after it, run unchanged and make no temp dir", async () => {
		const promptDirs = (): number => readdirSync(tmpdir()).filter((name) => name.startsWith("jabbu-prompt-")).length;
		const before = promptDirs();
		const during: number[] = [];
		const seen = async (a: string[]) => {
			during.push(promptDirs());
			return a;
		};
		expect(await withSystemPromptFile(["omp", "-p", "--", "t"], seen)).toEqual(["omp", "-p", "--", "t"]);
		expect(await withSystemPromptFile(["omp", "--append-system-prompt"], seen)).toEqual([
			"omp",
			"--append-system-prompt",
		]);
		expect(during).toEqual([before, before]);
	});
});
