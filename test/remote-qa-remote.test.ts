// Remote QA exec stage (r72 F1+F6): omp's exit 255 must not read as an ssh failure, and a present-but-broken
// systemd-run must fall through to the direct run. The stub executes the real setup/exec scripts locally
// (fake `systemd-run`/`omp` on PATH, fake HOME), so the assertions cover the scripts `qa-remote.ts` builds.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig } from "../src/config-dispatch-hosts";
import { runQa } from "../src/lanes/qa";
import { attachRemoteQa } from "../src/lanes/qa-remote";
import { bootRuntime } from "../src/lanes/runtime";
import type { GitRunner } from "../src/lanes/verify";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { createRemoteProbeCache } from "../src/ops/remote-capacity";
import { commitIn, makeRepo } from "./helpers/git-fixtures";

const tmps: string[] = [];
const repos: string[] = [];
const tmpDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "r72-qa-remote-"));
	tmps.push(dir);
	return dir;
};

const GIB = 1024 ** 3;
const probeStdout = () =>
	[
		`MEM MemTotal: ${24 * 1024 * 1024}`,
		`MEM MemAvailable: ${20 * 1024 * 1024}`,
		"LOAD 0.25",
		"CPUS 4",
		`DISK ${80 * GIB} ${100 * GIB}`,
		"WORKERS 0",
		"SESSIONS 0",
	].join("\n");

const node3Host: DispatchHostConfig = {
	ssh: "node3",
	runtime: "ssh-omp",
	ompBin: "/home/u/.bun/bin/omp",
	workDir: "/home/u/work",
	memoryHigh: "6G",
	memoryMax: "8G",
	pool: { enabled: true, weight: 25, maxWorkers: 4, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
	repos: {},
};

function qaFixture(ompBin = "/home/u/.bun/bin/omp") {
	const dir = tmpDir();
	const repo = makeRepo(repos);
	const sha = commitIn(repo, "app.ts");
	const overlay = join(dir, "qa.omp.yml");
	writeFileSync(overlay, "modelRoles:\n  default: zai/qa\n");
	const policy = { minRisk: "L3", overlay, model: "zai/qa", timeoutMs: 30_000 };
	const subject = {
		id: "T-20261203-01",
		title: "원격 QA 테스트",
		brief: "동작 검증",
		acceptance: [{ id: "AC-1", text: "테스트 통과" }],
		sha,
		baseBranch: "main",
		repo,
		worktree: repo,
		claim: undefined,
		checks: [],
	};
	const hosts: Record<string, DispatchHostConfig> = {
		node3: { ...node3Host, ompBin, repos: { [repo]: "/remote/node3/repo" } },
	};
	return { dir, repo, sha, policy, subject, hosts };
}

function gitRunner(sha: string): GitRunner {
	return async (args) => {
		if (args.includes("push")) return { code: 0, stdout: "", stderr: "" };
		if (args.includes("rev-parse")) return { code: 0, stdout: `${sha}\n`, stderr: "" };
		return { code: 0, stdout: "", stderr: "" };
	};
}

/** Fake `systemd-run` that runs its payload (flags up to `--` are dropped). */
const passthroughSystemdRun = [
	"#!/bin/sh",
	'while [ $# -gt 0 ]; do case "$1" in --) shift; exec "$@";; *) shift;; esac; done',
	"exit 1",
	"",
].join("\n");

/** Runs the ssh scripts the QA sends against a fake host: the setup script's `run-qa.sh` payload is materialised
 * under a fake HOME and the exec script is really executed with bash, so the runner/exec scripts are the code
 * under test — only the ssh transport and the remote git are stubbed. */
function fakeHostRun(input: { home: string; bin: string; sha: string; onLocal: () => void }): ProcessRunner {
	const { home, bin, sha } = input;
	const unquote = (script: string) => (script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script);
	return async (cmd, opts) => {
		if (cmd[0] !== "ssh") {
			input.onLocal();
			return { code: 0, stdout: '{"verdict":"PASS","findings":["fallback local"]}', stderr: "", timedOut: false };
		}
		const raw = unquote(cmd.at(-1) ?? "");
		if (raw.includes("/proc/meminfo")) return { code: 0, stdout: probeStdout(), stderr: "", timedOut: false };
		if (raw.includes("worktree add")) {
			const runKey = /QA_DIR="\$HOME\/\.jabbu-qa\/([^"]+)"/.exec(raw)?.[1] ?? "";
			const qaDir = join(home, ".jabbu-qa", runKey);
			mkdirSync(join(qaDir, "copy"), { recursive: true });
			const payload = /'([A-Za-z0-9+/=]+)' \| base64 -d > "\$QA_DIR\/run-qa\.sh"/.exec(raw)?.[1] ?? "";
			writeFileSync(join(qaDir, "run-qa.sh"), Buffer.from(payload, "base64"), { mode: 0o700 });
			writeFileSync(join(qaDir, "appendix.txt"), "");
			return {
				code: 0,
				stdout: `JABBU_QA_HEAD=${sha}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
				stderr: "",
				timedOut: false,
			};
		}
		if (raw.includes("systemd-run")) {
			const res = spawnSync("bash", ["-lc", raw], {
				encoding: "utf8",
				input: opts.stdin,
				env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` },
			});
			return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "", timedOut: false };
		}
		return { code: 0, stdout: "", stderr: "", timedOut: false };
	};
}

function fakeBin(ompScript: string, systemdRunScript: string): { bin: string; home: string; ompBin: string } {
	const dir = tmpDir();
	const bin = join(dir, "bin");
	const home = join(dir, "home");
	const ompBin = join(home, ".bun", "bin", "omp");
	mkdirSync(bin, { recursive: true });
	mkdirSync(home, { recursive: true });
	mkdirSync(join(home, ".bun", "bin"), { recursive: true });
	writeFileSync(ompBin, ompScript, { mode: 0o755 });
	writeFileSync(join(bin, "systemd-run"), systemdRunScript, { mode: 0o755 });
	return { bin, home, ompBin };
}

function runRemote(input: {
	dir: string;
	sha: string;
	policy: { minRisk: string; overlay: string; model: string; timeoutMs: number };
	subject: Record<string, unknown>;
	hosts: Record<string, DispatchHostConfig>;
	run: ProcessRunner;
	qaFallbackLocal: boolean;
}) {
	const deps = attachRemoteQa(
		{
			ompBin: "/bin/omp-local",
			ompProfile: "qa-prof",
			systemPromptAppendix: "FLOORS",
			worktreesDir: join(input.dir, "qa-worktrees"),
			overlaysDir: join(input.dir, "reviews"),
			now: () => 1_700_000_000_000,
			git: gitRunner(input.sha),
			run: input.run,
		},
		{
			dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: input.qaFallbackLocal }) as DispatchPoolConfig,
			dispatchHosts: () => input.hosts,
			probeCache: createRemoteProbeCache(),
		},
	);
	return runQa({ subject: input.subject, policy: input.policy } as never, deps as never);
}

beforeEach(async () => {
	await bootRuntime({
		omp: "omp 19.4.1",
		sourceDir: "/nonexistent",
		git: async () => ({ code: 1, stdout: "", stderr: "" }),
	});
});

afterEach(() => {
	for (const dir of [...tmps.splice(0), ...repos.splice(0)]) rmSync(dir, { recursive: true, force: true });
});

describe("remote QA exec: omp exit 255 is remapped, not read as an ssh failure (r72 F1)", () => {
	test("with qaFallbackLocal: omp 255 does NOT run the QA a second time locally", async () => {
		const { bin, home, ompBin } = fakeBin(
			"#!/bin/sh\necho 'omp: provider unavailable (exit 255)' >&2\nexit 255\n",
			passthroughSystemdRun,
		);
		const { dir, sha, policy, subject, hosts } = qaFixture(ompBin);
		let localRuns = 0;
		const res = await runRemote({
			dir,
			sha,
			policy,
			subject: subject as unknown as Record<string, unknown>,
			hosts,
			run: fakeHostRun({
				home,
				bin,
				sha,
				onLocal: () => {
					localRuns += 1;
				},
			}),
			qaFallbackLocal: true,
		});
		expect(localRuns).toBe(0);
		expect(res.verdict).toBe("inconclusive");
		expect((res as { reason?: string }).reason).toContain("254");
		expect((res as { reason?: string }).reason).not.toContain("SSH 실패");
	});

	test("without fallback: omp 255 is reported as exit 254, not an SSH failure", async () => {
		const { bin, home, ompBin } = fakeBin(
			"#!/bin/sh\necho 'omp: provider unavailable (exit 255)' >&2\nexit 255\n",
			passthroughSystemdRun,
		);
		const { dir, sha, policy, subject, hosts } = qaFixture(ompBin);
		const res = await runRemote({
			dir,
			sha,
			policy,
			subject: subject as unknown as Record<string, unknown>,
			hosts,
			run: fakeHostRun({ home, bin, sha, onLocal: () => {} }),
			qaFallbackLocal: false,
		});
		expect(res.verdict).toBe("inconclusive");
		expect((res as { reason?: string }).reason).toContain("254");
		expect((res as { reason?: string }).reason).not.toContain("SSH 실패");
	});
});

describe("remote QA exec: a failing systemd-run falls through to the direct run (r72 F6)", () => {
	test("present-but-broken systemd-run still runs the QA directly", async () => {
		const marker = join(tmpDir(), "ran-directly");
		const { bin, home, ompBin } = fakeBin(
			`#!/bin/sh\ntouch "${marker}"\necho '{"verdict":"PASS","findings":[]}'\nexit 0\n`,
			"#!/bin/sh\necho 'Failed to connect to bus' >&2\nexit 1\n",
		);
		const { dir, sha, policy, subject, hosts } = qaFixture(ompBin);
		const res = await runRemote({
			dir,
			sha,
			policy,
			subject: subject as unknown as Record<string, unknown>,
			hosts,
			run: fakeHostRun({ home, bin, sha, onLocal: () => {} }),
			qaFallbackLocal: false,
		});
		expect(existsSync(marker)).toBe(true);
		expect(res.verdict).toBe("PASS");
	});
});
