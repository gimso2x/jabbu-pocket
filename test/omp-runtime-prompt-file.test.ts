import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { checkOmpPromptFileSupport } from "../src/daemon/doctor-omp";
import { SYSTEM_PROMPT_FILE, writeSystemPromptFile } from "../src/daemon/omp-runtime";
import { OMP_PRINT_APPENDIX_ARGV_MAX_BYTES, runOmpPrint } from "../src/dispatch/omp";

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

describe("runOmpPrint large systemPromptAppendix spill", () => {
	test("keeps small appendix inline and spills an oversized appendix (>64 KiB) to a 0600 temp file cleaned up after run", async () => {
		const seenSmall: string[][] = [];
		await runOmpPrint({
			task: "hi",
			cwd: tmpdir(),
			systemPromptAppendix: "SMALL-FLOORS",
			ompBin: "/bin/omp-fake",
			run: async (cmd) => {
				seenSmall.push(cmd);
				return { code: 0, stdout: "ok", stderr: "", timedOut: false };
			},
		});
		const smallArg = seenSmall[0]?.[seenSmall[0].indexOf("--append-system-prompt") + 1] ?? "";
		expect(smallArg).toBe("SMALL-FLOORS");

		const big = `머리\n${"가".repeat(50_000)}\n꼬리`;
		expect(Buffer.byteLength(big)).toBeGreaterThan(OMP_PRINT_APPENDIX_ARGV_MAX_BYTES);
		expect(Buffer.byteLength(big)).toBeGreaterThan(128 * 1024);
		let capturedPath = "";
		let capturedText = "";
		let capturedMode = 0;
		await runOmpPrint({
			task: "hi",
			cwd: tmpdir(),
			systemPromptAppendix: big,
			ompBin: "/bin/omp-fake",
			run: async (cmd) => {
				capturedPath = cmd[cmd.indexOf("--append-system-prompt") + 1] ?? "";
				capturedText = readFileSync(capturedPath, "utf8");
				capturedMode = statSync(capturedPath).mode & 0o777;
				return { code: 0, stdout: "ok", stderr: "", timedOut: false };
			},
		});
		expect(isAbsolute(capturedPath)).toBe(true);
		expect(capturedText).toBe(big);
		expect(capturedMode).toBe(0o600);
		expect(existsSync(capturedPath)).toBe(false);
	});
});

describe("checkOmpPromptFileSupport", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const makeBin = (body: string): string => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-omp-help-"));
		dirs.push(dir);
		const bin = join(dir, "omp");
		writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return bin;
	};

	test("detects supported, unsupported, and unknown --append-system-prompt file support", async () => {
		const supported = makeBin(
			"echo '  --append-system-prompt=<value>  Append text or file contents to the system prompt'",
		);
		const unsupported = makeBin("echo '  --append-system-prompt=<value>  Append text to the system prompt'");
		const stub = makeBin("echo 'omp/0.0.0-stub'");
		expect(await checkOmpPromptFileSupport(supported)).toBe("supported");
		expect(await checkOmpPromptFileSupport(unsupported)).toBe("unsupported");
		expect(await checkOmpPromptFileSupport(stub)).toBe("unknown");
	});
});
