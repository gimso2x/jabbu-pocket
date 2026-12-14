import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentKind, type JabbuConfig, loadConfig } from "../src/config";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import {
	createBotDriverFactory,
	isUnattendedOrigin,
	readBotUsageSummary,
	withUnattendedEnv,
} from "../src/daemon/bot-driver";
import type { DaemonContext } from "../src/daemon/daemon-context";
import {
	AUTONOMOUS_DIALOG_NOTICE,
	autonomousDialogAnswer,
	autonomousDialogRefusal,
	isAutonomousDialogRefused,
	PEER_DISPATCH_DENIED,
	runHostTool,
	turnAutonomyOf,
} from "../src/daemon/host-tool-run";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { botRpcEnv } from "../src/daemon/run";
import { getRuntime } from "../src/daemon/runtime";
import { DiscordChannel } from "../src/discord/channel";
import { buildDispatchTool } from "../src/dispatch/tool";
import { createLogger } from "../src/log";
import type { OmpSessionDriver } from "../src/omp/driver";
import { parseForm } from "../src/omp/form";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import type { HostResult, ProgressLag, TaskHostOps, TaskResumeOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { runtimeFor } from "../src/tasks/runtime";
import { sshOmpCheckHost, sshOmpRuntime, withWorkerFloors } from "../src/tasks/ssh-omp-runtime";
import { systemdLaunchLines } from "../src/tasks/ssh-omp-scripts";
import { AGY_DENIED_COMMANDS } from "../src/tasks/worker-tier";
import { makeHome, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("agent-runtime", () => {
	function stubConfig(overrides: Partial<JabbuConfig> = {}): JabbuConfig {
		return {
			homeDir: "/tmp/jabbu-rt-test",
			configPath: "/tmp/jabbu-rt-test/config.json",
			workspaceDir: "/tmp/jabbu-rt-test/workspace",
			ompExecutable: "/usr/bin/omp",
			channels: {},
			timezone: "Asia/Seoul",
			...overrides,
		} as JabbuConfig;
	}

	function ctxOf(overrides: Partial<JabbuConfig>): DaemonContext {
		return { options: { config: stubConfig(overrides) } } as DaemonContext;
	}

	describe("AgentRuntime registry", () => {
		test("routes undefined/omp/agy to their runtimes with expected capabilities", () => {
			const def = getRuntime(undefined);
			const omp = getRuntime("omp");
			const agy = getRuntime("agy");
			expect(def).toBe(omp);
			expect(omp.kind).toBe("omp");
			expect(omp.capabilities).toEqual({
				hostTools: true,
				hostMcp: false,
				ownerDialogs: true,
				usageMetering: true,
			});
			expect(agy.kind).toBe("agy");
			expect(agy.capabilities).toEqual({
				hostTools: true,
				hostMcp: true,
				ownerDialogs: false,
				usageMetering: false,
			});
		});

		test("throws on unknown runtime kind", () => {
			expect(() => getRuntime("unknown-kind" as AgentKind)).toThrow("unknown agent runtime");
		});

		test("preserves effectiveProviderOfOrigin behavior for omp and agy", () => {
			expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy" }), "discord/dm/1")).toBe("agy");
			expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "agy/gemini-3" }), "discord/dm/1")).toBe("agy");
			expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "anthropic/claude-x" }), "discord/dm/1")).toBe(
				"anthropic",
			);
			expect(effectiveProviderOfOrigin(ctxOf({ agent: "omp", model: "openai/gpt-5" }), "discord/dm/1")).toBe("openai");
			expect(effectiveProviderOfOrigin(ctxOf({ agent: "omp" }), "discord/dm/1")).toBeUndefined();
		});

		test("readBotUsageSummary reports agy as unmetered", async () => {
			const summary = await readBotUsageSummary(stubConfig({ agent: "agy" }), "/tmp/s/e1", "/tmp/s");
			expect(summary).toBe("agy 세션은 집계하지 않습니다");
		});
	});
});

// 프로바이더 해석: agy 기본값과 모델 접두 해석.
describe("effectiveProviderOfOrigin", () => {
	const ctxOf = (config: Record<string, unknown>): DaemonContext =>
		({
			options: { config },
			store: undefined,
			log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
		}) as unknown as DaemonContext;

	test("agy agent defaults to agy unless an explicit non-agy model is set", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "agy/gemini-3" }), "discord/dm/1")).toBe("agy");
		expect(effectiveProviderOfOrigin(ctxOf({ agent: "agy", model: "anthropic/claude-x" }), "discord/dm/1")).toBe(
			"anthropic",
		);
	});

	test("a non-agy agent resolves the plain provider and stays undefined without a model", () => {
		expect(effectiveProviderOfOrigin(ctxOf({ model: "openai/gpt-5" }), "discord/dm/1")).toBe("openai");
		expect(effectiveProviderOfOrigin(ctxOf({}), "discord/dm/1")).toBeUndefined();
	});
});

describe("ssh-omp-runtime", () => {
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
						stdout: `STATE inactive\nSESS-PATH \nTEXT\n${"x".repeat(3999)}😀${"z".repeat(10)}secret ${`sk-${"a".repeat(24)}`}`,
						timedOut: false,
					};
				if (phase === "read-sess")
					return {
						code: 0,
						stdout: "STATE inactive\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\n",
						timedOut: false,
					};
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
				`RAW='~/work'; case "$RAW" in "~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#"~/"}" ;; *) WD="$RAW" ;; esac`,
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
						? { code: 0, stdout: "STATE inactive\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\n", timedOut: false }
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

		test("an owner --append-system-prompt still carries the worker floors (r63 fresh-owner-code F1)", async () => {
			const calls: Array<{ cmd: string[]; opts: RunProcessOptions }> = [];
			const run: ProcessRunner = async (cmd, opts) => {
				calls.push({ cmd, opts });
				return { code: 0, stdout: "", timedOut: false };
			};
			const rt = sshOmpRuntime(() => ({
				sshTarget: "node2",
				ompBin: "/home/worker/.bun/bin/omp",
				ompArgs: ["--append-system-prompt", "OWNER RULES"],
				secretsDir: "/home/worker/.jabbu/secrets",
				run,
			}));
			expect(await rt.start({ ...row, worktree: "~/work" }, "지시문 본문")).toEqual({ ok: true, paneId: "" });
			const startScript = unquoteRemote(calls[0]?.cmd[9] ?? "");
			// One combined flag: the owner's text and the floors in a single value (safe under either omp
			// duplicate-flag semantic), so the ssh-omp worker keeps the floors a herdr start always applies.
			expect(startScript.match(/--append-system-prompt/g)).toHaveLength(1);
			expect(startScript).toContain("OWNER RULES");
			expect(startScript).toContain("# jabbu 워커 안내");
			expect(startScript).toContain("`task/T-20261203-01` 브랜치에만");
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
				// The preflight health script: answer with the asked directory, as a real host's `realpath` would.
				if (script.includes("PROFILE") && script.includes("--version")) {
					const asked = /RAW='([^']*)'/.exec(script)?.[1] ?? "";
					const cwd = asked.startsWith("/") ? asked : "/home/worker/work";
					return {
						code: 0,
						stdout: `OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`,
						timedOut: false,
					};
				}
				return { code: 0, stdout: "STATE inactive\nSESS-PATH \nTEXT\n원격 답", timedOut: false };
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

	describe("sshOmpRuntime lifecycle (r51 F4-F7)", () => {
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

		/** A fake ssh that records each remote script and answers by `answer`. */
		function recording(answer: (script: string, step: number) => RunProcessResult) {
			const scripts: string[] = [];
			let step = 0;
			const run: ProcessRunner = async (cmd) => {
				const script = cmd[0] === "ssh" ? unquoteRemote(cmd.at(-1) ?? "") : "";
				scripts.push(script);
				step += 1;
				return answer(script, step);
			};
			return { run, scripts };
		}

		const rtOf = (run: ProcessRunner) =>
			sshOmpRuntime(() => ({ sshTarget: "node2", ompBin: "/home/worker/.bun/bin/omp", run }));

		test("interrupt clears pending before SIGINT, stops detached, and close clears pending too (F4, F5)", async () => {
			const { run, scripts } = recording(() => ({ code: 0, stdout: "inactive\n", timedOut: false }));
			const rt = rtOf(run);
			expect(await rt.interrupt(row)).toMatchObject({ confirmed: true, status: "idle" });
			const interruptScript = scripts[0] ?? "";
			const clearAt = interruptScript.indexOf('rm -f "$DIR/pending/"*.txt');
			const sigintAt = interruptScript.indexOf("kill -s SIGINT");
			expect(clearAt).toBeGreaterThan(-1);
			expect(sigintAt).toBeGreaterThan(-1);
			expect(clearAt).toBeLessThan(sigintAt);
			expect(interruptScript).toContain("systemctl --user stop --no-block");
			expect(interruptScript).not.toContain('systemctl --user stop "');
			// The outcome is the state re-read at the end, not the ssh call's own fate.
			expect(interruptScript.trimEnd().split("\n").at(-1)).toContain("ActiveState --value");

			const closed = recording(() => ({ code: 0, stdout: "", timedOut: false }));
			expect(await rtOf(closed.run).close(row)).toEqual({ ok: true });
			expect(closed.scripts[0]).toContain('rm -f "$DIR/pending/"*.txt');
		});

		test("start keeps a queued unconfirmed prompt: the runner drains it after the resume prompt (r69 F3)", async () => {
			// A tiny pending-dir model: the fake applies the script's file moves to a set, so the test sees what
			// survives start() instead of only what the script says.
			const pending = new Set<string>();
			const apply = (script: string): void => {
				for (const line of script.split("\n")) {
					const moved = /^mv "\$DIR\/pending\/([^"]+)" "\$DIR\/pending\/([^"]+)"$/.exec(line.trim());
					if (moved !== null && moved[2] !== undefined) pending.add(moved[2]);
					if (line.includes('rm -f "$DIR/pending/"*.txt')) pending.clear();
				}
			};
			const run: ProcessRunner = async (cmd) => {
				const script = cmd[0] === "ssh" ? unquoteRemote(cmd.at(-1) ?? "") : "";
				apply(script);
				if (script.includes("0000-start")) return { code: 0, stdout: "", timedOut: false };
				if (script.includes('cat > "$DIR/pending/')) return { code: 255, stdout: "QUEUED\n", timedOut: false };
				if (script.includes("ActiveState")) return { code: 0, stdout: "inactive\n", timedOut: false };
				return { code: 0, stdout: "", timedOut: false };
			};
			const rt = rtOf(run);
			// The prompt queues first, then its relaunch fails: delivered-but-unstarted, not undelivered.
			const queued = await rt.prompt(row, "followup while dead");
			expect(queued).toEqual({
				ok: false,
				error: expect.stringContaining("queued but relaunch failed"),
				unconfirmed: true,
			});
			expect(pending.size).toBe(1);
			const started = await rt.start(row, "resume prompt");
			expect(started).toEqual({ ok: true, paneId: "" });
			// The queued prompt survives start(); the resume prompt sorts first (0000-) and drains after it.
			expect(pending.has("0000-start.txt")).toBe(true);
			expect(pending.size).toBe(2);
			// interrupt/close still wipe: the same model shows the queued file gone after either.
			expect(await rt.interrupt(row)).toMatchObject({ confirmed: true });
			expect(pending.size).toBe(0);
		});

		test("close stops detached and decides from the state re-read, like interrupt (r56 D-F1)", async () => {
			const { run, scripts } = recording(() => ({ code: 0, stdout: "inactive\n", timedOut: false }));
			expect(await rtOf(run).close(row)).toEqual({ ok: true });
			const script = scripts[0] ?? "";
			expect(script).toContain('rm -f "$DIR/pending/"*.txt');
			expect(script).toContain("systemctl --user stop --no-block");
			expect(script).not.toContain('systemctl --user stop "');
			// The outcome is the state re-read at the end, not the ssh call's own fate.
			expect(script.trimEnd().split("\n").at(-1)).toContain("ActiveState --value");

			// A unit still active after the bounded wait is a real failure, not a timeout misreport.
			const busy = recording(() => ({ code: 0, stdout: "active\n", timedOut: false }));
			expect(await rtOf(busy.run).close(row)).toEqual({
				ok: false,
				error: expect.stringContaining("still active"),
			});
		});

		test("interrupt still reports the re-read state when the unit stays active (F5)", async () => {
			const { run } = recording(() => ({ code: 0, stdout: "active\n", timedOut: false }));
			expect(await rtOf(run).interrupt(row)).toMatchObject({ confirmed: false, status: "working" });
		});

		test("interrupt treats a deactivating unit as still running, not stopped (r73 F5)", async () => {
			const { run } = recording(() => ({ code: 0, stdout: "deactivating\n", timedOut: false }));
			expect(await rtOf(run).interrupt(row)).toMatchObject({
				confirmed: false,
				status: "working",
				text: expect.stringContaining("deactivating"),
			});
		});

		test("close fails while the unit is still deactivating (r73 F5)", async () => {
			const { run } = recording(() => ({ code: 0, stdout: "deactivating\n", timedOut: false }));
			expect(await rtOf(run).close(row)).toEqual({
				ok: false,
				error: expect.stringContaining("still deactivating"),
			});
		});

		test("the stop waits read ActiveState until inactive, with a 15 s budget (r73 F5)", async () => {
			const { run, scripts } = recording(() => ({ code: 0, stdout: "inactive\n", timedOut: false }));
			expect(await rtOf(run).interrupt(row)).toMatchObject({ confirmed: true, status: "idle" });
			const interruptScript = scripts[0] ?? "";
			// 10 s after the SIGINT, then a detached stop and 5 s more: `is-active` is already false while the unit
			// is still deactivating, so neither wait can use it.
			expect(interruptScript).toContain("seq 1 50");
			expect(interruptScript).toContain("seq 1 25");
			expect(interruptScript).toContain('case "$s" in inactive|failed) break');
			expect(interruptScript).not.toContain(`is-active -q "\${unit}" || break`);

			const closed = recording(() => ({ code: 0, stdout: "inactive\n", timedOut: false }));
			expect(await rtOf(closed.run).close(row)).toEqual({ ok: true });
			expect(closed.scripts[0]).toContain("seq 1 75");
			expect(closed.scripts[0]).toContain('case "$s" in inactive|failed) break');

			// The launch wait gets the same 15 s grace: a unit still shutting down must not fail the next start.
			const launch = systemdLaunchLines("jabbu-w-t-20261203-01.service", "");
			expect(launch).toContain("seq 1 150");
			expect(launch).toContain("deactivating");
		});

		test("read does not serve the previous turn's answer while a run is in flight (F6)", async () => {
			const sessionJson = (text: string) =>
				JSON.stringify({
					lines: [
						JSON.stringify({
							type: "message",
							message: { role: "assistant", content: [{ type: "text", text }] },
						}),
					],
				});
			// Unit active: the TEXT payload is stale, so the session tail wins.
			const active = recording((_script, step) =>
				step === 1
					? {
							code: 0,
							stdout: "STATE active\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\nTEXT\n이전 턴 답",
							timedOut: false,
						}
					: { code: 0, stdout: sessionJson("진행 중 답"), timedOut: false },
			);
			expect(await rtOf(active.run).read(row)).toEqual({ ok: true, output: "진행 중 답" });
			// Unit idle: the TEXT payload is the completed turn's answer.
			const idle = recording(() => ({
				code: 0,
				stdout: "STATE inactive\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\nTEXT\n완료된 답",
				timedOut: false,
			}));
			expect(await rtOf(idle.run).read(row)).toEqual({ ok: true, output: "완료된 답" });
			// Unit active with no session yet: an empty answer, not the stale one.
			const starting = recording(() => ({
				code: 0,
				stdout: "STATE active\nSESS-PATH \nTEXT\n이전 턴 답",
				timedOut: false,
			}));
			expect(await rtOf(starting.run).read(row)).toEqual({ ok: true, output: "" });
		});

		test("prompt reports a queued prompt with a failed relaunch as unconfirmed, not as a failed delivery (F7)", async () => {
			// The `mv` landed (QUEUED printed) but `systemd-run` failed: delivered, start unconfirmed.
			const queued = recording(() => ({
				code: 1,
				stdout: "QUEUED\n",
				stderr: "systemd-run: Failed to start unit: Unit jabbu-w-t-20261203-01.service already exists.",
				timedOut: false,
			}));
			const rt = rtOf(queued.run);
			expect(await rt.prompt(row, "후속 지시")).toEqual({
				ok: false,
				error: expect.stringContaining("queued but relaunch failed"),
				unconfirmed: true,
			});
			const script = queued.scripts[0] ?? "";
			expect(script.indexOf('mv "$DIR/pending/')).toBeLessThan(script.indexOf('printf "QUEUED'));
			expect(script.indexOf('printf "QUEUED')).toBeLessThan(script.indexOf("systemd-run"));

			// The queue itself failed (no QUEUED marker): a plain failure, nothing delivered.
			const failed = recording(() => ({ code: 1, stdout: "", stderr: "mkdir: Permission denied", timedOut: false }));
			expect(await rtOf(failed.run).prompt(row, "후속 지시")).toEqual({
				ok: false,
				error: expect.stringContaining("ssh-omp prompt failed"),
			});

			// The happy path still reports ok.
			const ok = recording(() => ({ code: 0, stdout: "QUEUED\n", timedOut: false }));
			expect(await rtOf(ok.run).prompt(row, "후속 지시")).toEqual({ ok: true });
		});

		test("the launch wait covers a deactivating unit, not just an active one (F7)", async () => {
			const { run, scripts } = recording(() => ({ code: 0, stdout: "QUEUED\n", timedOut: false }));
			expect(await rtOf(run).prompt(row, "후속 지시")).toEqual({ ok: true });
			expect(scripts[0]).toContain("deactivating");
			expect(scripts[0]).not.toContain(`is-active -q "\${unit}" || break`);
		});
	});

	describe("withWorkerFloors (r63 fresh-owner-code F1)", () => {
		test("plain args gain the flag with the floors", () => {
			expect(withWorkerFloors(["--thinking", "low"], "FLOORS")).toEqual([
				"--thinking",
				"low",
				"--append-system-prompt",
				"FLOORS",
			]);
			expect(withWorkerFloors(undefined, "FLOORS")).toEqual(["--append-system-prompt", "FLOORS"]);
		});

		test("an owner flag keeps its value and the floors join it in the one flag", () => {
			expect(withWorkerFloors(["--append-system-prompt", "OWNER RULES"], "FLOORS")).toEqual([
				"--append-system-prompt",
				"OWNER RULES\n\nFLOORS",
			]);
			expect(
				withWorkerFloors(["--prewalk", "--append-system-prompt", "OWNER RULES", "--model", "x"], "FLOORS"),
			).toEqual(["--prewalk", "--append-system-prompt", "OWNER RULES\n\nFLOORS", "--model", "x"]);
		});

		test("the `--flag=value` form combines in place", () => {
			expect(withWorkerFloors(["--append-system-prompt=OWNER RULES"], "FLOORS")).toEqual([
				"--append-system-prompt=OWNER RULES\n\nFLOORS",
			]);
		});

		test("duplicate owner flags combine into the last one, so last-wins keeps the floors (r65 fresh-owner-code F5)", () => {
			expect(withWorkerFloors(["--append-system-prompt", "FIRST", "--append-system-prompt", "LAST"], "FLOORS")).toEqual(
				["--append-system-prompt", "FIRST", "--append-system-prompt", "LAST\n\nFLOORS"],
			);
			expect(withWorkerFloors(["--append-system-prompt=FIRST", "--append-system-prompt=LAST"], "FLOORS")).toEqual([
				"--append-system-prompt=FIRST",
				"--append-system-prompt=LAST\n\nFLOORS",
			]);
			// A trailing duplicate with no usable value still gets the floors on a third flag, which wins under last-wins.
			expect(withWorkerFloors(["--append-system-prompt", "FIRST", "--append-system-prompt"], "FLOORS")).toEqual([
				"--append-system-prompt",
				"FIRST",
				"--append-system-prompt",
				"--append-system-prompt",
				"FLOORS",
			]);
		});

		test("a flag with no usable value still gets the floors on a second flag", () => {
			expect(withWorkerFloors(["--append-system-prompt"], "FLOORS")).toEqual([
				"--append-system-prompt",
				"--append-system-prompt",
				"FLOORS",
			]);
			expect(withWorkerFloors(["--append-system-prompt", "--model", "x"], "FLOORS")).toEqual([
				"--append-system-prompt",
				"--model",
				"x",
				"--append-system-prompt",
				"FLOORS",
			]);
		});
	});
});

describe("unattended-guards", () => {
	function rowOf(overrides: Partial<InboundRow> = {}): InboundRow {
		return {
			platformMessageId: "m-1",
			originKey: "discord/ch/1",
			epoch: 1,
			textRef: "hi",
			state: "dispatched",
			createdAt: 1_000,
			dispatchedAt: 1_000,
			opRef: "op-1",
			entryCursor: null,
			threadRef: "1:1",
			peerUserId: null,
			uncertainReason: null,
			uncertainAt: null,
			injected: false,
			...overrides,
		};
	}

	describe("unattended guards", () => {
		test("AGY_DENIED_COMMANDS blocks gh write commands and gh api", () => {
			for (const cmd of ["gh pr merge", "gh pr close", "gh release", "gh repo delete", "gh api"] as const) {
				expect(AGY_DENIED_COMMANDS).toContain(cmd);
			}
		});

		test("isUnattendedOrigin and createBotDriverFactory mark monitor, task and lane origins as OMP_UNATTENDED=1", () => {
			expect(isUnattendedOrigin("monitor/m-1")).toBe(true);
			expect(isUnattendedOrigin("jabbu/task/t-1")).toBe(true);
			expect(isUnattendedOrigin("jabbu/work/lane-1")).toBe(true);
			expect(isUnattendedOrigin("discord/dm/123")).toBe(false);
			expect(withUnattendedEnv(botRpcEnv(undefined, {}), true).env.OMP_UNATTENDED).toBe("1");
			expect(withUnattendedEnv(botRpcEnv(undefined, {}), false).env.OMP_UNATTENDED).toBeUndefined();

			const home = makeHome("jabbu-unattended-");
			try {
				const seen: Array<{ origin: string; env: Record<string, string> }> = [];
				const factory = createBotDriverFactory({
					getConfig: () => home.config,
					secretsDir: join(home.dir, "secrets"),
					personaFiles: {
						persona: join(home.dir, "workspace", "persona.md"),
						soul: join(home.dir, "workspace", "soul.md"),
						owner: join(home.dir, "workspace", "owner.md"),
						secrets: { secretsDir: join(home.dir, "secrets"), configFile: join(home.dir, "config.json") },
					},
					onPersonaError: () => undefined,
					clock: { now: () => 1_000 },
					log: createLogger({ clock: { now: () => 1_000 }, sink: () => undefined, redact }),
					ompModel: { provider: "openai", model: "gpt-5" },
					cwdFor: () => home.dir,
					peerTouched: () => false,
					floorsSurfaceFor: () => ({}),
					hostToolsFor: () => [],
					answerDialogsFor: () => undefined,
					rotationContextFor: () => null,
					botRpcEnv: (profile) => botRpcEnv(profile, {}),
					taskDriver: (origin, _dir, rpcEnv) => {
						seen.push({ origin, env: rpcEnv.env });
						return {} as OmpSessionDriver;
					},
				});

				factory("jabbu/task/t-1", join(home.dir, "s-task"));
				expect(seen[0]?.env.OMP_UNATTENDED).toBe("1");
			} finally {
				home.remove();
			}
		});

		test("peer and injected turns block ask/form and peer dispatch via store ledger, and clear on owner steer", async () => {
			const home = makeHome("jabbu-store-autonomy-");
			const store = openStore({
				path: join(home.dir, "jabbu.db"),
				clock: { now: () => 1_000 },
				timezone: "Asia/Seoul",
				redact,
			});
			try {
				const origin = "discord/ch/1";
				store.ensureOrigin(origin, join(home.dir, "sess"));

				// 1. Peer turn
				store.recordInbound({
					platformMessageId: "m-peer",
					originKey: origin,
					textRef: "review",
					threadRef: "1:1",
					peerUserId: "peer-1",
				});
				store.markDispatched("m-peer", { opRef: "op-peer", entryCursor: null });
				const peerBox = {
					turnOpRef: "op-peer",
					trackHostTool: <T>(fn: () => Promise<T>) => fn(),
				} as unknown as Parameters<typeof runHostTool>[0];

				expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: true, peer: true });
				expect(isAutonomousDialogRefused(store, peerBox, origin, "ask")).toBe(true);
				expect(isAutonomousDialogRefused(store, peerBox, origin, "form")).toBe(true);
				expect(isAutonomousDialogRefused(store, peerBox, origin, "select")).toBe(false);
				await expect(
					runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store }),
				).rejects.toThrow(PEER_DISPATCH_DENIED);
				await expect(
					runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_request_approval", store }),
				).resolves.toBe("ok");

				// Owner steer clears autonomy.
				store.recordInbound({ platformMessageId: "m-steer", originKey: origin, textRef: "go", threadRef: "1:1" });
				store.markDispatched("m-steer", { opRef: "op-peer", entryCursor: null });
				expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: false, peer: false });
				expect(isAutonomousDialogRefused(store, peerBox, origin, "ask")).toBe(false);
				await expect(
					runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store }),
				).resolves.toBe("ok");

				// 2. Injected turn
				store.recordInbound({
					platformMessageId: "m-inj",
					originKey: origin,
					textRef: "[자동 후속] done",
					threadRef: "1:2",
					injected: true,
				});
				store.markDispatched("m-inj", { opRef: "op-inj", entryCursor: null });
				const injBox = {
					turnOpRef: "op-inj",
					trackHostTool: <T>(fn: () => Promise<T>) => fn(),
				} as unknown as Parameters<typeof runHostTool>[0];

				expect(turnAutonomyOf(store, injBox, origin)).toEqual({ autonomous: true, peer: false });
				expect(isAutonomousDialogRefused(store, injBox, origin, "ask")).toBe(true);
				expect(isAutonomousDialogRefused(store, injBox, origin, "form")).toBe(true);
				const injAsk = {
					method: "ask" as const,
					id: "q",
					questions: [{ id: "a", question: "?", options: [{ label: "예" }] }],
				};
				expect(autonomousDialogRefusal(store, injBox, origin, injAsk)).toEqual({
					answers: [{ id: "a", selectedOptions: [], customInput: AUTONOMOUS_DIALOG_NOTICE }],
				});
				expect(autonomousDialogRefusal(store, peerBox, origin, injAsk)).toBeUndefined();
				await expect(
					runHostTool(injBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store }),
				).resolves.toBe("ok");

				// Fake unit check with rowOf helper.
				const fakeStore = { listInbound: () => [rowOf({ peerUserId: "p", opRef: "op-1" })] };
				expect(turnAutonomyOf(fakeStore, { turnOpRef: "op-1" }, origin)).toEqual({ autonomous: true, peer: true });
			} finally {
				store.close();
				home.remove();
			}
		});

		test("a refused autonomous ask/form is answered with the notice as free text, never cancelled (cancel aborts the turn)", () => {
			expect(
				autonomousDialogAnswer({
					method: "ask",
					id: "d1",
					questions: [
						{ id: "a", question: "레인으로 열까요?", options: [{ label: "예" }, { label: "아니오" }], recommended: 0 },
						{ id: "b", question: "어느 쪽?", options: [{ label: "왼쪽" }], multi: true },
					],
				}),
			).toEqual({
				answers: [
					{ id: "a", selectedOptions: [], customInput: AUTONOMOUS_DIALOG_NOTICE },
					{ id: "b", selectedOptions: [], customInput: AUTONOMOUS_DIALOG_NOTICE },
				],
			});

			const form = parseForm(
				'<form><fieldset><legend>진행?</legend><label><input type="radio" name="go" value="yes" checked> 예</label><label><input type="radio" name="go" value="no"> 아니오</label></fieldset>' +
					'<fieldset><legend>대상</legend><label><input type="checkbox" name="what" value="x"> X</label><label><input type="checkbox" name="what" value="y"> Y</label></fieldset>' +
					'<label>메모 <input type="text" name="note"></label></form>',
			);
			if (form === undefined) throw new Error("form did not parse");
			expect(autonomousDialogAnswer({ method: "form", id: "d2", form })).toEqual({
				data: { go: AUTONOMOUS_DIALOG_NOTICE, what: [AUTONOMOUS_DIALOG_NOTICE], note: AUTONOMOUS_DIALOG_NOTICE },
			});

			expect(autonomousDialogAnswer({ method: "confirm", id: "d3", title: "t", message: "m" })).toBeUndefined();
		});
	});
});
