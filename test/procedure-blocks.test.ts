import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fsSync from "node:fs";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildProcedureBlocks } from "../src/monitors/procedure-blocks";
import { MonitorSpecError, resolveProcedureFile } from "../src/monitors/spec";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-proc-blocks-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const roots = (): { workspaceDir: string; scriptsRoot: string } => ({
	workspaceDir: dir,
	scriptsRoot: join(dir, "scripts"),
});

/**
 * Runs `buildProcedureBlocks` with `statSync` reporting a stale size for the procedure file: the size it
 * had before a concurrent writer grew it (`stale` < real) or shrank it (`stale` > real). Every other
 * `statSync` call — including `resolveProcedureFile`'s `isFile` check — goes to the real one.
 */
async function withStaleSize(stale: number, run: () => string): Promise<string> {
	const originalFs = { ...fsSync };
	await mock.module("node:fs", () => ({
		...originalFs,
		statSync: ((path: string) => {
			if (basename(String(path)) === "proc.md")
				return { size: stale, isFile: () => true } as unknown as ReturnType<typeof fsSync.statSync>;
			return originalFs.statSync(path);
		}) as typeof fsSync.statSync,
	}));
	try {
		return run();
	} finally {
		await mock.module("node:fs", () => originalFs);
	}
}

describe("buildProcedureBlocks", () => {
	test("reads a procedure file whole with no marker", () => {
		writeFileSync(join(dir, "proc.md"), "step one\nstep two\n");
		const block = buildProcedureBlocks(["proc.md"], roots());
		expect(block).toContain("[절차 파일 proc.md]\nstep one\nstep two\n");
		expect(block).not.toContain("잘림");
	});

	test("r70 F5: a file that grows between stat and read is truncated with a marker", async () => {
		writeFileSync(join(dir, "proc.md"), "0123456789");
		const block = await withStaleSize(5, () => buildProcedureBlocks(["proc.md"], roots()));
		expect(block).toContain("01234");
		expect(block).not.toContain("56789");
		expect(block).toContain("잘림: 파일 10바이트 중 5바이트만 포함");
	});

	test("r70 F5 (R8 twin): a file that shrinks between stat and read gets no spurious marker", async () => {
		writeFileSync(join(dir, "proc.md"), "01234");
		const block = await withStaleSize(10, () => buildProcedureBlocks(["proc.md"], roots()));
		expect(block).toContain("01234");
		expect(block).not.toContain("잘림");
	});
});

describe("procedure files hard-linked to secrets", () => {
	test("hard links to secrets/ and config.json inside the workspace are refused; a normal file resolves", () => {
		const home = join(dir, "home");
		const scriptsRoot = join(home, "scripts");
		const workspace = join(home, "workspace");
		for (const sub of [scriptsRoot, join(home, "secrets"), workspace]) mkdirSync(sub, { recursive: true });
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
