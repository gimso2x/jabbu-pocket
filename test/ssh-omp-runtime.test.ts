import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { DiscordChannel } from "../src/discord/channel";
import type { ProcessRunner, RunProcessOptions } from "../src/dispatch/omp";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { HostResult, ProgressLag, TaskHostOps, TaskResumeOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { runtimeFor } from "../src/tasks/runtime";
import { sshOmpCheckHost, sshOmpRuntime } from "../src/tasks/ssh-omp-runtime";
import { makeHome, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const NOW = Date.parse("2026-12-03T01:30:00Z");

function unquoteRemote(word: string): string {
	return word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
}

function makeHostOps(): TaskHostOps & TaskResumeOps {
	const files = new Map<string, string>();
	return {
		async pathExists(): Promise<HostResult<boolean>> {
			return { ok: true, value: false };
		},
		async createWorktree(): Promise<HostResult<null>> {
			return { ok: true, value: null };
		},
		async removeWorktree(): Promise<void> {},
		async removeRecords(): Promise<void> {},
		async writeFile(path, content): Promise<HostResult<null>> {
			files.set(path, content);
			return { ok: true, value: null };
		},
		async readFile(path): Promise<HostResult<string | undefined>> {
			return { ok: true, value: files.get(path) };
		},
		async readBytes(): Promise<HostResult<Uint8Array | undefined>> {
			return { ok: true, value: undefined };
		},
		async commitOnTaskBranch() {
			return "ok" as const;
		},
		async branchDiff(): Promise<HostResult<string>> {
			return { ok: true, value: "" };
		},
		async commitDocs(): Promise<HostResult<string>> {
			return { ok: true, value: "a".repeat(40) };
		},
		async runCheck() {
			return { code: 0, output: "", timedOut: false };
		},
		async headOf() {
			return { sha: "b".repeat(40), clean: true };
		},
		async progressLag(): Promise<HostResult<ProgressLag>> {
			return {
				ok: true,
				value: { progressCommit: "", codeCommitsSince: 0, progressDirty: false, otherDirty: 0 },
			};
		},
		async readPlan(): Promise<HostResult<string | undefined>> {
			return { ok: true, value: undefined };
		},
	};
}

describe("config-dispatch-hosts ssh-omp validation", () => {
	const homes: Array<{ remove(): void }> = [];
	afterEach(() => {
		while (homes.length > 0) homes.pop()?.remove();
	});

	function writeRawConfig(patch: Record<string, unknown>): string {
		const home = makeHome("jabbu-ssh-omp-cfg-");
		homes.push(home);
		const path = join(home.dir, "config.json");
		const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...base, ...patch }), { mode: 0o600 });
		return home.dir;
	}

	test("accepts ssh-omp dispatchHosts with pool/repos/memory limits and no herdr", () => {
		const dir = writeRawConfig({
			dispatchHosts: {
				node2: {
					ssh: "node2",
					runtime: "ssh-omp",
					ompBin: "/home/worker/.bun/bin/omp",
					workDir: "/home/worker/work",
					memoryHigh: "4G",
					memoryMax: "6G",
					pool: { enabled: true, weight: 10, maxWorkers: 3, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
					repos: { "/home/worker/work/jabbu-pocket": "/home/worker/work/jabbu-pocket" },
				},
			},
		});
		const loaded = loadConfig(dir);
		expect(loaded.herdr).toBeUndefined();
		expect(loaded.dispatchHosts?.node2).toMatchObject({
			ssh: "node2",
			runtime: "ssh-omp",
			ompBin: "/home/worker/.bun/bin/omp",
			memoryMax: "6G",
			pool: { enabled: true, weight: 10, maxWorkers: 3 },
		});
	});

	test("rejects invalid ssh-omp host fields and still requires herdr for legacy hosts", () => {
		const badCases: Array<[Record<string, unknown>, string]> = [
			[{ dispatchHosts: { node2: { ssh: "node2", runtime: "podman" } } }, "dispatchHosts.node2.runtime"],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", memoryMax: "6GB" } } },
				"dispatchHosts.node2.memoryMax",
			],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: "yes" } } } },
				"dispatchHosts.node2.pool.enabled",
			],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true, weight: 200 } } } },
				"dispatchHosts.node2.pool.weight",
			],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", repos: { "/a/../b": "/a" } } } },
				"dispatchHosts.node2.repos./a/../b",
			],
			[{ dispatchHosts: { wsl: { ssh: "wsl" } } }, "herdr"],
			[{ dispatchHosts: {} }, "herdr"],
		];
		for (const [patch, field] of badCases) {
			const dir = writeRawConfig(patch);
			expect(() => loadConfig(dir), JSON.stringify(patch)).toThrow(`field=${field}`);
		}
	});
});

describe("sshOmpRuntime", () => {
	const row: TaskRow = {
		taskId: "T-20261203-01",
		title: "원격 실행",
		risk: "L2",
		originKey: "discord/ch/1",
		threadRef: "1:2",
		host: "node2",
		repo: "/home/worker/work/jabbu-pocket",
		worktree: "/home/worker/work/wt/t-20261203-01",
		branch: "task/T-20261203-01",
		agent: "t-20261203-01",
		status: "working",
		acceptance: [],
		createdAt: NOW,
		updatedAt: NOW,
		progressAt: null,
		remindedAt: null,
		notices: {},
		closedAt: null,
		workerModel: "anthropic/claude-sonnet-5",
		tier: "middle",
		tierReason: "L2",
		tierConfidence: null,
		gate: null,
		checks: null,
		baseSha: null,
		docsDir: "/home/worker/work/wt/t-20261203-01/docs/tasks/T-20261203-01",
		land: null,
		runtime: "ssh-omp",
	};

	test("covers all 7 TaskRuntime methods with safe quoting and tilde expansion", async () => {
		const calls: Array<{ cmd: string[]; opts: RunProcessOptions }> = [];
		let phase = "start";
		const run: ProcessRunner = async (cmd, opts) => {
			calls.push({ cmd, opts });
			if (phase === "exists-yes") return { code: 0, stdout: "YES\n", timedOut: false };
			if (phase === "exists-fail") return { code: 255, stdout: "", stderr: "Connection refused", timedOut: false };
			if (phase === "status-work")
				return {
					code: 0,
					stdout: "active\nyes\n/home/worker/.jabbu-workers/t-20261203-01/session/a.jsonl\n",
					timedOut: false,
				};
			if (phase === "status-idle") return { code: 0, stdout: "inactive\nyes\n\n", timedOut: false };
			if (phase === "status-gone") return { code: 0, stdout: "inactive\nno\n\n", timedOut: false };
			if (phase === "read-text")
				return {
					code: 0,
					stdout: `TEXT\n${"x".repeat(3999)}😀${"z".repeat(10)}secret ${`sk-${"a".repeat(24)}`}`,
					timedOut: false,
				};
			if (phase === "read-sess")
				return { code: 0, stdout: "SESS\n/home/worker/.jabbu-workers/a/s.jsonl\n", timedOut: false };
			if (phase === "read-sess-py")
				return {
					code: 0,
					stdout: JSON.stringify({
						lines: [
							JSON.stringify({
								type: "message",
								message: { role: "assistant", content: [{ type: "text", text: "세션 백업 답" }] },
							}),
						],
					}),
					timedOut: false,
				};
			if (phase === "interrupt-ok") return { code: 0, stdout: "inactive\n", timedOut: false };
			if (phase === "interrupt-busy") return { code: 0, stdout: "active\n", timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};

		const rt = sshOmpRuntime(() => ({
			sshTarget: "node2",
			ompBin: "/home/worker/.bun/bin/omp",
			ompArgs: ["--thinking", "low"],
			secretsDir: "/home/worker/.jabbu/secrets",
			memoryHigh: "4G",
			memoryMax: "6G",
			run,
		}));

		const started = await rt.start({ ...row, worktree: "~/work" }, "지시문 본문");
		expect(started).toEqual({ ok: true, paneId: "" });
		const startCmd = calls[0]?.cmd ?? [];
		expect(startCmd.slice(0, 9)).toEqual([
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=8",
			"--",
			"node2",
			"bash",
			"-lc",
		]);
		const startScript = unquoteRemote(startCmd[9] ?? "");
		expect(startScript).toContain(
			`RAW='~/work'; case "$RAW" in "~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#~/}" ;; *) WD="$RAW" ;; esac`,
		);
		expect(startScript).toContain("-p MemoryHigh=4G -p MemoryMax=6G");
		expect(startScript).toContain("--model' 'anthropic/claude-sonnet-5'");
		expect(startScript).toContain("--append-system-prompt");
		expect(startScript).toContain("# jabbu 워커 안내");
		expect(startScript).toContain("/home/worker/.jabbu/secrets");
		expect(startScript).toContain("`task/T-20261203-01` 브랜치에만");
		expect(calls[0]?.opts.stdin).toBe("지시문 본문");

		phase = "exists-yes";
		expect(await rt.exists(row)).toEqual({ ok: true, exists: true });
		phase = "exists-fail";
		expect(await rt.exists(row)).toMatchObject({ ok: false });

		phase = "status-work";
		expect(await rt.status(row)).toEqual({
			ok: true,
			status: "working",
			sessionPath: "/home/worker/.jabbu-workers/t-20261203-01/session/a.jsonl",
		});
		phase = "status-idle";
		expect(await rt.status(row)).toEqual({ ok: true, status: "idle" });
		phase = "status-gone";
		expect(await rt.status(row)).toEqual({ ok: true, status: "gone" });

		phase = "prompt";
		expect(await rt.prompt(row, "후속 지시")).toEqual({ ok: true });
		expect(calls.at(-1)?.opts.stdin).toBe("후속 지시");

		phase = "read-text";
		const readText = await rt.read(row);
		expect(readText.ok).toBe(true);
		expect(readText.output?.length).toBeLessThanOrEqual(4000);
		expect(readText.output).not.toContain(`sk-${"a".repeat(24)}`);
		expect(/^[\uDC00-\uDFFF]/.test(readText.output ?? "")).toBe(false);

		let step = 0;
		const sessRt = sshOmpRuntime(() => ({
			sshTarget: "node2",
			run: async () => {
				step += 1;
				return step === 1
					? { code: 0, stdout: "SESS\n/home/worker/.jabbu-workers/a/s.jsonl\n", timedOut: false }
					: {
							code: 0,
							stdout: JSON.stringify({
								lines: [
									JSON.stringify({
										type: "message",
										message: { role: "assistant", content: [{ type: "text", text: "세션 백업 답" }] },
									}),
								],
							}),
							timedOut: false,
						};
			},
		}));
		expect(await sessRt.read(row)).toEqual({ ok: true, output: "세션 백업 답" });

		phase = "interrupt-ok";
		expect(await rt.interrupt(row)).toMatchObject({ confirmed: true, status: "idle" });
		phase = "interrupt-busy";
		expect(await rt.interrupt(row)).toMatchObject({ confirmed: false, status: "working" });

		phase = "close";
		expect(await rt.close(row)).toEqual({ ok: true });

		await expect(rt.exists({ ...row, agent: "bad agent!" })).rejects.toThrow("안전하지 않은 워커 이름");
	});

	test("sshOmpCheckHost reports ready or warning-only failure", async () => {
		const ok = await sshOmpCheckHost(
			"node2",
			"/home/worker/.bun/bin/omp",
			async () => ({ code: 0, stdout: "omp+systemd-run ready\n", timedOut: false }),
			5000,
		);
		expect(ok).toEqual({ ok: true, detail: "omp+systemd-run ready" });
		const bad = await sshOmpCheckHost(
			"node2",
			"omp",
			async () => ({ code: 1, stdout: "missing omp\n", timedOut: false }),
			5000,
		);
		expect(bad.ok).toBe(false);
		expect(bad.detail).toContain("(warning only)");
	});

	test("integrates with TaskLedger and buildDispatchTool without herdr", async () => {
		const db = new Database(":memory:", { strict: true });
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => NOW } });
		const transport = new FakeDiscordTransport();
		const logs: string[] = [];
		const sshCalls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			sshCalls.push(cmd);
			const script = cmd[0] === "ssh" ? unquoteRemote(cmd.at(-1) ?? "") : "";
			if (script.includes("echo YES")) return { code: 0, stdout: "NO\n", timedOut: false };
			return { code: 0, stdout: "TEXT\n원격 답", timedOut: false };
		};
		const hosts: Record<string, DispatchHostConfig> = {
			node2: {
				ssh: "node2",
				runtime: "ssh-omp",
				ompBin: "/home/worker/.bun/bin/omp",
				workDir: "/home/worker/work",
				memoryMax: "6G",
			},
			wsl: { ssh: "wsl" },
		};
		const tool = buildDispatchTool({
			originKey: "discord/ch/100",
			ompExecutable: "/usr/bin/omp",
			homeDir: "/tmp/jabbu-test",
			workspaceDir: "/tmp/jabbu-ws",
			dispatchHosts: () => hosts,
			tasks: {
				ledger,
				threadRef: () => "100:200",
				rootText: () => "원격 실행 부탁",
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				now: () => NOW,
				timezone: "Asia/Seoul",
				hostOps: () => makeHostOps(),
			},
			run,
			log: { info: (e) => logs.push(e), warn: (e) => logs.push(e) },
		});

		const started = await tool.execute(
			{
				host: "node2",
				task: "node2에서 실행해",
				taskSpec: {
					title: "node2 원격 테스트",
					risk: "L2",
					goal: "원격 실행 검증",
					scope: ["src/a.ts"],
					exclusions: ["없음"],
					acceptance: ["통과"],
					repo: "/home/worker/work/jabbu-pocket",
				},
			},
			{ signal: new AbortController().signal },
		);
		expect(started).toContain("T-20261203-01 등록·시작했습니다 (워크트리 node2:");
		expect(ledger.require("T-20261203-01").runtime).toBe("ssh-omp");
		const reloaded = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => NOW } });
		expect(reloaded.require("T-20261203-01").runtime).toBe("ssh-omp");
		expect(
			runtimeFor(reloaded.require("T-20261203-01"), { herdr: () => ({}), sshOmp: () => ({ sshTarget: "node2" }) }),
		).toBeDefined();

		const adhocStart = await tool.execute(
			{ host: "node2", name: "a1", task: "조사" },
			{ signal: new AbortController().signal },
		);
		expect(adhocStart).toContain("node2에서 a1 에이전트를 시작했습니다 (cwd /home/worker/work, ssh-omp).");
		const adhocRead = await tool.execute({ host: "node2", name: "a1" }, { signal: new AbortController().signal });
		expect(adhocRead).toContain("▸ node2/a1 최근 출력:\n원격 답");

		await expect(
			tool.execute({ host: "wsl", name: "w1", task: "go" }, { signal: new AbortController().signal }),
		).rejects.toThrow("herdr가 꺼져 있어");
		await expect(
			tool.execute({ host: "nope", name: "n1", task: "go" }, { signal: new AbortController().signal }),
		).rejects.toThrow("알 수 없는 호스트: nope");
		expect(sshCalls.length).toBeGreaterThanOrEqual(3);
	});
});
