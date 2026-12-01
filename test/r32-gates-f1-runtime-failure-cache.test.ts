import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOmpRuntime, checkOmpRuntimeSync } from "../src/omp/runtime-check";
import { isTransientSpawnError } from "../src/omp/runtime-problem";
import { collectGates } from "../src/ops/gates";

const root = mkdtempSync(join(tmpdir(), "jabbu-r32-gates-f1-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An omp stand-in that counts its own spawns in a side file before running `body`. */
function countingScript(name: string, body: string): { exe: string; counter: string } {
	const counter = join(root, `${name}.count`);
	writeFileSync(counter, "");
	const exe = join(root, name);
	writeFileSync(exe, `#!/bin/sh\necho x >> ${counter}\n${body}`);
	chmodSync(exe, 0o755);
	return { exe, counter };
}

const spawns = (counter: string): number => readFileSync(counter, "utf8").split("\n").filter(Boolean).length;

describe("r32 gates F1: failed omp runtime verdicts are remembered like good ones", () => {
	test("checkOmpRuntimeSync: a hanging omp is spawned once; later calls return the remembered timeout", () => {
		const { exe, counter } = countingScript("hang-sync", "trap '' TERM\n(sleep 20) &\nsleep 20\n");
		const first = checkOmpRuntimeSync(exe, {}, 300);
		expect(first?.detail).toContain("error=timeout");
		expect(checkOmpRuntimeSync(exe, {}, 300)).toEqual(first);
		expect(spawns(counter)).toBe(1);
	});

	test("checkOmpRuntimeSync: an unrecognised version is spawned once; fixing the binary re-probes it", () => {
		const { exe, counter } = countingScript("bad-sync", 'echo "not-omp 1.0"\n');
		const first = checkOmpRuntimeSync(exe, {}, 1000);
		expect(first?.detail).toContain("version=unrecognized");
		expect(checkOmpRuntimeSync(exe, {}, 1000)).toEqual(first);
		expect(spawns(counter)).toBe(1);
		// Replacing the binary changes its identity (size), so the next call re-probes and succeeds.
		writeFileSync(exe, `#!/bin/sh\necho x >> ${counter}\necho omp/19.0.0\n`);
		expect(checkOmpRuntimeSync(exe, {}, 1000)).toBeUndefined();
		expect(spawns(counter)).toBe(2);
	});

	test("checkOmpRuntime: a timeout is remembered, and the sync path reuses the same memory", async () => {
		const { exe, counter } = countingScript("hang-async", "trap '' TERM\n(sleep 20) &\nsleep 20\n");
		const first = await checkOmpRuntime(exe, {}, 300);
		expect(first?.detail).toContain("error=timeout");
		expect(await checkOmpRuntime(exe, {}, 300)).toEqual(first);
		expect(checkOmpRuntimeSync(exe, {}, 300)).toEqual(first);
		expect(spawns(counter)).toBe(1);
	});

	test("checkOmpRuntime: an unrecognised version remembered by the sync path is reused by the async path", async () => {
		const { exe, counter } = countingScript("bad-async", 'echo "not-omp 1.0"\n');
		const first = checkOmpRuntimeSync(exe, {}, 1000);
		expect(first?.detail).toContain("version=unrecognized");
		expect(await checkOmpRuntime(exe, {}, 1000)).toEqual(first);
		expect(spawns(counter)).toBe(1);
	});

	test("collectGates: a broken omp keeps the omp_runtime gate open without re-spawning it", () => {
		const home = mkdtempSync(join(root, "home-"));
		const { exe, counter } = countingScript("bad-gate", 'echo "not-omp 1.0"\n');
		const now = Date.now();
		const first = collectGates({ homeDir: home, now, ompExecutable: exe }).find((g) => g.name === "omp_runtime");
		expect(first).toMatchObject({ state: "open" });
		expect(first?.detail).toContain("version=unrecognized");
		const second = collectGates({ homeDir: home, now, ompExecutable: exe }).find((g) => g.name === "omp_runtime");
		expect(second).toEqual(first);
		expect(spawns(counter)).toBe(1);
	});
});

describe("spawn failures are remembered like other verdicts, unless they may clear by themselves", () => {
	test("a spawn failure is remembered: the next check returns the same verdict instead of spawning again", async () => {
		// A directory passes the identity check (realpath, X_OK, stat) but cannot be run.
		const dir = mkdtempSync(join(root, "dir-"));
		const first = await checkOmpRuntime(dir);
		expect(first?.code).toBe("omp_executable_missing");
		expect(first?.detail).toMatch(/^error=EACCES /);
		expect(await checkOmpRuntime(dir)).toBe(first);
		expect(checkOmpRuntimeSync(dir)).toBe(first);
	});

	test("only an errno that may clear by itself is not a verdict to remember", () => {
		const spawnError = (code: string) => Object.assign(new Error("spawn failed"), { code });
		for (const code of ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"])
			expect(isTransientSpawnError(spawnError(code))).toBe(true);
		for (const code of ["ENOENT", "EACCES", "E2BIG"]) expect(isTransientSpawnError(spawnError(code))).toBe(false);
		expect(isTransientSpawnError(new Error("spawn failed"))).toBe(false);
	});
});
