// r30 F6: the five timeout kills signal the whole tree (killTree), so a descendant that left the leader's
// process group (setsid) dies with the probe instead of surviving as an orphan. One live test per site where
// the call shape allows it; checkOmpRuntimeSync is covered by code inspection plus the shared killGroup change
// (spawnSync returns only after the timeout, so its killGroup call cannot be driven the same way).
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOmpModels } from "../src/daemon/doctor-omp";
import { checkOmpRuntime } from "../src/omp/runtime-check";
import { readVersion } from "../src/ops/read-version";
import { runGit } from "../src/turn/turn-heads";

/** A stand-in executable that leaves its process group (setsid) and then sleeps, recording the sleeper's pid. */
function leaverScript(dir: string, name: string): { script: string; pidFile: string } {
	const pidFile = join(dir, `${name}.pid`);
	const script = join(dir, name);
	writeFileSync(script, `#!/bin/sh\nsetsid sleep 30 & echo $! > '${pidFile}'\nsleep 30\n`);
	chmodSync(script, 0o755);
	return { script, pidFile };
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** The sleeper's pid once the script has started it; a leftover is killed so a failing test leaves no orphan. */
function sleeperOf(pidFile: string): number {
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	expect(pid).toBeGreaterThan(0);
	return pid;
}

async function expectSleeperDead(pidFile: string): Promise<void> {
	const pid = sleeperOf(pidFile);
	const deadline = Date.now() + 4_000;
	while (alive(pid) && Date.now() < deadline) {
		await Bun.sleep(50); // sleep-ok: bounded poll for the sleeper's death (reaping), not a fixed wait
	}
	try {
		expect(alive(pid)).toBe(false);
	} finally {
		if (alive(pid)) process.kill(pid, "SIGKILL");
	}
}

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("r30 F6: a setsid descendant dies with the timed-out probe", () => {
	test("readVersion: `unknown` promptly, and the setsid sleeper is dead", async () => {
		const dir = tempDir("jabbu-r30-f6-read-version-");
		try {
			const { script, pidFile } = leaverScript(dir, "leaver");
			const started = performance.now();
			expect(await readVersion([script], 200)).toBe("unknown");
			expect(performance.now() - started).toBeLessThan(2_000);
			await expectSleeperDead(pidFile);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("listOmpModels: a timeout failure promptly, and the setsid sleeper is dead", async () => {
		const dir = tempDir("jabbu-r30-f6-doctor-omp-");
		try {
			const { script, pidFile } = leaverScript(dir, "fake-omp");
			const started = performance.now();
			expect(await listOmpModels(script, 200)).toBe("timeout after 0.2s");
			expect(performance.now() - started).toBeLessThan(2_000);
			await expectSleeperDead(pidFile);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("checkOmpRuntime: a timeout problem promptly, and the setsid sleeper is dead", async () => {
		const dir = tempDir("jabbu-r30-f6-runtime-check-");
		try {
			const { script, pidFile } = leaverScript(dir, "fake-omp");
			const started = performance.now();
			const problem = await checkOmpRuntime(script, {}, 200);
			expect(problem?.code).toBe("omp_executable_missing");
			expect(problem?.detail).toContain("error=timeout");
			expect(performance.now() - started).toBeLessThan(2_000);
			await expectSleeperDead(pidFile);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runGit: code 124 promptly, and the setsid sleeper is dead", async () => {
		const dir = tempDir("jabbu-r30-f6-turn-heads-");
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const { pidFile } = leaverScript(bin, "git");
		const savedPath = process.env.PATH;
		try {
			process.env.PATH = `${bin}:${savedPath ?? ""}`;
			const started = performance.now();
			const outcome = await runGit(dir, ["rev-parse", "HEAD"], { timeoutMs: 200 });
			expect(outcome.code).toBe(124);
			expect(performance.now() - started).toBeLessThan(2_000);
			await expectSleeperDead(pidFile);
		} finally {
			if (savedPath === undefined) delete process.env.PATH;
			else process.env.PATH = savedPath;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
