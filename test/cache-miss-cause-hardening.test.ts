import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childRestartCause, recordSpawnPrompt, SPAWN_PROMPT_FILE, spawnSnapshot } from "../src/turn/cache-miss-cause";

const repoRoot = join(import.meta.dir, "..");
let dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "cache-miss-"));
	dirs.push(dir);
	return dir;
}

describe("spawn prompt hash file hardening", () => {
	test("a symlink is not read and is replaced, leaving its target alone", () => {
		const dir = tmp();
		const outside = join(tmp(), "target");
		writeFileSync(outside, "aaa\nbbb\n");
		symlinkSync(outside, join(dir, SPAWN_PROMPT_FILE));
		expect(childRestartCause(spawnSnapshot(dir, undefined)).jabbu_prompt_changed).toBe("unknown");
		recordSpawnPrompt(dir, "new prompt");
		expect(lstatSync(join(dir, SPAWN_PROMPT_FILE)).isFile()).toBe(true);
		expect(readFileSync(outside, "utf8")).toBe("aaa\nbbb\n");
		expect(readFileSync(join(dir, SPAWN_PROMPT_FILE), "utf8")).not.toContain("aaa");
	});

	test("two records give true then false", () => {
		const dir = tmp();
		recordSpawnPrompt(dir, "one");
		recordSpawnPrompt(dir, "two");
		expect(childRestartCause(spawnSnapshot(dir, undefined)).jabbu_prompt_changed).toBe("true");
		recordSpawnPrompt(dir, "two");
		expect(childRestartCause(spawnSnapshot(dir, undefined)).jabbu_prompt_changed).toBe("false");
	});

	test("an oversize hash file is ignored", () => {
		const dir = tmp();
		writeFileSync(join(dir, SPAWN_PROMPT_FILE), `${"a".repeat(8192)}\n`);
		expect(childRestartCause(spawnSnapshot(dir, undefined)).jabbu_prompt_changed).toBe("unknown");
	});

	test("a FIFO at the hash path neither blocks nor survives a record", () => {
		const dir = tmp();
		expect(Bun.spawnSync(["mkfifo", join(dir, SPAWN_PROMPT_FILE)]).exitCode).toBe(0);
		const script = `import { childRestartCause, recordSpawnPrompt, spawnSnapshot } from "./src/turn/cache-miss-cause";
const dir = ${JSON.stringify(dir)};
const before = childRestartCause(spawnSnapshot(dir, undefined)).jabbu_prompt_changed;
recordSpawnPrompt(dir, "p");
console.log(JSON.stringify({ before, after: childRestartCause(spawnSnapshot(dir, undefined)).jabbu_prompt_changed }));`;
		const run = Bun.spawnSync(["timeout", "5", "bun", "-e", script], { cwd: repoRoot });
		expect(run.exitCode).toBe(0);
		expect(JSON.parse(run.stdout.toString())).toEqual({ before: "unknown", after: "unknown" });
		expect(lstatSync(join(dir, SPAWN_PROMPT_FILE)).isFile()).toBe(true);
	});
});
