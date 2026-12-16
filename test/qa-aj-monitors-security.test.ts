import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runScript } from "../src/monitors/script";
import { MonitorSpecError, resolveProcedureFile } from "../src/monitors/spec";
import { REDACTED } from "../src/redact";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";
import { writeExecScript } from "./helpers/write-exec-script";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const tempRoot = (prefix: string): string => trackedRealTempDir(dirs, prefix);

// Fake token shape assembled at runtime: ghp_ + 36 chars.
const FAKE_BODY = "T".repeat(36);
const FAKE_TOKEN = `ghp_${FAKE_BODY}`;
const BODY_FRAGMENT = "T".repeat(8);

describe("qa-aj: procedure files hard-linked to secrets", () => {
	test("hard links to secrets/ and config.json inside the workspace are refused; a normal file resolves", () => {
		const root = tempRoot("jabbu-qa-aj-proc-");
		const home = join(root, "home");
		const scriptsRoot = join(home, "scripts");
		const workspace = join(home, "workspace");
		for (const dir of [scriptsRoot, join(home, "secrets"), workspace]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(home, "secrets", "secret.txt"), "secret-marker");
		writeFileSync(join(home, "config.json"), "{}");
		linkSync(join(home, "secrets", "secret.txt"), join(workspace, "proc.md"));
		linkSync(join(home, "config.json"), join(workspace, "proc2.md"));
		writeFileSync(join(workspace, "ok.md"), "fine");

		expect(resolveProcedureFile("ok.md", workspace, scriptsRoot)).toBe(join(workspace, "ok.md"));
		expect(() => resolveProcedureFile("proc.md", workspace, scriptsRoot)).toThrow(MonitorSpecError);
		expect(() => resolveProcedureFile("proc2.md", workspace, scriptsRoot)).toThrow(MonitorSpecError);
	});
});

describe("qa-aj: runScript redacts before it cuts", () => {
	const run = async (body: string) => {
		const dir = tempRoot("jabbu-qa-aj-script-");
		const script = writeExecScript(dir, "check.sh", body);
		return runScript([script], { scriptsRoot: dir, cwd: dir });
	};
	const fill = (char: string, count: number): string => `head -c ${count} /dev/zero | tr '\\0' '${char}'`;

	test("a token that straddles the payload cap is masked, not cut in half", async () => {
		const result = await run(`#!/bin/sh\n${fill("a", 7990)}\nprintf '%s' '${FAKE_TOKEN}'\nprintf '\\n'\n`);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(REDACTED);
		expect(result.stdout).not.toContain(BODY_FRAGMENT);
		expect(result.stdout).not.toContain("ghp_");
	});

	test("the same token is masked before the head buffer overflow path cuts it", async () => {
		const result = await run(
			`#!/bin/sh\n${fill("a", 7950)}\nprintf '%s' '${FAKE_TOKEN}'\n${fill("b", 4 * 1024 * 1024 + 4096)}\nprintf '\\nfinal-line\\n'\n`,
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(REDACTED);
		expect(result.stdout).not.toContain(BODY_FRAGMENT);
		expect(result.stdout).not.toContain("ghp_");
		expect(result.stdout.length).toBeLessThanOrEqual(8000);
		expect(result.stdout).toContain("final-line");
	});

	test("a token that straddles the stderr tail boundary is masked", async () => {
		const result = await run(
			`#!/bin/sh\nprintf 'err ' >&2\nprintf '%s' '${FAKE_TOKEN}' >&2\n${fill("s", 1980)} >&2\nprintf '\\n' >&2\necho done\n`,
		);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe("done");
		expect(result.stderr).toContain(REDACTED);
		expect(result.stderr).not.toContain(BODY_FRAGMENT);
		expect(result.stderr).not.toContain("ghp_");
	});
});
