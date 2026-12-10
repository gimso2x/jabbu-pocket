import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig } from "../src/config-dispatch-hosts";
import { reviewerDeps } from "../src/daemon/daemon-reviewer";
import { dispatchNewTaskSpec, type NewTaskSpecDispatchInput } from "../src/dispatch/remote-dispatch";
import { referencesLocalWorkspace, runSimpleWithOffload } from "../src/dispatch/simple-remote";
import { buildDispatchTool } from "../src/dispatch/tool";
import { type LaneQaDeps, qaDepsOf, runQa } from "../src/lanes/qa";
import { attachRemoteQa } from "../src/lanes/qa-remote";
import { sweepStaleRemoteQa } from "../src/lanes/qa-remote-sweep";
import { type GateSubject, REVIEW_OVERLAY_YAML } from "../src/lanes/review";
import { bootRuntime, currentRuntime, overlayHash, receiptStale } from "../src/lanes/runtime";
import type { GitRunner } from "../src/lanes/verify";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { createRemoteProbeCache } from "../src/ops/remote-capacity";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { pickTaskHost } from "../src/tasks/host-picker";
import { syncLocalBaseToRemote } from "../src/tasks/remote-base-sync";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";

const tmps: string[] = [];
const repos: string[] = [];
const homes: TestHome[] = [];
const tmpDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-m3-test-"));
	tmps.push(dir);
	return dir;
};

const GIB = 1024 ** 3;
const probeStdout = (opts: { freeMemGiB?: number; workers?: number; freeDiskGiB?: number } = {}) => {
	const freeMemKb = Math.round((opts.freeMemGiB ?? 20) * 1024 * 1024);
	const totalMemKb = 24 * 1024 * 1024;
	const freeDiskBytes = Math.round((opts.freeDiskGiB ?? 80) * GIB);
	const totalDiskBytes = 100 * GIB;
	return [
		`MEM MemTotal: ${totalMemKb}`,
		`MEM MemAvailable: ${freeMemKb}`,
		"LOAD 0.25",
		"CPUS 4",
		`DISK ${freeDiskBytes} ${totalDiskBytes}`,
		`WORKERS ${opts.workers ?? 0}`,
	].join("\n");
};

const node2Host: DispatchHostConfig = {
	ssh: "node2",
	runtime: "ssh-omp",
	ompBin: "/home/u/.bun/bin/omp",
	workDir: "/home/u/work",
	memoryHigh: "4G",
	memoryMax: "6G",
	pool: { enabled: true, weight: 10, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
	repos: {},
};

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

beforeEach(async () => {
	await bootRuntime({
		omp: "omp 19.4.1",
		sourceDir: "/nonexistent",
		git: async () => ({ code: 1, stdout: "", stderr: "" }),
	});
});

afterEach(() => {
	for (const h of homes.splice(0)) h.remove();
	for (const dir of [...tmps.splice(0), ...repos.splice(0)]) rmSync(dir, { recursive: true, force: true });
});

function qaFixture(hostRepos: Record<string, Record<string, string>> = {}) {
	const dir = tmpDir();
	const repo = makeRepo(repos);
	const sha = commitIn(repo, "app.ts");
	const overlay = join(dir, "qa.omp.yml");
	writeFileSync(overlay, "modelRoles:\n  default: zai/qa\n");
	const policy: AutoLandPolicy["qa"] & {} = {
		minRisk: "L3",
		overlay,
		model: "zai/qa",
		timeoutMs: 30_000,
	};
	const subject: GateSubject = {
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
		node2: { ...node2Host, repos: { [repo]: "/remote/node2/repo", ...(hostRepos.node2 ?? {}) } },
		node3: { ...node3Host, repos: { [repo]: "/remote/node3/repo", ...(hostRepos.node3 ?? {}) } },
	};
	return { dir, repo, sha, overlay, policy, subject, hosts };
}

describe("M3-A: remote QA offload (runRemoteQa / runQa)", () => {
	test("runs local QA with 0 SSH calls when qaOffload is unset or false", async () => {
		const { dir, policy, subject, hosts } = qaFixture();
		const sshCalls: string[][] = [];
		const localCalls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") sshCalls.push(cmd);
			else localCalls.push(cmd);
			return { code: 0, stdout: '{"verdict":"PASS","findings":["local ok"]}', stderr: "", timedOut: false };
		};
		let pool: DispatchPoolConfig | undefined = { qaOffload: false };
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				run,
			},
			{ dispatchPool: () => pool, dispatchHosts: () => hosts, probeCache: createRemoteProbeCache() },
		);
		const off = await runQa({ subject, policy }, deps);
		expect(off.verdict).toBe("PASS");
		expect(off.findings).toEqual(["local ok"]);
		expect(sshCalls).toEqual([]);
		expect(localCalls.length).toBe(1);

		pool = undefined;
		const unset = await runQa({ subject, policy }, deps);
		expect(unset.verdict).toBe("PASS");
		expect(sshCalls).toEqual([]);
	});

	test("offloads QA to highest-scored remote host, validates receiptRuntime, and cleans up on PASS/FAIL/timeout/abort/HEAD-mismatch", async () => {
		const { dir, repo, sha, policy, subject, hosts } = qaFixture();
		const pushCalls: string[][] = [];
		const sshScripts: Array<{ host: string; script: string; stdin?: string }> = [];
		let mode: "PASS" | "FAIL" | "TIMEOUT" | "ABORT" | "ABORT_AFTER_PUSH" | "BAD_HEAD" = "PASS";
		const abortCtrl = new AbortController();
		let pushAbort: AbortController | undefined;

		const gitRunner: GitRunner = async (args) => {
			if (args.includes("push")) {
				pushCalls.push(args);
				pushAbort?.abort();
				return { code: 0, stdout: "", stderr: "" };
			}
			if (args[2] === "rev-parse" && args[3] === "--verify") {
				return { code: 0, stdout: `${sha}\n`, stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		};

		const run: ProcessRunner = async (cmd, opts) => {
			const target = cmd[cmd.indexOf("--") + 1] ?? "";
			const script = cmd.at(-1) ?? "";
			const rawScript = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
			if (rawScript.includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			}
			sshScripts.push({
				host: target,
				script: rawScript,
				...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
			});
			if (rawScript.includes("worktree add")) {
				const head = mode === "BAD_HEAD" ? "b".repeat(40) : sha;
				return {
					code: 0,
					stdout: `HEAD is now at ${head.slice(0, 7)} commit\nJABBU_QA_HEAD=${head}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
					stderr: "",
					timedOut: false,
				};
			}
			if (rawScript.includes("systemd-run")) {
				if (mode === "TIMEOUT") return { code: null, stdout: "", stderr: "", timedOut: true };
				if (mode === "ABORT") {
					abortCtrl.abort();
					return { code: null, stdout: "", stderr: "", timedOut: false };
				}
				if (mode === "FAIL") {
					return { code: 0, stdout: '{"verdict":"FAIL","findings":["bun test failed"]}', stderr: "", timedOut: false };
				}
				return { code: 0, stdout: '{"verdict":"PASS","findings":["remote ok"]}', stderr: "", timedOut: false };
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};

		const cache = createRemoteProbeCache();
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-local",
				ompProfile: "qa-prof",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				git: gitRunner,
				run,
			},
			{
				dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: false }),
				dispatchHosts: () => hosts,
				probeCache: cache,
			},
		);

		const passRes = await runQa({ subject, policy }, deps);
		expect(passRes.reason).toBeUndefined();
		expect(passRes.verdict).toBe("PASS");
		expect(passRes.findings).toEqual(["remote ok"]);
		expect(pushCalls).toHaveLength(1);
		expect(pushCalls[0]).toContain(`node3:/remote/node3/repo`);
		expect(pushCalls[0]?.some((arg) => arg.startsWith(`+${sha}:refs/jabbu/qa/`))).toBe(true);

		const setupCall = sshScripts.find((s) => s.script.includes("worktree add --quiet --detach"));
		expect(setupCall?.host).toBe("node3");
		expect(setupCall?.script).toContain("node_modules");
		expect(setupCall?.script).toContain("isolation.omp.yml");
		expect(setupCall?.script).toContain("policy.omp.yml");
		expect(setupCall?.script).toContain("appendix.txt");
		expect(setupCall?.script).toContain("run-qa.sh");

		const execCall = sshScripts.find((s) => s.script.includes("systemd-run"));
		expect(execCall?.host).toBe("node3");
		expect(execCall?.script).toContain("--unit=");
		expect(execCall?.script).toContain("jabbu-w-qa-");
		expect(execCall?.script).toContain("MemoryMax=8G");
		expect(execCall?.stdin).toContain("클레임 커밋");
		expect(execCall?.stdin).toContain("/home/u/.jabbu-qa/copy");

		const cleanupCall = sshScripts.find(
			(s) => s.script.includes("update-ref -d") && s.script.includes("systemctl --user stop"),
		);
		expect(cleanupCall?.script).toContain("systemctl --user stop");
		expect(cleanupCall?.script).toContain("worktree remove --force");
		expect(cleanupCall?.script).toContain("worktree prune");

		expect(
			receiptStale("qa", passRes, currentRuntime(), {
				model: policy.model,
				overlay: overlayHash(REVIEW_OVERLAY_YAML, "modelRoles:\n  default: zai/qa\n"),
				gateSourceChanged: false,
			}),
		).toBeUndefined();

		for (const nextMode of ["FAIL", "TIMEOUT", "ABORT", "ABORT_AFTER_PUSH", "BAD_HEAD"] as const) {
			mode = nextMode;
			sshScripts.length = 0;
			const pushesBefore = pushCalls.length;
			// The push itself aborts this controller, so the run is cut off after the push landed but before
			// the try whose `finally` cleans up — the pushed ref must still be dropped (r70 F4).
			const signalCtrl = nextMode === "ABORT_AFTER_PUSH" ? new AbortController() : undefined;
			pushAbort = signalCtrl;
			const r = await runQa(
				{
					subject,
					policy,
					...(nextMode === "ABORT"
						? { signal: abortCtrl.signal }
						: signalCtrl === undefined
							? {}
							: { signal: signalCtrl.signal }),
				},
				deps,
			);
			if (nextMode === "FAIL") expect(r.verdict).toBe("FAIL");
			else expect(r.verdict).toBe("inconclusive");
			if (nextMode === "TIMEOUT") expect(r.reason).toBe("시간 초과");
			if (nextMode === "ABORT") expect(r.reason).toBe("중단됨");
			if (nextMode === "ABORT_AFTER_PUSH") {
				expect(r.reason).toBe("중단됨");
				expect(pushCalls).toHaveLength(pushesBefore + 1);
			}
			if (nextMode === "BAD_HEAD") expect(r.reason).toContain("클레임 커밋이 아님");
			expect(sshScripts.some((s) => s.script.includes("update-ref -d"))).toBe(true);
		}
		expect(repo.length).toBeGreaterThan(0);
	});

	test("a failed cleanup logs the leaked dir + ref, and the next QA on the host sweeps stale dirs (r69 F2)", async () => {
		const { dir, repo, sha, policy, subject, hosts } = qaFixture();
		const sshScripts: Array<{ host: string; script: string }> = [];
		const warns: Array<{ event: string; fields: Record<string, unknown> }> = [];
		const infos: Array<{ event: string; fields: Record<string, unknown> }> = [];
		let cleanupFails = true;
		let sweepFails = false;

		const gitRunner: GitRunner = async (args) => {
			if (args.includes("push")) return { code: 0, stdout: "", stderr: "" };
			if (args[2] === "rev-parse" && args[3] === "--verify") return { code: 0, stdout: `${sha}\n`, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const run: ProcessRunner = async (cmd) => {
			const target = cmd[cmd.indexOf("--") + 1] ?? "";
			const script = cmd.at(-1) ?? "";
			const rawScript = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
			if (rawScript.includes("/proc/meminfo"))
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			sshScripts.push({ host: target, script: rawScript });
			if (rawScript.includes("mmin +")) {
				if (sweepFails) throw new Error("ssh: sweep lost");
				return { code: 0, stdout: "SWEPT stale-1\nSWEPT-REF stale-2\n", stderr: "", timedOut: false };
			}
			if (rawScript.includes("worktree add --quiet --detach"))
				return {
					code: 0,
					stdout: `JABBU_QA_HEAD=${sha}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
					stderr: "",
					timedOut: false,
				};
			if (rawScript.includes("systemd-run"))
				return { code: 0, stdout: '{"verdict":"PASS","findings":["remote ok"]}', stderr: "", timedOut: false };
			if (rawScript.includes("update-ref -d")) {
				if (cleanupFails) throw new Error("ssh: cleanup lost");
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-local",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				git: gitRunner,
				run,
				log: {
					warn: (event: string, fields?: Record<string, unknown>) => warns.push({ event, fields: fields ?? {} }),
					info: (event: string, fields?: Record<string, unknown>) => infos.push({ event, fields: fields ?? {} }),
				},
			},
			{
				dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: false }),
				dispatchHosts: () => hosts,
				probeCache: createRemoteProbeCache(),
			},
		);

		// Run 1: the QA passes but its cleanup ssh fails — the leak is logged with the dir + ref, and the sweep
		// that ran first on the same host already reported the stale entries it found.
		const first = await runQa({ subject, policy }, deps);
		expect(first.verdict).toBe("PASS");
		const failed = warns.find((w) => w.event === "lane_qa_remote_cleanup_failed");
		expect(failed?.fields.host).toBe("node3");
		const qaDir = String(failed?.fields.qaDir ?? "");
		const remoteRef = String(failed?.fields.remoteRef ?? "");
		expect(qaDir).toMatch(/^~\/\.jabbu-qa\/.+/);
		expect(remoteRef).toBe(`refs/jabbu/qa/${qaDir.slice("~/.jabbu-qa/".length)}`);
		const swept = infos.find((i) => i.event === "lane_qa_remote_swept");
		expect(swept?.fields).toMatchObject({ host: "node3", dirs: ["stale-1"], refs: ["stale-2"] });
		const sweepIdx = sshScripts.findIndex((s) => s.script.includes("mmin +"));
		const setupIdx = sshScripts.findIndex((s) => s.script.includes("worktree add --quiet --detach"));
		expect(sweepIdx).toBeGreaterThanOrEqual(0);
		expect(sweepIdx).toBeLessThan(setupIdx);
		expect(sshScripts[sweepIdx]?.script).toContain('QA_ROOT="$HOME/.jabbu-qa"');
		expect(sshScripts[sweepIdx]?.script).toContain('find "$QA_ROOT"');
		expect(sshScripts[sweepIdx]?.script).toContain("for-each-ref");
		expect(sshScripts[sweepIdx]?.script).toContain("refs/jabbu/base/");
		expect(sshScripts[sweepIdx]?.script).toContain("worktree prune");

		// Run 2: the sweep itself fails — the QA still passes and the failure is logged, not thrown.
		warns.length = 0;
		infos.length = 0;
		sshScripts.length = 0;
		cleanupFails = false;
		sweepFails = true;
		const second = await runQa({ subject, policy }, deps);
		expect(second.verdict).toBe("PASS");
		expect(warns.some((w) => w.event === "lane_qa_remote_sweep_failed")).toBe(true);
		expect(infos.some((i) => i.event === "lane_qa_remote_swept")).toBe(false);
		expect(warns.some((w) => w.event === "lane_qa_remote_cleanup_failed")).toBe(false);
		expect(repo.length).toBeGreaterThan(0);
	});

	test("retries the remote QA cleanup once when the first ssh call fails (r71 F5)", async () => {
		const { dir, sha, policy, subject, hosts } = qaFixture();
		let cleanupAttempts = 0;
		const warns: string[] = [];
		const unquote = (word: string): string =>
			word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
		const run: ProcessRunner = async (cmd) => {
			const rawScript = unquote(cmd.at(-1) ?? "");
			if (rawScript.includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			}
			// The pre-run sweep also runs an ssh call (it contains `update-ref -d` too): it succeeds and
			// is not a cleanup attempt.
			if (rawScript.includes("mmin +")) {
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			}
			if (rawScript.includes("worktree add")) {
				return {
					code: 0,
					stdout: `JABBU_QA_HEAD=${sha}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
					stderr: "",
					timedOut: false,
				};
			}
			if (rawScript.includes("systemd-run")) {
				return { code: 0, stdout: '{"verdict":"PASS","findings":["remote ok"]}', stderr: "", timedOut: false };
			}
			if (rawScript.includes("update-ref -d")) {
				cleanupAttempts += 1;
				if (cleanupAttempts === 1) {
					return { code: 255, stdout: "", stderr: "Connection reset", timedOut: false };
				}
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};
		const gitRunner: GitRunner = async (args) => {
			if (args.includes("push")) return { code: 0, stdout: "", stderr: "" };
			if (args[2] === "rev-parse" && args[3] === "--verify") return { code: 0, stdout: `${sha}\n`, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-local",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				git: gitRunner,
				run,
				log: { warn: (ev: string) => warns.push(ev), info: () => {} },
			},
			{
				dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: false }),
				dispatchHosts: () => hosts,
				probeCache: createRemoteProbeCache(),
			},
		);
		const res = await runQa({ subject, policy }, deps);
		expect(res.verdict).toBe("PASS");
		// The first cleanup ssh call failed (255); the retry ran the cleanup instead of leaking the QA dir + ref.
		expect(cleanupAttempts).toBe(2);
		expect(warns).toEqual([]);
	}, 15000);

	test("a twice-failed remote QA cleanup still returns the verdict and logs once (r71 F5)", async () => {
		const { dir, sha, policy, subject, hosts } = qaFixture();
		let cleanupAttempts = 0;
		const warns: string[] = [];
		const unquote = (word: string): string =>
			word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
		const run: ProcessRunner = async (cmd) => {
			const rawScript = unquote(cmd.at(-1) ?? "");
			if (rawScript.includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			}
			// The pre-run sweep also runs an ssh call (it contains `update-ref -d` too): it succeeds and
			// is not a cleanup attempt.
			if (rawScript.includes("mmin +")) {
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			}
			if (rawScript.includes("worktree add")) {
				return {
					code: 0,
					stdout: `JABBU_QA_HEAD=${sha}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
					stderr: "",
					timedOut: false,
				};
			}
			if (rawScript.includes("systemd-run")) {
				return { code: 0, stdout: '{"verdict":"PASS","findings":["remote ok"]}', stderr: "", timedOut: false };
			}
			if (rawScript.includes("update-ref -d")) {
				cleanupAttempts += 1;
				return { code: 255, stdout: "", stderr: "Connection reset", timedOut: false };
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};
		const gitRunner: GitRunner = async (args) => {
			if (args.includes("push")) return { code: 0, stdout: "", stderr: "" };
			if (args[2] === "rev-parse" && args[3] === "--verify") return { code: 0, stdout: `${sha}\n`, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-local",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				git: gitRunner,
				run,
				log: { warn: (ev: string) => warns.push(ev), info: () => {} },
			},
			{
				dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: false }),
				dispatchHosts: () => hosts,
				probeCache: createRemoteProbeCache(),
			},
		);
		const res = await runQa({ subject, policy }, deps);
		expect(res.verdict).toBe("PASS");
		expect(cleanupAttempts).toBe(2);
		expect(warns).toEqual(["lane_qa_remote_cleanup_failed"]);
	}, 15000);

	test("respects qaFallbackLocal policy on unavailable hosts and SSH errors, and reloads via reviewerDeps getter", async () => {
		const home = makeHome("jabbu-m3-qa-");
		homes.push(home);
		const { policy, subject, hosts } = qaFixture();
		const warns: string[] = [];
		let sshDown = true;
		let localRuns = 0;

		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				if (sshDown) return { code: 255, stdout: "", stderr: "Connection refused", timedOut: false };
				const raw = cmd.at(-1) ?? "";
				if (raw.includes("/proc/meminfo")) return { code: 0, stdout: probeStdout(), stderr: "", timedOut: false };
				return { code: 255, stdout: "", stderr: "ssh drop", timedOut: false };
			}
			localRuns += 1;
			return { code: 0, stdout: '{"verdict":"PASS","findings":["fallback local"]}', stderr: "", timedOut: false };
		};

		let liveConfig = {
			...home.config,
			dispatchPool: { qaOffload: true, qaFallbackLocal: false } as DispatchPoolConfig,
			dispatchHosts: hosts,
		};
		const reviewer = reviewerDeps(() => liveConfig, { warn: (ev) => warns.push(ev) }, run);
		const qaDeps = qaDepsOf(reviewer, join(home.dir, "qa-wt"), () => 1_700_000_000_000, {
			debug() {},
			info() {},
			warn: (ev) => warns.push(ev),
			error() {},
		});
		if (qaDeps.remoteQa) qaDeps.remoteQa.probeCache = createRemoteProbeCache();

		// Fallback disabled: unreachable remote hosts yield inconclusive with 0 local runs
		const noFallback = await runQa({ subject, policy }, qaDeps);
		expect(noFallback.verdict).toBe("inconclusive");
		expect(noFallback.reason).toContain("원격 QA 가용 호스트 없음");
		expect(localRuns).toBe(0);

		// Live reload enables qaFallbackLocal: falls back to local QA
		liveConfig = {
			...liveConfig,
			dispatchPool: { qaOffload: true, qaFallbackLocal: true },
		};
		if (qaDeps.remoteQa) qaDeps.remoteQa.probeCache = createRemoteProbeCache();
		const withFallback = await runQa({ subject, policy }, qaDeps);
		expect(withFallback.verdict).toBe("PASS");
		expect(withFallback.findings).toEqual(["fallback local"]);
		expect(localRuns).toBe(1);
		expect(warns).toContain("lane_qa_remote_fallback");

		// Live reload disables qaOffload: goes directly to local QA without SSH
		sshDown = false;
		liveConfig = {
			...liveConfig,
			dispatchPool: { qaOffload: false },
		};
		const directLocal = await runQa({ subject, policy }, qaDeps);
		expect(directLocal.verdict).toBe("PASS");
		expect(localRuns).toBe(2);
	}, 15000);

	test("a remote QA holds its pick-time reservation through setup: a second pick on the same host is refused (r74 F3)", async () => {
		const { dir, repo, sha, policy, subject } = qaFixture();
		const hosts: Record<string, DispatchHostConfig> = {
			node2: {
				...node2Host,
				pool: { ...node2Host.pool, enabled: true, maxWorkers: 1 },
				repos: { [repo]: "/remote/node2/repo" },
			},
		};
		const cache = createRemoteProbeCache();
		const entry = { ssh: "node2", workDir: "/home/u/work" };
		const setupReached = Promise.withResolvers<void>();
		const setupGate = Promise.withResolvers<void>();
		const gitRunner: GitRunner = async (args) => {
			if (args.includes("push")) return { code: 0, stdout: "", stderr: "" };
			if (args[2] === "rev-parse" && args[3] === "--verify") return { code: 0, stdout: `${sha}\n`, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const run: ProcessRunner = async (cmd) => {
			const script = cmd.at(-1) ?? "";
			const rawScript = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
			if (rawScript.includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			}
			if (rawScript.includes("worktree add")) {
				// Block at setup: noteWorkerStarted has not run yet, so only the pick-time reservation counts.
				setupReached.resolve();
				await setupGate.promise;
				return {
					code: 0,
					stdout: `JABBU_QA_HEAD=${sha}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
					stderr: "",
					timedOut: false,
				};
			}
			if (rawScript.includes("systemd-run")) {
				return { code: 0, stdout: '{"verdict":"PASS","findings":["remote ok"]}', stderr: "", timedOut: false };
			}
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-local",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				git: gitRunner,
				run,
			},
			{
				dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: false }),
				dispatchHosts: () => hosts,
				probeCache: cache,
			},
		);
		const p = runQa({ subject, policy }, deps);
		await setupReached.promise;
		// The QA is blocked at setup with its reservation held: raw 0 workers + 1 reservation.
		const mid = await cache.probeHost("node2", entry, { ttlMs: 20_000, run, now: () => 1_700_000_000_000 });
		expect(mid.activeWorkers).toBe(1);
		const second = await pickTaskHost({
			requestedHost: "auto",
			specRepo: repo,
			herdrOn: false,
			localRunnable: false,
			dispatchPool: { qaOffload: true, qaFallbackLocal: false },
			dispatchHosts: hosts,
			probeCache: cache,
			run,
			now: () => 1_700_000_000_000,
		});
		expect(second.kind).toBe("refused");
		if (second.kind === "refused") {
			expect(second.reasons).toContain("node2: activeWorkers 1/1");
		}
		setupGate.resolve();
		const res = await p;
		expect(res.verdict).toBe("PASS");
		// The reservation was converted to a started-worker bump at exec, and the bump lives only in the
		// cached probe: a fresh probe past the TTL sees no reservation left behind.
		const after = await cache.probeHost("node2", entry, {
			ttlMs: 20_000,
			run,
			now: () => 1_700_000_000_000 + 25_000,
		});
		expect(after.activeWorkers).toBe(0);
	}, 15000);
});

describe("M3-B: simple mode remote offload (runSimpleWithOffload / buildDispatchTool)", () => {
	test("referencesLocalWorkspace detects workspaceDir or homeDir paths", () => {
		expect(referencesLocalWorkspace("/home/u/workspace/notes.md 읽어줘", "/home/u/workspace", "/home/u/.jabbu")).toBe(
			true,
		);
		expect(referencesLocalWorkspace("/home/u/.jabbu/config.json 확인", "/home/u/workspace", "/home/u/.jabbu")).toBe(
			true,
		);
		expect(referencesLocalWorkspace("일반 코드 설명해줘", "/home/u/workspace", "/home/u/.jabbu")).toBe(false);
	});

	test("offloads simple run to highest-scored ssh-omp node, masks secrets, and respects local pins & fallback", async () => {
		const dir = tmpDir();
		const overlay = join(dir, "simple.omp.yml");
		writeFileSync(overlay, "retry:\n  maxRetries: 1\n");
		const sshExecs: Array<{ host: string; script: string; stdin?: string }> = [];
		const localExecs: string[][] = [];
		const logs: string[] = [];
		const fakeSecret = ["sk", "-proj-1234567890abcdef123456"].join("");
		let remoteBehavior: "OK" | "SSH_FAIL" = "OK";

		const run: ProcessRunner = async (cmd, opts) => {
			if (cmd[0] === "ssh") {
				const host = cmd[cmd.indexOf("--") + 1] ?? "";
				const script = cmd.at(-1) ?? "";
				const raw = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
				if (raw.includes("/proc/meminfo")) {
					const freeMemGiB = host === "node3" ? 20 : 12;
					return { code: 0, stdout: probeStdout({ freeMemGiB, workers: 0 }), stderr: "", timedOut: false };
				}
				// The simple-offload preflight's health check: node3's workdir exists.
				if (raw.includes("PROFILE") && raw.includes("--version"))
					return {
						code: 0,
						stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /home/u/work\nPROFILE skip\n",
						stderr: "",
						timedOut: false,
					};
				sshExecs.push({ host, script: raw, ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }) });
				if (remoteBehavior === "SSH_FAIL") return { code: 255, stdout: "", stderr: "ssh lost", timedOut: false };
				return { code: 0, stdout: `REMOTE_OK token=${fakeSecret}`, stderr: "", timedOut: false };
			}
			localExecs.push(cmd);
			return { code: 0, stdout: "LOCAL_OK", stderr: "", timedOut: false };
		};

		const pool: DispatchPoolConfig = { simpleOffload: true, localPenalty: 20 };
		const hosts: Record<string, DispatchHostConfig> = { node2: node2Host, node3: node3Host };
		const cache = createRemoteProbeCache();

		const tool = buildDispatchTool({
			originKey: "discord/ch/100",
			ompExecutable: "/bin/omp-local",
			ompConfigOverlay: overlay,
			homeDir: "/home/u/.jabbu",
			workspaceDir: "/home/u/ws",
			dispatchPool: () => pool,
			dispatchHosts: () => hosts,
			probeCache: cache,
			run,
			log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
		});

		// 1) simpleOffload=true picks node3, sends stdin prompt + base64 appendix/overlay, masks secrets
		const remoteAns = await tool.execute({ task: "TypeScript 구조 설명" }, { signal: new AbortController().signal });
		expect(remoteAns).toContain("REMOTE_OK");
		expect(remoteAns).not.toContain(fakeSecret);
		expect(sshExecs).toHaveLength(1);
		expect(sshExecs[0]?.host).toBe("node3");
		expect(sshExecs[0]?.stdin).toBe("TypeScript 구조 설명");
		expect(sshExecs[0]?.script).toContain("trap 'rm -rf \"$TMPDIR\"' EXIT HUP INT TERM");
		expect(sshExecs[0]?.script).toContain("appendix.txt");
		expect(sshExecs[0]?.script).toContain("overlay.yml");
		expect(sshExecs[0]?.script).toContain('exit "$rc"');
		// The print script never substitutes $HOME for a missing workdir (r67 F5).
		expect(sshExecs[0]?.script).toContain('[ -d "$WD" ] || exit 1');
		expect(sshExecs[0]?.script).not.toContain('|| WD="$HOME"');
		expect(localExecs).toHaveLength(0);
		expect(logs).toContain("dispatch_simple");
		expect(logs).toContain("dispatch_simple_done");

		// 2) mode:"simple" with host:"local" and host:"local" alone stay local with 0 SSH calls
		const beforeSsh = sshExecs.length;
		const pinned1 = await tool.execute(
			{ mode: "simple", host: "local", task: "로컬 실행 1" },
			{ signal: new AbortController().signal },
		);
		const pinned2 = await tool.execute(
			{ host: "local", task: "로컬 실행 2" },
			{ signal: new AbortController().signal },
		);
		expect(pinned1).toBe("LOCAL_OK");
		expect(pinned2).toBe("LOCAL_OK");
		expect(sshExecs.length).toBe(beforeSsh);
		expect(localExecs).toHaveLength(2);

		// 3) mode:"simple" with non-local host ("wsl") is still refused
		await expect(
			tool.execute({ mode: "simple", host: "wsl", task: "거부" }, { signal: new AbortController().signal }),
		).rejects.toThrow("simple 모드");

		// 4) task mentioning local workspace stays local with 0 SSH calls
		const localRef = await tool.execute(
			{ task: "/home/u/ws/notes.md 내용 확인해줘" },
			{ signal: new AbortController().signal },
		);
		expect(localRef).toBe("LOCAL_OK");
		expect(sshExecs.length).toBe(beforeSsh);
		expect(localExecs).toHaveLength(3);

		// 5) SSH failure (code 255) falls back to local runOmpPrint automatically
		remoteBehavior = "SSH_FAIL";
		const fallbackAns = await tool.execute({ task: "원격 장애 폴백" }, { signal: new AbortController().signal });
		expect(fallbackAns).toBe("LOCAL_OK");
		expect(logs).toContain("dispatch_simple_remote_fallback");
		expect(localExecs).toHaveLength(4);

		// 6) simpleOffload=false never runs SSH
		const offRes = await runSimpleWithOffload(
			{
				task: "직접 호출",
				cwd: dir,
				systemPromptAppendix: "FLOORS",
				ompBin: "/bin/omp-local",
				run,
			},
			{
				originKey: "discord/ch/100",
				homeDir: "/home/u/.jabbu",
				workspaceDir: dir,
				pinnedLocal: false,
				dispatchPool: { simpleOffload: false },
				dispatchHosts: hosts,
				probeCache: cache,
				log: { info() {}, warn() {} },
			},
		);
		expect(offRes.output).toBe("LOCAL_OK");
	});

	test("a missing host workdir refuses the offload and runs locally (r67 F5)", async () => {
		const dir = tmpDir();
		const printScripts: string[] = [];
		const localExecs: string[][] = [];
		const logs: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				const script = cmd.at(-1) ?? "";
				const raw = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
				if (raw.includes("/proc/meminfo"))
					return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
				// The preflight's health check: the picked host's workdir is gone.
				if (raw.includes("PROFILE") && raw.includes("--version"))
					return {
						code: 0,
						stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n",
						stderr: "",
						timedOut: false,
					};
				printScripts.push(raw);
				return { code: 0, stdout: "REMOTE_OK", stderr: "", timedOut: false };
			}
			localExecs.push(cmd);
			return { code: 0, stdout: "LOCAL_OK", stderr: "", timedOut: false };
		};
		const res = await runSimpleWithOffload(
			{ task: "설명해줘", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run },
			{
				originKey: "discord/ch/100",
				homeDir: "/home/u/.jabbu",
				workspaceDir: dir,
				pinnedLocal: false,
				dispatchPool: { simpleOffload: true },
				dispatchHosts: { node2: node2Host, node3: node3Host },
				probeCache: createRemoteProbeCache(),
				healthCache: createHostHealthCache(),
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
		);
		expect(res.output).toBe("LOCAL_OK");
		expect(printScripts).toHaveLength(0); // no print script ever reaches the host
		expect(localExecs).toHaveLength(1);
		expect(logs).toContain("dispatch_simple_remote_refused");
	});

	test("a remote omp exit 255 does not fall back to local: the wrapper remaps it to 254 (r51 F3)", async () => {
		const dir = tmpDir();
		const sshScripts: string[] = [];
		const localExecs: string[][] = [];
		const logs: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				const script = cmd.at(-1) ?? "";
				const raw = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
				if (raw.includes("/proc/meminfo"))
					return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
				// The simple-offload preflight's health check: the workdir exists.
				if (raw.includes("PROFILE") && raw.includes("--version"))
					return {
						code: 0,
						stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /home/u/work\nPROFILE skip\n",
						stderr: "",
						timedOut: false,
					};
				sshScripts.push(raw);
				// The wrapper remaps omp's 255 to 254, so ssh reports 254, not its own failure code.
				return {
					code: 254,
					stdout: "omp failed",
					stderr: "omp exited 255 (remapped to 254: ssh failure is 255)",
					timedOut: false,
				};
			}
			localExecs.push(cmd);
			return { code: 0, stdout: "LOCAL_OK", stderr: "", timedOut: false };
		};
		const res = await runSimpleWithOffload(
			{ task: "설명해줘", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run },
			{
				originKey: "discord/ch/100",
				homeDir: "/home/u/.jabbu",
				workspaceDir: dir,
				pinnedLocal: false,
				dispatchPool: { simpleOffload: true },
				dispatchHosts: { node2: node2Host, node3: node3Host },
				probeCache: createRemoteProbeCache(),
				healthCache: createHostHealthCache(),
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
		);
		expect(res.ok).toBe(false);
		expect(res.code).toBe(254);
		expect(res.output).toBe("omp failed");
		expect(res.failure).toContain("omp exited 255");
		expect(localExecs).toHaveLength(0);
		expect(logs).not.toContain("dispatch_simple_remote_fallback");
		expect(sshScripts[0]).toContain('if [ "$rc" = 255 ]');
		expect(sshScripts[0]).toContain("rc=254");
	});

	test("a missing overlay file fails redacted: no home path in the logged failure (r73 F8)", async () => {
		const dir = tmpDir();
		const localHome = process.env.HOME ?? homedir();
		const missing = join(localHome, ".jabbu/missing-overlay.yml");
		const warns: Array<{ event: string; fields?: Record<string, unknown> }> = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				const script = cmd.at(-1) ?? "";
				const raw = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
				if (raw.includes("/proc/meminfo"))
					return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
				if (raw.includes("PROFILE") && raw.includes("--version"))
					return {
						code: 0,
						stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /home/u/work\nPROFILE skip\n",
						stderr: "",
						timedOut: false,
					};
				return { code: 0, stdout: "REMOTE_OK", stderr: "", timedOut: false };
			}
			return { code: 0, stdout: "LOCAL_OK", stderr: "", timedOut: false };
		};
		const res = await runSimpleWithOffload(
			{
				task: "설명해줘",
				cwd: dir,
				systemPromptAppendix: "FLOORS",
				ompBin: "/bin/omp-local",
				overlayConfig: missing,
				run,
			},
			{
				originKey: "discord/ch/100",
				homeDir: "/home/u/.jabbu",
				workspaceDir: dir,
				pinnedLocal: false,
				dispatchPool: { simpleOffload: true },
				dispatchHosts: { node2: node2Host, node3: node3Host },
				probeCache: createRemoteProbeCache(),
				healthCache: createHostHealthCache(),
				log: {
					info() {},
					warn: (event, fields) => warns.push({ event, fields }),
				},
			},
		);
		// The overlay read fails before any ssh print, so the run falls back to local — but the failure that is
		// logged must not carry the home path the ENOENT string holds.
		expect(res.output).toBe("LOCAL_OK");
		const fallback = warns.find((w) => w.event === "dispatch_simple_remote_fallback");
		expect(fallback).toBeDefined();
		expect(String(fallback?.fields?.error ?? "")).toContain("오버레이 읽기 실패");
		expect(String(fallback?.fields?.error ?? "")).not.toContain(localHome);
	});

	test("a second simple run sees the first run's reservation and goes local at maxWorkers 1 (r51 F8)", async () => {
		const dir = tmpDir();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let remoteCalls = 0;
		let localCalls = 0;
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				const script = cmd.at(-1) ?? "";
				const raw = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
				if (raw.includes("/proc/meminfo"))
					return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
				// The simple-offload preflight's health check answers at once (never the blocking print).
				if (raw.includes("PROFILE") && raw.includes("--version"))
					return {
						code: 0,
						stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /home/u/work\nPROFILE skip\n",
						stderr: "",
						timedOut: false,
					};
				remoteCalls += 1;
				started.resolve();
				await release.promise;
				return { code: 0, stdout: "REMOTE_OK", stderr: "", timedOut: false };
			}
			localCalls += 1;
			return { code: 0, stdout: "LOCAL_OK", stderr: "", timedOut: false };
		};
		const ctx = {
			originKey: "discord/ch/100",
			homeDir: "/home/u/.jabbu",
			workspaceDir: dir,
			pinnedLocal: false,
			dispatchPool: { simpleOffload: true },
			dispatchHosts: { node3: { ...node3Host, pool: { ...node3Host.pool, enabled: true, maxWorkers: 1 } } },
			probeCache: createRemoteProbeCache(),
			healthCache: createHostHealthCache(),
			log: { info() {}, warn() {} },
		};
		const opts = { task: "설명해줘", cwd: dir, systemPromptAppendix: "FLOORS", ompBin: "/bin/omp-local", run };
		const first = runSimpleWithOffload(opts, ctx);
		await started.promise;
		const second = await runSimpleWithOffload(opts, ctx);
		expect(second.output).toBe("LOCAL_OK");
		expect(localCalls).toBe(1);
		release.resolve();
		const firstRes = await first;
		expect(firstRes.output).toBe("REMOTE_OK");
		expect(remoteCalls).toBe(1);
		// The reservation is released when the run ends: a third run offloads again.
		const third = await runSimpleWithOffload(opts, ctx);
		expect(third.output).toBe("REMOTE_OK");
		expect(remoteCalls).toBe(2);
	});
});

describe("M3-C: local unpushed baseSha sync to remote (syncLocalBaseToRemote)", () => {
	test("pushes unpushed local commit to remote temporary ref and removes ref on cleanup", async () => {
		const localRepo = makeRepo(repos, "jabbu-m3-local-");
		const remoteRepo = makeRepo(repos, "jabbu-m3-remote-");
		const unpushedSha = commitIn(localRepo, "unpushed.txt");

		// Before sync, remote repo does not have unpushedSha
		expect(() => git(remoteRepo, "cat-file", "-t", unpushedSha)).toThrow();

		const synced = await syncLocalBaseToRemote({
			localRepo,
			remoteRepo,
			sshTarget: "node2",
			baseRef: "HEAD",
			address: (_ssh, remote) => remote,
		});
		expect(synced.ok).toBe(true);
		if (!synced.ok) return;
		expect(synced.syncedSha).toBe(unpushedSha);
		expect(git(remoteRepo, "cat-file", "-t", unpushedSha)).toBe("commit");
		expect(git(remoteRepo, "for-each-ref", "refs/jabbu/base")).not.toBe("");

		await synced.cleanup?.();
		expect(git(remoteRepo, "for-each-ref", "refs/jabbu/base")).toBe("");
	}, 15000);

	test("retries the base-ref cleanup once when the first ssh call fails (r71 F6)", async () => {
		const localRepo = makeRepo(repos, "jabbu-m3-local-retry-");
		const remoteRepo = makeRepo(repos, "jabbu-m3-remote-retry-");
		const unpushedSha = commitIn(localRepo, "unpushed.txt");
		const cleanupCalls: string[][] = [];
		const unquote = (word: string): string =>
			word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
		/** Runs a `["git", …]` argv through the fixture git (throwaway HOME/config), as a `ProcessRunner` result. */
		const runGit = (cmd: string[]): { code: number; stdout: string; stderr: string; timedOut: boolean } => {
			const dir = cmd[cmd.indexOf("-C") + 1] as string;
			const rest = cmd.slice(cmd.indexOf("-C") + 2);
			try {
				return { code: 0, stdout: git(dir, ...rest), stderr: "", timedOut: false };
			} catch (error) {
				const err = error as { status?: unknown; stderr?: unknown };
				return {
					code: typeof err.status === "number" ? err.status : 1,
					stdout: "",
					stderr: String(err.stderr ?? error),
					timedOut: false,
				};
			}
		};
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				cleanupCalls.push(cmd);
				if (cleanupCalls.length === 1) {
					return { code: 255, stdout: "", stderr: "Connection reset", timedOut: false };
				}
				// The retry really runs the embedded `git update-ref -d` against the local stand-in repo.
				const words = cmd.slice(cmd.indexOf("node2") + 1).map(unquote);
				return runGit(words);
			}
			return runGit(cmd);
		};
		const synced = await syncLocalBaseToRemote({
			localRepo,
			remoteRepo,
			sshTarget: "node2",
			baseRef: "HEAD",
			address: (_ssh, remote) => remote,
			run,
		});
		expect(synced.ok).toBe(true);
		if (!synced.ok) return;
		expect(synced.syncedSha).toBe(unpushedSha);
		expect(git(remoteRepo, "for-each-ref", "refs/jabbu/base")).not.toBe("");

		await synced.cleanup?.();
		// The first cleanup ssh call failed (255); the retry deleted the ref instead of leaking it.
		expect(cleanupCalls).toHaveLength(2);
		expect(git(remoteRepo, "for-each-ref", "refs/jabbu/base")).toBe("");
	}, 15000);

	test("skips remote-tracking refs and nonexistent local paths, and surfaces push failure in dispatchNewTaskSpec", async () => {
		const localRepo = makeRepo(repos, "jabbu-m3-track-");
		git(localRepo, "remote", "add", "origin", "https://example.invalid/repo.git");

		const trackingSkip = await syncLocalBaseToRemote({
			localRepo,
			remoteRepo: "/remote/repo",
			sshTarget: "node2",
			baseRef: "origin/main",
		});
		expect(trackingSkip).toEqual({ ok: true });

		const missingPathSkip = await syncLocalBaseToRemote({
			localRepo: "/nonexistent/jabbu-fake-repo",
			remoteRepo: "/remote/repo",
			sshTarget: "node2",
			baseRef: "HEAD",
		});
		expect(missingPathSkip).toEqual({ ok: true });

		// dispatchNewTaskSpec aborts startTask cleanly if syncLocalBaseToRemote fails
		const unpushedSha = commitIn(localRepo, "local-only.txt");
		const hosts: Record<string, DispatchHostConfig> = {
			node2: { ...node2Host, repos: { [localRepo]: "/remote/node2/repo" } },
		};
		const logs: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh" && (cmd.at(-1) ?? "").includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout(), stderr: "", timedOut: false };
			}
			if (cmd[0] === "git" && cmd.includes("push")) {
				return { code: 128, stdout: "", stderr: "ssh push failed", timedOut: false };
			}
			return { code: 0, stdout: `${unpushedSha}\n`, stderr: "", timedOut: false };
		};

		const res = await dispatchNewTaskSpec({
			rawHost: "auto",
			spec: {
				title: "sync failure test",
				risk: "L2",
				goal: "verify sync failure",
				scope: ["a.ts"],
				exclusions: [],
				acceptance: ["ok"],
				repo: localRepo,
			},
			workerKind: undefined,
			task: "실행",
			force: false,
			herdrOn: false,
			hosts,
			dispatchPool: { defaultAuto: true },
			laneLand: undefined,
			laneModels: undefined,
			workerAgy: undefined,
			probeCache: createRemoteProbeCache(),
			run,
			homeDir: "/tmp/jabbu-test",
			originKey: "discord/ch/100",
			herdrOffMessage: "herdr off",
			taskDeps: {
				originKey: "discord/ch/100",
				workspaceDir: "/tmp/ws",
				secretsDir: "/tmp/sec",
				contextMap: undefined,
				timezone: "Asia/Seoul",
				now: () => 1_700_000_000_000,
				ledger: { listActive: () => [] } as unknown as Parameters<typeof dispatchNewTaskSpec>[0]["taskDeps"]["ledger"],
				threadRef: () => "100:200",
				rootText: () => "req",
				channels: new Map() as never,
				hostOps: () => {
					throw new Error("should not reach startTask");
				},
				gateBrief: async () => ({ suffix: "", approved: false }),
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
			gateWork: async () => ({ suffix: "", approved: false }),
			signal: new AbortController().signal,
		});
		expect(res).toContain("시작 실패: 원격 베이스 커밋 동기화 실패");
		expect(logs).toContain("dispatch_remote_base_sync_failed");
	});

	test("explicit-host start also syncs the local base, against the mapped repo (r67 F1+F6)", async () => {
		const localRepo = makeRepo(repos, "jabbu-m3-explicit-");
		const unpushedSha = commitIn(localRepo, "local-only.txt");
		const hosts: Record<string, DispatchHostConfig> = {
			node2: { ...node2Host, repos: { [localRepo]: "/remote/node2/repo" } },
		};
		const logs: string[] = [];
		const pushArgv: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "git" && cmd.includes("push")) {
				pushArgv.push(cmd);
				return { code: 128, stdout: "", stderr: "ssh push failed", timedOut: false };
			}
			return { code: 0, stdout: `${unpushedSha}\n`, stderr: "", timedOut: false };
		};

		const res = await dispatchNewTaskSpec({
			rawHost: "node2",
			spec: {
				title: "explicit sync test",
				risk: "L2",
				goal: "verify explicit sync",
				scope: ["a.ts"],
				exclusions: [],
				acceptance: ["ok"],
				repo: localRepo,
			},
			workerKind: undefined,
			task: "실행",
			force: false,
			herdrOn: false,
			hosts,
			dispatchPool: { defaultAuto: true },
			laneLand: undefined,
			laneModels: undefined,
			workerAgy: undefined,
			probeCache: createRemoteProbeCache(),
			run,
			homeDir: "/tmp/jabbu-test",
			originKey: "discord/ch/100",
			herdrOffMessage: "herdr off",
			taskDeps: {
				originKey: "discord/ch/100",
				workspaceDir: "/tmp/ws",
				secretsDir: "/tmp/sec",
				contextMap: undefined,
				timezone: "Asia/Seoul",
				now: () => 1_700_000_000_000,
				ledger: { listActive: () => [] } as unknown as Parameters<typeof dispatchNewTaskSpec>[0]["taskDeps"]["ledger"],
				threadRef: () => "100:200",
				rootText: () => "req",
				channels: new Map() as never,
				hostOps: () => {
					throw new Error("should not reach startTask");
				},
				gateBrief: async () => ({ suffix: "", approved: false }),
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
			gateWork: async () => ({ suffix: "", approved: false }),
			signal: new AbortController().signal,
		});
		// The sync ran for the explicit host (F6) and pushed at the mapped repo (F1).
		expect(res).toContain("시작 실패: 원격 베이스 커밋 동기화 실패");
		expect(logs).toContain("dispatch_remote_base_sync_failed");
		expect(pushArgv).toHaveLength(1);
		expect(pushArgv[0]?.join(" ")).toContain("node2:/remote/node2/repo");
	});

	test("a local branch named origin/foo is synced, not mistaken for the tracking ref (r72 F3)", async () => {
		// Origin repo O: branch foo at C2. Local repo L: a local branch literally named origin/foo at B.
		const origin = makeRepo(repos, "jabbu-r72-origin-");
		git(origin, "checkout", "-b", "foo");
		const c2 = commitIn(origin, "foo.txt");
		git(origin, "checkout", "main");
		const local = makeRepo(repos, "jabbu-r72-local-");
		git(local, "remote", "add", "origin", "https://example.invalid/repo.git");
		git(local, "checkout", "-b", "origin/foo");
		const b = commitIn(local, "local-only.txt");
		git(local, "checkout", "main");
		expect(b).not.toBe(c2);
		const synced = await syncLocalBaseToRemote({
			localRepo: local,
			remoteRepo: origin,
			sshTarget: "node2",
			baseRef: "origin/foo",
			address: (_ssh, remote) => remote,
		});
		expect(synced.ok).toBe(true);
		if (!synced.ok) return;
		// The local tip (not the remote's foo) is pushed to a temporary ref.
		expect(synced.syncedSha).toBe(b);
		expect(git(origin, "for-each-ref", "refs/jabbu/base")).not.toBe("");
		await synced.cleanup?.();
		expect(git(origin, "for-each-ref", "refs/jabbu/base")).toBe("");
	});

	test("an auto pick reserves the host at the gate and releases it when the start throws (r73 F6)", async () => {
		const localRepo = makeRepo(repos, "jabbu-m3-reserve-");
		const unpushedSha = commitIn(localRepo, "local-only.txt");
		const hosts: Record<string, DispatchHostConfig> = {
			node2: {
				...node2Host,
				pool: { enabled: true, weight: 10, maxWorkers: 1, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
				repos: { [localRepo]: "/remote/node2/repo" },
			},
		};
		const cache = createRemoteProbeCache();
		const now = () => 1_700_000_000_000;
		const atGate: number[] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh" && (cmd.at(-1) ?? "").includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			}
			if (cmd[0] === "git" && cmd.includes("push")) {
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			}
			return { code: 0, stdout: `${unpushedSha}\n`, stderr: "", timedOut: false };
		};
		const taskDeps = {
			originKey: "discord/ch/100",
			workspaceDir: "/tmp/ws",
			secretsDir: "/tmp/sec",
			contextMap: undefined,
			timezone: "Asia/Seoul",
			now,
			dispatchHosts: hosts,
			ledger: { listActive: () => [] } as unknown as Parameters<typeof dispatchNewTaskSpec>[0]["taskDeps"]["ledger"],
			threadRef: () => "100:200",
			rootText: () => "req",
			channels: new Map() as never,
			hostOps: () => {
				throw new Error("start boom");
			},
			gateBrief: async () => ({ suffix: "", approved: false }),
			log: { info: () => {}, warn: () => {} },
		};
		// The start throws inside startTask: the dispatch rejects, but the reservation must be released.
		await expect(
			dispatchNewTaskSpec({
				rawHost: "auto",
				spec: {
					title: "reserve test",
					risk: "L2",
					goal: "verify pick reservation",
					scope: ["a.ts"],
					exclusions: [],
					acceptance: ["ok"],
					repo: localRepo,
				},
				workerKind: undefined,
				task: "실행",
				force: false,
				herdrOn: false,
				hosts,
				dispatchPool: { defaultAuto: true },
				laneLand: undefined,
				laneModels: undefined,
				workerAgy: undefined,
				probeCache: cache,
				run,
				homeDir: "/tmp/jabbu-test",
				originKey: "discord/ch/100",
				herdrOffMessage: "herdr off",
				taskDeps,
				gateWork: async () => {
					// The pick is already reserved by the time the approval card shows.
					const probe = await cache.probeHost("node2", node2Host, { run, now });
					atGate.push(probe.activeWorkers);
					return { suffix: "", approved: false };
				},
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("start boom");
		expect(atGate).toEqual([1]);
		const after = await cache.probeHost("node2", node2Host, { run, now });
		expect(after.activeWorkers).toBe(0);
	});

	test("cleanup reports false when both delete attempts fail, and the leaked ref stays (r73 F3)", async () => {
		const localRepo = makeRepo(repos, "jabbu-r73-cleanup-");
		const remoteRepo = makeRepo(repos, "jabbu-r73-remote-cleanup-");
		const unpushedSha = commitIn(localRepo, "unpushed.txt");
		const cleanupCalls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh") {
				cleanupCalls.push(cmd);
				return { code: 255, stdout: "", stderr: "Connection reset", timedOut: false };
			}
			// Local git calls (push + rev-parse) run against the stand-in repos.
			const dir = cmd[cmd.indexOf("-C") + 1] as string;
			const rest = cmd.slice(cmd.indexOf("-C") + 2);
			try {
				return { code: 0, stdout: git(dir, ...rest), stderr: "", timedOut: false };
			} catch (error) {
				const err = error as { status?: unknown; stderr?: unknown };
				return {
					code: typeof err.status === "number" ? err.status : 1,
					stdout: "",
					stderr: String(err.stderr ?? error),
					timedOut: false,
				};
			}
		};
		const synced = await syncLocalBaseToRemote({
			localRepo,
			remoteRepo,
			sshTarget: "node2",
			baseRef: "HEAD",
			address: (_ssh, remote) => remote,
			run,
		});
		expect(synced.ok).toBe(true);
		if (!synced.ok) return;
		expect(synced.syncedSha).toBe(unpushedSha);
		expect(git(remoteRepo, "for-each-ref", "refs/jabbu/base")).not.toBe("");

		expect(await synced.cleanup?.()).toBe(false);
		expect(cleanupCalls).toHaveLength(2);
		expect(git(remoteRepo, "for-each-ref", "refs/jabbu/base")).not.toBe("");
	}, 15000);

	test("dispatch runs the QA sweep before base sync, so a leaked temp ref is collected on task-only hosts (r73 F3)", async () => {
		const localRepo = makeRepo(repos, "jabbu-r73-sweep-");
		const unpushedSha = commitIn(localRepo, "local-only.txt");
		const hosts: Record<string, DispatchHostConfig> = {
			node2: { ...node2Host, repos: { [localRepo]: "/remote/node2/repo" } },
		};
		const logs: string[] = [];
		const calls: string[] = [];
		const sweepScripts: string[] = [];
		const unquote = (word: string): string =>
			word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh" && (cmd.at(-1) ?? "").includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout(), stderr: "", timedOut: false };
			}
			if (cmd[0] === "ssh") {
				calls.push("sweep");
				sweepScripts.push(unquote(cmd.at(-1) ?? ""));
			}
			if (cmd[0] === "git" && cmd.includes("push")) {
				calls.push("push");
				return { code: 128, stdout: "", stderr: "ssh push failed", timedOut: false };
			}
			return { code: 0, stdout: `${unpushedSha}\n`, stderr: "", timedOut: false };
		};

		const res = await dispatchNewTaskSpec({
			rawHost: "auto",
			spec: {
				title: "sweep before sync test",
				risk: "L2",
				goal: "verify dispatch sweep",
				scope: ["a.ts"],
				exclusions: [],
				acceptance: ["ok"],
				repo: localRepo,
			},
			workerKind: undefined,
			task: "실행",
			force: false,
			herdrOn: false,
			hosts,
			dispatchPool: { defaultAuto: true },
			laneLand: undefined,
			laneModels: undefined,
			workerAgy: undefined,
			probeCache: createRemoteProbeCache(),
			run,
			homeDir: "/tmp/jabbu-test",
			originKey: "discord/ch/100",
			herdrOffMessage: "herdr off",
			taskDeps: {
				originKey: "discord/ch/100",
				workspaceDir: "/tmp/ws",
				secretsDir: "/tmp/sec",
				contextMap: undefined,
				timezone: "Asia/Seoul",
				now: () => 1_700_000_000_000,
				ledger: { listActive: () => [] } as unknown as Parameters<typeof dispatchNewTaskSpec>[0]["taskDeps"]["ledger"],
				threadRef: () => "100:200",
				rootText: () => "req",
				channels: new Map() as never,
				hostOps: () => {
					throw new Error("should not reach startTask");
				},
				gateBrief: async () => ({ suffix: "", approved: false }),
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
			gateWork: async () => ({ suffix: "", approved: false }),
			signal: new AbortController().signal,
		});
		expect(res).toContain("시작 실패: 원격 베이스 커밋 동기화 실패");
		expect(logs).toContain("dispatch_remote_base_sync_failed");
		// Exactly one sweep ssh call, before the push that fails.
		expect(calls).toEqual(["sweep", "push"]);
		expect(sweepScripts).toHaveLength(1);
		expect(sweepScripts[0]).toContain("refs/jabbu/base/");
		expect(sweepScripts[0]).toContain("worktree prune");
	});

	test("two overlapping dispatches share one host only once: the second pick is refused (r74 F2)", async () => {
		const localRepo = makeRepo(repos, "jabbu-r74-f2-local-");
		const unpushedSha = commitIn(localRepo, "local-only.txt");
		const hosts: Record<string, DispatchHostConfig> = {
			node2: {
				...node2Host,
				pool: { ...node2Host.pool, enabled: true, maxWorkers: 1 },
				repos: { [localRepo]: "/remote/node2/repo" },
			},
		};
		const cache = createRemoteProbeCache();
		const logs: string[] = [];
		const probeGate = Promise.withResolvers<void>();
		const probeStarted = Promise.withResolvers<void>();
		const gate1 = Promise.withResolvers<void>();
		const gateWorkReached = Promise.withResolvers<void>();
		let gateWork2Called = false;
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh" && (cmd.at(-1) ?? "").includes("/proc/meminfo")) {
				// Both dispatches share this one in-flight probe: they evaluate the same snapshot.
				probeStarted.resolve();
				await probeGate.promise;
				return { code: 0, stdout: probeStdout({ workers: 0 }), stderr: "", timedOut: false };
			}
			if (cmd[0] === "git" && cmd.includes("push")) {
				return { code: 128, stdout: "", stderr: "ssh push failed", timedOut: false };
			}
			return { code: 0, stdout: `${unpushedSha}\n`, stderr: "", timedOut: false };
		};
		const base: Omit<NewTaskSpecDispatchInput, "rawHost" | "gateWork"> = {
			spec: {
				title: "concurrent pick test",
				risk: "L2",
				goal: "verify concurrent pick",
				scope: ["a.ts"],
				exclusions: [],
				acceptance: ["ok"],
				repo: localRepo,
			},
			workerKind: undefined,
			task: "실행",
			force: false,
			herdrOn: false,
			hosts,
			dispatchPool: { defaultAuto: true },
			laneLand: undefined,
			laneModels: undefined,
			workerAgy: undefined,
			probeCache: cache,
			run,
			homeDir: "/tmp/jabbu-test",
			originKey: "discord/ch/100",
			herdrOffMessage: "herdr off",
			taskDeps: {
				originKey: "discord/ch/100",
				workspaceDir: "/tmp/ws",
				secretsDir: "/tmp/sec",
				contextMap: undefined,
				timezone: "Asia/Seoul",
				now: () => 1_700_000_000_000,
				ledger: { listActive: () => [] } as unknown as Parameters<typeof dispatchNewTaskSpec>[0]["taskDeps"]["ledger"],
				threadRef: () => "100:200",
				rootText: () => "req",
				channels: new Map() as never,
				hostOps: () => {
					throw new Error("should not reach startTask");
				},
				gateBrief: async () => ({ suffix: "", approved: false }),
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
			signal: new AbortController().signal,
		};
		// Dispatch 1 starts the probe; dispatch 2 attaches to the same in-flight probe.
		const p1 = dispatchNewTaskSpec({
			...base,
			rawHost: "auto",
			gateWork: async () => {
				gateWorkReached.resolve();
				await gate1.promise;
				return { suffix: "", approved: false };
			},
		});
		await probeStarted.promise;
		const p2 = dispatchNewTaskSpec({
			...base,
			rawHost: "auto",
			gateWork: async () => {
				gateWork2Called = true;
				return { suffix: "", approved: false };
			},
		});
		// The shared probe resolves: both picks see 0 workers, but only the first reservation fits maxWorkers 1.
		probeGate.resolve();
		const res2 = await p2;
		expect(res2).toBe("시작 거부: node2: activeWorkers 2/1");
		expect(gateWork2Called).toBe(false);
		// Release dispatch 1: its sync push fails, so it ends in a start failure (and releases its reservation).
		await gateWorkReached.promise;
		gate1.resolve();
		const res1 = await p1;
		expect(res1).toContain("시작 실패: 원격 베이스 커밋 동기화 실패");
		expect(logs).toContain("dispatch_remote_base_sync_failed");
		expect(cache.inflightCount("node2")).toBe(0);
	}, 15000);

	test("a force-confirmed refused pick reserves its fallback host until the start ends (r74 F7)", async () => {
		const localRepo = makeRepo(repos, "jabbu-r74-f7-local-");
		const unpushedSha = commitIn(localRepo, "local-only.txt");
		const hosts: Record<string, DispatchHostConfig> = {
			node2: {
				...node2Host,
				pool: { ...node2Host.pool, enabled: true, maxWorkers: 1 },
				repos: { [localRepo]: "/remote/node2/repo" },
			},
		};
		const cache = createRemoteProbeCache();
		const entry = { ssh: "node2", workDir: "/home/u/work" };
		const logs: string[] = [];
		const syncReached = Promise.withResolvers<void>();
		const releaseSync = Promise.withResolvers<void>();
		const run: ProcessRunner = async (cmd) => {
			if (cmd[0] === "ssh" && (cmd.at(-1) ?? "").includes("/proc/meminfo")) {
				return { code: 0, stdout: probeStdout({ workers: 1 }), stderr: "", timedOut: false };
			}
			if (cmd[0] === "git" && cmd.includes("push")) {
				syncReached.resolve();
				await releaseSync.promise;
				return { code: 128, stdout: "", stderr: "ssh push failed", timedOut: false };
			}
			return { code: 0, stdout: `${unpushedSha}\n`, stderr: "", timedOut: false };
		};
		const p = dispatchNewTaskSpec({
			rawHost: "auto",
			spec: {
				title: "force confirm test",
				risk: "L2",
				goal: "verify force confirm reservation",
				scope: ["a.ts"],
				exclusions: [],
				acceptance: ["ok"],
				repo: localRepo,
			},
			workerKind: undefined,
			task: "실행",
			force: true,
			herdrOn: false,
			hosts,
			dispatchPool: { defaultAuto: true },
			laneLand: undefined,
			laneModels: undefined,
			workerAgy: undefined,
			probeCache: cache,
			run,
			homeDir: "/tmp/jabbu-test",
			originKey: "discord/ch/100",
			herdrOffMessage: "herdr off",
			taskDeps: {
				originKey: "discord/ch/100",
				workspaceDir: "/tmp/ws",
				secretsDir: "/tmp/sec",
				contextMap: undefined,
				timezone: "Asia/Seoul",
				now: () => 1_700_000_000_000,
				ledger: { listActive: () => [] } as unknown as Parameters<typeof dispatchNewTaskSpec>[0]["taskDeps"]["ledger"],
				threadRef: () => "100:200",
				rootText: () => "req",
				channels: new Map() as never,
				hostOps: () => {
					throw new Error("should not reach startTask");
				},
				gateBrief: async () => ({ suffix: "", approved: false }),
				confirmForce: async () => true,
				log: { info: (ev) => logs.push(ev), warn: (ev) => logs.push(ev) },
			},
			gateWork: async () => ({ suffix: "", approved: false }),
			signal: new AbortController().signal,
		});
		await syncReached.promise;
		// The confirmed fallback start holds a reservation: raw 1 worker + 1 reservation.
		const midSync = await cache.probeHost("node2", entry, { ttlMs: 20_000, run });
		expect(midSync.activeWorkers).toBe(2);
		releaseSync.resolve();
		const res = await p;
		expect(res).toContain("시작 실패: 원격 베이스 커밋 동기화 실패");
		expect(logs).toContain("dispatch_remote_base_sync_failed");
		// The reservation is released when the start ends.
		const after = await cache.probeHost("node2", entry, { ttlMs: 20_000, run });
		expect(after.activeWorkers).toBe(1);
		expect(cache.inflightCount("node2")).toBe(0);
	}, 15000);
});

describe("r74 F1: the sweep ages refs by reflog, and setup builds the worktree from the sha", () => {
	test("setup builds the worktree from the claim sha, never the ref name", async () => {
		const { dir, sha, policy, subject, hosts } = qaFixture();
		const setupScripts: string[] = [];
		const unquote = (word: string): string =>
			word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
		const run: ProcessRunner = async (cmd) => {
			const rawScript = unquote(cmd.at(-1) ?? "");
			if (rawScript.includes("/proc/meminfo"))
				return { code: 0, stdout: probeStdout({ freeMemGiB: 20, workers: 0 }), stderr: "", timedOut: false };
			if (rawScript.includes("mmin +")) return { code: 0, stdout: "", stderr: "", timedOut: false };
			if (rawScript.includes("worktree add --quiet --detach")) {
				setupScripts.push(rawScript);
				return {
					code: 0,
					stdout: `JABBU_QA_HEAD=${sha}\nJABBU_QA_COPY=/home/u/.jabbu-qa/copy\n`,
					stderr: "",
					timedOut: false,
				};
			}
			if (rawScript.includes("systemd-run"))
				return { code: 0, stdout: '{"verdict":"PASS","findings":[]}', stderr: "", timedOut: false };
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		};
		const gitRunner: GitRunner = async (args) => {
			if (args.includes("push")) return { code: 0, stdout: "", stderr: "" };
			if (args[2] === "rev-parse" && args[3] === "--verify") return { code: 0, stdout: `${sha}\n`, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		const deps = attachRemoteQa(
			{
				ompBin: "/bin/omp-local",
				systemPromptAppendix: "FLOORS",
				worktreesDir: join(dir, "qa-worktrees"),
				overlaysDir: join(dir, "reviews"),
				now: () => 1_700_000_000_000,
				git: gitRunner,
				run,
				log: { warn: () => {}, info: () => {} },
			},
			{
				dispatchPool: () => ({ qaOffload: true, qaFallbackLocal: false }),
				dispatchHosts: () => hosts,
				probeCache: createRemoteProbeCache(),
			},
		);
		const res = await runQa({ subject, policy }, deps);
		expect(res.verdict).toBe("PASS");
		expect(setupScripts).toHaveLength(1);
		// The setup must not depend on the pushed ref surviving until it runs: a sweep between the push and
		// the setup used to delete the ref (its target commit is old) and `worktree add` failed with exit 128.
		expect(setupScripts[0]).toContain(`worktree add --quiet --detach "$COPY" '${sha}'`);
		expect(setupScripts[0]).not.toContain("refs/jabbu/qa/");
	});

	test("a freshly pushed ref at an old commit survives the sweep (reflog, not creatordate)", async () => {
		const home = tmpDir();
		mkdirSync(join(home, ".jabbu-qa"), { recursive: true });
		const repo = makeRepo(repos);
		// An old claim commit: `%(creatordate)` reads its date, so the unpatched sweep deletes the ref.
		const emptyConfig = join(tmpDir(), "gitconfig");
		writeFileSync(emptyConfig, "");
		const oldEnv = {
			...process.env,
			GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z",
			GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: emptyConfig,
		};
		writeFileSync(join(repo, "old.ts"), "old\n");
		git(repo, "add", "--", "old.ts");
		const committed = spawnSync(
			"git",
			[
				"-C",
				repo,
				"-c",
				"user.name=fixture",
				"-c",
				"user.email=fixture@jabbu.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-q",
				"-m",
				"old",
			],
			{ encoding: "utf8", env: oldEnv },
		);
		expect(committed.status).toBe(0);
		const oldSha = git(repo, "rev-parse", "HEAD");
		const qaKey = "testlane-abc123-11111111";
		const baseKey = "tmp-22222222";
		git(repo, "update-ref", `refs/jabbu/qa/${qaKey}`, oldSha);
		git(repo, "update-ref", `refs/jabbu/base/${baseKey}`, oldSha);
		expect(git(repo, "for-each-ref", "--format=%(creatordate:unix)", "refs/jabbu/qa/")).toBe("1735689600");
		expect(git(repo, "log", "-g", "-1", "--format=%ct", `refs/jabbu/qa/${qaKey}`)).toBe("");
		const infos: Array<{ event: string; fields: Record<string, unknown> }> = [];
		const run: ProcessRunner = async (cmd) => {
			const script = cmd.at(-1) ?? "";
			const raw = script.startsWith("'") ? script.slice(1, -1).replaceAll("'\\''", "'") : script;
			const res = spawnSync("bash", ["-lc", raw], {
				encoding: "utf8",
				env: { ...process.env, HOME: home },
			});
			return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "", timedOut: false };
		};
		await sweepStaleRemoteQa({
			sshTarget: "node3",
			remoteRepo: repo,
			hostName: "node3",
			deps: {
				run,
				log: {
					info: (event: string, fields?: Record<string, unknown>) => infos.push({ event, fields: fields ?? {} }),
					warn: () => {},
				},
			} as unknown as LaneQaDeps,
		});
		// No reflog exists for a pushed refs/jabbu/* ref, so the sweep must fail closed and keep both refs
		// (the base-ref loop lives in `qa-remote-sweep.ts` and applies the same reflog rule).
		expect(git(repo, "show-ref", "--verify", `refs/jabbu/qa/${qaKey}`)).toBe(`${oldSha} refs/jabbu/qa/${qaKey}`);
		expect(git(repo, "show-ref", "--verify", `refs/jabbu/base/${baseKey}`)).toBe(
			`${oldSha} refs/jabbu/base/${baseKey}`,
		);
		expect(infos.filter((i) => i.event === "lane_qa_remote_swept")).toEqual([]);
	});
});
