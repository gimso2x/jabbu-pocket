import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import type { BranchRule, WorkerAgyConfig } from "../src/config";
import type { DispatchPoolConfig } from "../src/config-dispatch-hosts";
import { openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { dispatchToolOf } from "../src/daemon/daemon-dispatch-tool";
import { DiscordChannel } from "../src/discord/channel";
import type { HerdrBoardConfig } from "../src/dispatch/board";
import { buildDispatchTool } from "../src/dispatch/tool";
import { WORKER_CALL_TIMEOUT_MS } from "../src/dispatch/worker-status";
import type { TaskRisk } from "../src/lane-meta-deps";
import { createLogger } from "../src/log";
import type { LaneModelTiers } from "../src/model-tiers";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import type { ApprovalDetail, ApprovalResult } from "../src/safety/approval";
import type { HostToolDef } from "../src/safety/host-tools";
import type { WorkerPromptInput } from "../src/store/db-rows";
import { type TaskJudgement, taskChecksOf } from "../src/tasks/checker";
import { acceptanceItems, docsDirOf, docsDirUnder } from "../src/tasks/docs";
import {
	createTaskHostOps,
	type HostResult,
	type ProgressLag,
	type TaskHostOps,
	type TaskResumeOps,
} from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import { buildAcceptedCard, buildAutoLandCard, buildReachedCard } from "../src/tasks/notify";
import { herdrRuntime, type TaskMailboxPort } from "../src/tasks/runtime";
import { agySecretsDirs, agySettings, resolveWorkerTier } from "../src/tasks/worker-tier";
import { diskHeadroom, type HostLoadReader, IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { ROOMY_STATFS } from "./helpers/disk";
import { git, makeRepo } from "./helpers/git-fixtures";
import { fakeMailbox } from "./helpers/local-task";
import { assertAsyncProp } from "./helpers/prop";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-dispatch", () => {
	const tempDir = useTempDirs();

	/** The [TASK] prompt after the worker floors that lead every herdr start's first prompt (`startHerdrAgent`). */
	const afterFloors = (prompt: string): string => {
		const bounds = prompt.indexOf("## 워커 범위");
		const at = bounds === -1 ? -1 : prompt.indexOf("\n\n", bounds);
		return at === -1 ? prompt : prompt.slice(at + 2);
	};

	const NOW = Date.parse("2026-10-26T06:00:00Z");
	/** The worktree's HEAD right after creation: what a start stores as the row's `baseSha`. */
	const BASE_SHA = "e".repeat(40);
	const GOOD_SPEC = {
		title: "로그 회전",
		risk: "L2",
		goal: "로그 회전을 넣는다",
		scope: ["src/log.ts"],
		exclusions: ["배포"],
		acceptance: ["회전 테스트가 통과한다", "README에 설명이 있다"],
		repo: "/r/repo",
		background: "배경",
	};

	/** Inverse of remoteShellQuote: what the remote POSIX shell makes of one single-quoted word (bare words pass through). */
	function unquoteRemote(word: string): string {
		return word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
	}

	interface FakeHost extends TaskHostOps, TaskResumeOps {
		files: Map<string, string>;
		existing: Set<string>;
		calls: string[];
		/** The `base` each `createWorktree` call asked for. */
		bases: Array<string | undefined>;
		failCreate?: string;
		failCommit?: string;
		/** A PROGRESS.md read answers this failure. */
		failProgressRead?: string;
		/** Directories `removeRecords` was asked to remove. */
		removedRecords: string[];
		/** What `progressLag` answers; an Error is thrown. */
		lag: HostResult<ProgressLag> | Error;
	}

	function fakeHost(): FakeHost {
		const host: FakeHost = {
			files: new Map(),
			existing: new Set(),
			calls: [],
			bases: [],
			removedRecords: [],
			lag: { ok: true, value: { progressCommit: "abc1234", codeCommitsSince: 0, progressDirty: false, otherDirty: 0 } },
			async pathExists(path): Promise<HostResult<boolean>> {
				return { ok: true, value: host.existing.has(path) };
			},
			async createWorktree(input) {
				host.calls.push(`create ${input.worktree} ${input.branch}`);
				host.bases.push(input.base);
				if (host.failCreate !== undefined) return { ok: false, error: host.failCreate };
				host.existing.add(input.worktree);
				return { ok: true, value: null };
			},
			async removeWorktree(input) {
				host.calls.push(`remove ${input.worktree}`);
				host.existing.delete(input.worktree);
			},
			async writeFile(path, content) {
				host.files.set(path, content);
				return { ok: true, value: null };
			},
			async readBytes(path) {
				const text = host.files.get(path);
				return { ok: true, value: text === undefined ? undefined : Buffer.from(text) };
			},
			async readFile(path) {
				if (host.failProgressRead !== undefined && path.endsWith("/PROGRESS.md"))
					return { ok: false, error: host.failProgressRead };
				return { ok: true, value: host.files.get(path) };
			},
			async progressLag() {
				if (host.lag instanceof Error) throw host.lag;
				return host.lag;
			},
			async readPlan(path, worktree) {
				return { ok: true, value: host.files.get(`${worktree}/${path}`) };
			},
			async removeRecords(dir) {
				host.removedRecords.push(dir);
				for (const key of [...host.files.keys()]) if (key.startsWith(`${dir}/`)) host.files.delete(key);
			},
			async commitOnTaskBranch() {
				return "ok" as const;
			},
			async commitDocs(input) {
				host.calls.push(`commit ${input.worktree} ${input.taskId} [${[...host.files.keys()].length} files]`);
				if (host.failCommit !== undefined) return { ok: false, error: host.failCommit };
				return { ok: true, value: "abc1234" };
			},
			async runCheck() {
				throw new Error("dispatch never runs checks");
			},
			async headOf() {
				return { sha: BASE_SHA, clean: true };
			},
			async branchDiff() {
				throw new Error("dispatch never reads the branch diff");
			},
		};
		return host;
	}

	interface Harness {
		tool: HostToolDef;
		ledger: TaskLedger;
		transport: FakeDiscordTransport;
		host: FakeHost;
		herdr: string[][];
		agents: Set<string>;
		failAgentStart: { value: boolean };
		/** The first prompt of a start (no `--wait`) exits 1 after the agent started. */
		failFirstPrompt: { value: boolean };
		/** Follow-up prompts (`--wait`) end in herdr's `agent_prompt_stalled`: delivered, start unseen. */
		promptStalled: { value: boolean };
		approvals: Array<{ summary: string; detail: ApprovalDetail }>;
		db: Database;
		/** Every log line the tool wrote (event and fields, JSON). */
		logs: string[];
		/** Every prompt the tool handed to `recordPrompt` (dashboard 마지막 지시). */
		prompts: WorkerPromptInput[];
		/** The `timeoutMs` each process run was given. */
		timeouts: Array<number | undefined>;
	}

	function harness(
		options: {
			threadRef?: string | undefined;
			withTasks?: boolean;
			board?: HerdrBoardConfig;
			/** What the owner's approval card answers; absent → the tool has no approver. */
			approval?: ApprovalResult;
			/** Free space the start sees under the repo's parent; absent → the real filesystem (`/r` does not exist). */
			disk?: { freeBytes: number; totalBytes: number; asked: string[] };
			/** A provider quota hold every new [TASK] start sees; absent → no quota gate. */
			quota?: string;
			/** A provider quota hold for one model (`quota` covers the rest); absent → `quota` alone. */
			quotaFor?: (model: string | undefined) => string | undefined;
			/** The start-capacity memory readers a local [TASK] start sees; absent → an idle host (never this machine's). */
			hostLoad?: Partial<HostLoadReader>;
			/** Config `dispatchPool`; absent → no pool (every start stays local and is never refused by it). */
			pool?: DispatchPoolConfig;
			/** Config `workerOmpArgs`. */
			workerOmpArgs?: string[];
			/** Config `dispatchHosts.wsl.ompArgs`. */
			wslOmpArgs?: string[];
			/** Real host ops (a git-backed start) instead of the fake host. */
			hostOps?: TaskHostOps & TaskResumeOps;
			/** Config `dispatchHosts.wsl.branchRules`. */
			wslBranchRules?: BranchRule[];
			/** The inbound ledger has no [TASK] root text, so context.md takes `task`. */
			noRoot?: boolean;
			/** Config `lanes.models` as the daemon holds it: `current` may be swapped between calls (a reload). */
			models?: { current: LaneModelTiers | undefined };
			/** Config `workerAgy` as the daemon holds it (live). */
			agy?: WorkerAgyConfig;
			/** Config `recordsRepo`: the documents are kept outside the worktree (records mode); a getter is the daemon's live read. */
			recordsRepo?: string | (() => string | undefined);
			/** The daemon's Mailbox port: a new local non-agy task runs headless. */
			headless?: TaskMailboxPort;
			/** Config without `herdr`; the fake runner then throws on any herdr command. */
			noHerdr?: boolean;
		} = {},
	): Harness {
		const db = new Database(":memory:", { strict: true });
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => NOW } });
		const transport = new FakeDiscordTransport();
		const host = fakeHost();
		const logs: string[] = [];
		const record = (event: string, fields?: Record<string, unknown>) => logs.push(JSON.stringify({ event, fields }));
		const approvals: Harness["approvals"] = [];
		const herdr: string[][] = [];
		const agents = new Set<string>();
		const failAgentStart = { value: false };
		const failFirstPrompt = { value: false };
		const promptStalled = { value: false };
		const prompts: WorkerPromptInput[] = [];
		const timeouts: Array<number | undefined> = [];
		const run: ProcessRunner = async (cmd, opts) => {
			timeouts.push(opts?.timeoutMs);
			if (options.noHerdr === true && cmd.some((word) => word.endsWith("herdr"))) {
				throw new Error(`herdr must not run: ${cmd.join(" ")}`);
			}
			// Over ssh every remote word is single-quoted (or a bare `~`); record the words the remote shell would see.
			const sshAt = cmd[0] === "ssh" ? cmd.indexOf("--") + 1 : -1;
			const args = sshAt >= 0 ? cmd.slice(sshAt + 1).map(unquoteRemote) : cmd;
			herdr.push(sshAt >= 0 ? [...cmd.slice(0, sshAt + 1), ...args] : cmd);
			const ok = (stdout = "{}") => ({ code: 0, stdout, timedOut: false });
			if (args[1] === "agent" && args[2] === "list") {
				return ok(JSON.stringify({ result: { agents: [...agents].map((name) => ({ name })) } }));
			}
			if (args[1] === "workspace" && args[2] === "list") return ok(JSON.stringify({ result: { workspaces: [] } }));
			if ((args[1] === "workspace" || args[1] === "tab") && args[2] === "create") {
				return ok(
					JSON.stringify({
						result: { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } },
					}),
				);
			}
			if (args[1] === "agent" && args[2] === "prompt" && args.includes("--wait") && promptStalled.value) {
				const stderr = JSON.stringify({ error: { code: "agent_prompt_stalled", message: "no start seen" } });
				return { code: 1, stdout: "", stderr, timedOut: false };
			}
			if (args[1] === "agent" && args[2] === "prompt" && failFirstPrompt.value) {
				failFirstPrompt.value = false;
				return { code: 1, stdout: "", stderr: "boom", timedOut: false };
			}
			if (args[1] === "agent" && args[2] === "start") {
				if (failAgentStart.value) return { code: 1, stdout: "boom", timedOut: false };
				agents.add(args[3] as string);
			}
			// The preflight health script: answer with the asked directory, as a real host's `realpath` would, so the
			// start proceeds in it (an unparsable answer would take the resolve path instead).
			if (args[0] === "bash" && args[2] !== undefined) {
				const script = args[2];
				if (script.includes("PROFILE") && script.includes("--version")) {
					const asked = /RAW='([^']*)'/.exec(script)?.[1] ?? "";
					const cwd = asked.startsWith("/") ? asked : "/r";
					return ok(`OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`);
				}
				if (script.includes("realpath --")) {
					return ok(/RAW='([^']*)'/.exec(script)?.[1] ?? "");
				}
			}
			return ok();
		};
		const tool = buildDispatchTool({
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			ompExecutable: "omp",
			homeDir: "/home",
			workspaceDir: "/ws",
			...(options.noHerdr === true ? {} : { herdr: {} }),
			dispatchHosts: () => ({
				wsl: {
					ssh: "wsl-ssh",
					workDir: "/r",
					...(options.wslOmpArgs === undefined ? {} : { ompArgs: options.wslOmpArgs }),
					...(options.wslBranchRules === undefined ? {} : { branchRules: options.wslBranchRules }),
				},
			}),
			...(options.pool === undefined ? {} : { dispatchPool: () => options.pool }),
			...(options.workerOmpArgs === undefined ? {} : { workerOmpArgs: options.workerOmpArgs }),
			...(options.models === undefined ? {} : { laneModels: () => options.models?.current }),
			...(options.agy === undefined ? {} : { workerAgy: () => options.agy }),
			run,
			log: { info: record, warn: record },
			recordPrompt: (input) => prompts.push(input),
			...(options.board === undefined ? {} : { herdrBoard: options.board }),
			...(options.approval === undefined
				? {}
				: {
						approve: async (summary: string, detail: ApprovalDetail) => {
							approvals.push({ summary, detail });
							return options.approval as ApprovalResult;
						},
					}),
			...(options.withTasks === false
				? {}
				: {
						tasks: {
							ledger,
							timezone: "Asia/Seoul",
							threadRef: () => ("threadRef" in options ? options.threadRef : "111111111111111111:222222222222222222"),
							rootText: () => (options.noRoot === true ? undefined : "[TASK] L2 로그 회전\n목표: 회전"),
							channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
							now: () => NOW,
							hostOps: () => options.hostOps ?? host,
							...(options.headless === undefined ? {} : { headless: options.headless }),
							...(options.recordsRepo === undefined ? {} : { recordsRepo: options.recordsRepo }),
							hostLoad: options.hostLoad ?? IDLE_HOST_LOAD,
							diskHeadroom:
								options.disk === undefined
									? (path: string) => diskHeadroom(path, ROOMY_STATFS)
									: (path: string) => {
											const disk = options.disk as NonNullable<typeof options.disk>;
											disk.asked.push(path);
											return { path, freeBytes: disk.freeBytes, totalBytes: disk.totalBytes };
										},
							...(options.quota === undefined && options.quotaFor === undefined
								? {}
								: { quotaRefusal: (model: string | undefined) => options.quotaFor?.(model) ?? options.quota }),
						},
					}),
		});
		return {
			tool,
			ledger,
			transport,
			host,
			herdr,
			agents,
			failAgentStart,
			failFirstPrompt,
			promptStalled,
			approvals,
			db,
			logs,
			prompts,
			timeouts,
		};
	}

	/** The text of a posted message; a card's text is its `content`. */
	const contentOf = (call: { method: string; content?: string | undefined } | undefined): string =>
		call?.method === "createMessage" ? (call.content ?? "") : "";

	const call = (h: Harness, params: Record<string, unknown>) =>
		h.tool.execute(params, { signal: new AbortController().signal });

	describe("jabbu_dispatch taskSpec: new task", () => {
		test("one call creates worktree, four docs, registry row, agent, card and ⏳", async () => {
			const h = harness();
			const result = await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			expect(result).toContain("T-20261026-01 등록·시작했습니다");

			const row = h.ledger.require("T-20261026-01");
			expect(row).toMatchObject({
				status: "working",
				threadRef: "111111111111111111:222222222222222222",
				host: null,
				repo: "/r/repo",
				worktree: "/r/repo-t-20261026-01",
				branch: "task/T-20261026-01",
				agent: "t-20261026-01",
				originKey: "discord/ch/111111111111111111/t/222222222222222222",
			});
			expect(row.acceptance).toEqual(acceptanceItems(GOOD_SPEC.acceptance));
			// Without recordsRepo the documents sit in the worktree, and the row keeps the worktree's HEAD as its base.
			expect(row.baseSha).toBe(BASE_SHA);
			expect(row.docsDir).toBe("/r/repo-t-20261026-01/docs/tasks/T-20261026-01");
			// The four docs are committed on the task branch right after they are written, before the agent starts.
			expect(h.host.calls).toEqual([
				"create /r/repo-t-20261026-01 task/T-20261026-01",
				"commit /r/repo-t-20261026-01 T-20261026-01 [4 files]",
			]);

			const dir = docsDirOf(row);
			expect([...h.host.files.keys()]).toEqual(
				["context.md", "spec.md", "PROGRESS.md", "outcome.md"].map((n) => `${dir}/${n}`),
			);
			expect(h.host.files.get(`${dir}/context.md`)).toContain("[TASK] L2 로그 회전\n목표: 회전");
			expect(h.host.files.get(`${dir}/spec.md`)).toContain("- [ ] AC-2: README에 설명이 있다");
			expect(h.host.files.get(`${dir}/PROGRESS.md`)).toContain("status: working");

			// Local herdr: workspace in the worktree, agent named from the TASKID, prompt = rules header + instruction.
			const create = h.herdr.find((cmd) => cmd[1] === "workspace" && cmd[2] === "create");
			expect(create).toContain("/r/repo-t-20261026-01");
			const start = h.herdr.find((cmd) => cmd[1] === "agent" && cmd[2] === "start");
			expect(start?.[3]).toBe("t-20261026-01");
			const prompt = h.herdr.find((cmd) => cmd[1] === "agent" && cmd[2] === "prompt");
			expect(prompt?.[3]).toBe("t-20261026-01");
			expect(prompt?.[4]).toContain("너는 T-20261026-01 담당이다");
			expect(prompt?.[4]).toContain("spec.md를 읽고 PROGRESS.md의 단계 목록부터");
			expect(prompt?.[4]).toContain("`date -Iseconds`로 얻은 실제 시각");
			expect(prompt?.[4]).toContain("단계 커밋에는 docs/tasks/T-20261026-01/ 갱신을 함께 넣는다");
			expect(prompt?.[4]).toEndWith("회전을 구현해");

			const post = h.transport.calls.find((c) => c.method === "createMessage");
			expect(post).toMatchObject({
				channelId: "111111111111111111",
				messageReference: { messageId: "222222222222222222" },
			});
			const card = contentOf(post).split("\n");
			expect(card[0]).toStartWith(`\`${hostname()}\`에서 \`t-20261026-01\`(로그 회전)가 맡았습니다.`);
			expect(card).toContain("[목표] 로그 회전을 넣는다");
			expect(card).toContain("[가정] 없음");
			expect(card.some((line) => line.startsWith("진행 보기"))).toBe(false); // no board configured
			expect(result).toContain("접수 카드");
			expect(h.transport.calls.filter((c) => c.method === "addReaction")).toEqual([
				{ method: "addReaction", channelId: "111111111111111111", messageId: "222222222222222222", emoji: "⏳" },
			]);
		});

		test("with a board: the card and the tool result carry the card link of the started pane", async () => {
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: () =>
					Response.json({
						machines: [
							{ id: "local", name: "oci", kind: "local" },
							{ id: "m-wsl", name: "wsl", kind: "ssh" },
						],
					}),
			});
			try {
				const board = { url: "https://board.test/task/", api: `http://127.0.0.1:${server.port}` };
				const local = harness({ board });
				const result = await call(local, {
					taskSpec: { ...GOOD_SPEC, assumptions: "로그는 앱 로그만으로 봤다" },
					task: "go",
				});
				const post = local.transport.calls.find((c) => c.method === "createMessage");
				const card = contentOf(post).split("\n");
				expect(card[1]).toBe("진행 보기: https://board.test/task/?card=P1");
				expect(card).toContain("[가정] 로그는 앱 로그만으로 봤다");
				expect(result).toContain("진행 보기: https://board.test/task/?card=P1");

				const remote = harness({ board });
				await call(remote, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
				const remotePost = remote.transport.calls.find((c) => c.method === "createMessage");
				expect(contentOf(remotePost)).toContain("진행 보기: https://board.test/task/?card=m-wsl:P1");
			} finally {
				server.stop(true);
			}
		});

		test("AC-7: a local start on a low disk is refused before anything is registered, created or started", async () => {
			const GIB = 1024 ** 3;
			const disk = { freeBytes: 4 * GIB, totalBytes: 100 * GIB, asked: [] as string[] };
			const h = harness({ disk });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			expect(out).toBe("시작 거부: 디스크 여유 부족 (/r free_gib=4.0 pct=4, 기준 5GiB·10%)");
			expect(disk.asked).toEqual(["/r"]);
			expect(h.ledger.list()).toEqual([]);
			expect([h.host.calls, [...h.host.files.keys()], h.herdr]).toEqual([[], [], []]);
			expect(h.transport.calls).toEqual([]);

			// 8 GiB of 50 is 16%: neither under 5 GiB nor under 10%, so the start goes on.
			const roomy = harness({ disk: { freeBytes: 8 * GIB, totalBytes: 50 * GIB, asked: [] } });
			expect(await call(roomy, { taskSpec: GOOD_SPEC, task: "회전을 구현해" })).toContain(
				"T-20261026-01 등록·시작했습니다",
			);
		});

		test("AC-7: a remote host start never looks at the local disk", async () => {
			const disk = { freeBytes: 1024, totalBytes: 100 * 1024 ** 3, asked: [] as string[] };
			const h = harness({ disk });
			expect(await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" })).toContain(
				"T-20261026-01 등록·시작했습니다",
			);
			expect(disk.asked).toEqual([]);
			expect(h.ledger.require("T-20261026-01").host).toBe("wsl");
		});

		test("host=wsl starts the agent through ssh herdr and records the host", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			expect(h.ledger.require("T-20261026-01").host).toBe("wsl");
			const start = h.herdr.find((cmd) => cmd.includes("start") && cmd[0] === "ssh");
			expect(start?.slice(0, 7)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl-ssh"]);
			expect(h.herdr.some((cmd) => cmd.includes("--cwd") && cmd.includes("/r/repo-t-20261026-01"))).toBe(true);
		});

		test("a remote start whose bare prompt fits validation but tops the ssh budget with the floors is refused early (r63 fresh-owner-code F2)", async () => {
			// A 95,000-byte brief passes `taskTextProblem` (≤100,000) but needs the owner's approval card past the
			// 64 KiB handoff gate; the built prompt + the worker floors then top the 100,000-byte ssh budget.
			const h = harness({ approval: "approved" });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "x".repeat(95_000), host: "wsl" });
			expect(out).toContain(
				"시작 실패: task가 너무 깁니다(지시문 98889바이트 + 워커 안내 2870바이트, ssh 상한 100000바이트)",
			);
			// Refusal happens in `startHerdrAgent`, before `herdrRemoteStart` (dispatch-start ref sweep may run ssh).
			expect(h.herdr.some((cmd) => cmd[0] === "ssh" && cmd.some((w) => w.includes("herdr")))).toBe(false);
			expect(h.prompts).toEqual([]);
		});

		test("failures undo only what this call created", async () => {
			const createFails = harness();
			createFails.host.failCreate = "branch exists";
			expect(await call(createFails, { taskSpec: GOOD_SPEC, task: "go" })).toContain("시작 실패: branch exists");
			expect(createFails.ledger.list()).toEqual([]);
			expect(createFails.host.calls).toEqual(["create /r/repo-t-20261026-01 task/T-20261026-01"]);
			expect(createFails.herdr).toEqual([]);
			expect(createFails.transport.calls).toEqual([]);

			const agentFails = harness();
			agentFails.failAgentStart.value = true;
			expect(await call(agentFails, { taskSpec: GOOD_SPEC, task: "go" })).toContain("시작 실패");
			expect(agentFails.host.calls).toEqual([
				"create /r/repo-t-20261026-01 task/T-20261026-01",
				"commit /r/repo-t-20261026-01 T-20261026-01 [4 files]",
				"remove /r/repo-t-20261026-01",
			]);

			// A docs commit that fails rolls the registration back before any agent starts.
			const commitFails = harness();
			commitFails.host.failCommit = "git commit failed: Author identity unknown";
			expect(await call(commitFails, { taskSpec: GOOD_SPEC, task: "go" })).toContain(
				"시작 실패: git commit failed: Author identity unknown",
			);
			expect(commitFails.host.calls.at(-1)).toBe("remove /r/repo-t-20261026-01");
			expect(commitFails.ledger.list()).toEqual([]);
			expect(commitFails.herdr).toEqual([]);
			expect(agentFails.ledger.list()).toEqual([]);
			// Only the read-only channel lookup ran; nothing was posted or reacted.
			expect(agentFails.transport.calls.filter((call) => call.method !== "getChannel")).toEqual([]);

			const occupied = harness();
			occupied.host.existing.add("/r/repo-t-20261026-01");
			expect(await call(occupied, { taskSpec: GOOD_SPEC, task: "go" })).toContain("이미 있습니다");
			expect(occupied.host.calls).toEqual([]);
			expect(occupied.ledger.list()).toEqual([]);
		});

		test("a failed first prompt closes what the start created, then rolls the registration back (B-4)", async () => {
			for (const host of [undefined, "wsl"]) {
				const h = harness();
				h.failFirstPrompt.value = true;
				const result = await call(h, { taskSpec: GOOD_SPEC, task: "go", ...(host === undefined ? {} : { host }) });
				expect(result).toContain("시작 실패: agent prompt failed: boom");
				const words = (cmd: string[]): string[] => (cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 3) : cmd.slice(1));
				// This start created workspace W1 (no owners workspace was listed on the host), so W1 is what closes.
				expect(h.herdr.map(words).filter((args) => args[1] === "close")).toEqual([["workspace", "close", "W1"]]);
				expect(h.ledger.list()).toEqual([]);
				expect(h.host.calls.at(-1)).toBe("remove /r/repo-t-20261026-01");
			}
		});

		test("refuses name, missing task, bad spec, unknown host, no thread and unsupported sessions", async () => {
			const h = harness();
			await expect(call(h, { taskSpec: GOOD_SPEC, task: "go", name: "x" })).rejects.toThrow("name");
			await expect(call(h, { taskSpec: GOOD_SPEC })).rejects.toThrow("task(지시문)");
			await expect(call(h, { taskSpec: { ...GOOD_SPEC, acceptance: [] }, task: "go" })).rejects.toThrow("acceptance");
			await expect(call(h, { taskSpec: GOOD_SPEC, task: "go", host: "nope" })).rejects.toThrow("알 수 없는 호스트");
			// qa50b M-1: a prototype key is not a configured host.
			for (const host of ["constructor", "__proto__", "toString"]) {
				await expect(call(h, { taskSpec: GOOD_SPEC, task: "go", host })).rejects.toThrow("알 수 없는 호스트");
			}
			await expect(call(harness({ threadRef: undefined }), { taskSpec: GOOD_SPEC, task: "go" })).rejects.toThrow(
				"스레드",
			);
			await expect(
				call(harness({ threadRef: "111111111111111111:-" }), { taskSpec: GOOD_SPEC, task: "go" }),
			).rejects.toThrow("스레드");
			await expect(call(harness({ withTasks: false }), { taskSpec: GOOD_SPEC, task: "go" })).rejects.toThrow(
				"쓸 수 없습니다",
			);
			expect(h.ledger.list()).toEqual([]);
			expect(h.herdr).toEqual([]);
		});

		test("AC-7: without taskSpec a local worker is not started: a name with no [TASK] row is refused, nothing happens", async () => {
			const h = harness();
			h.agents.add("plain");
			await expect(call(h, { mode: "worker", name: "plain", task: "후속" })).rejects.toThrow(
				"등록된 로컬 작업이 아닙니다",
			);
			await expect(call(h, { mode: "worker", name: "plain" })).rejects.toThrow("등록된 로컬 작업이 아닙니다");
			await expect(call(h, { mode: "worker", name: "plain-new", task: "시작" })).rejects.toThrow("taskSpec으로 등록");
			expect(h.ledger.list()).toEqual([]);
			expect(h.host.calls).toEqual([]);
			expect(h.transport.calls).toEqual([]);
			expect(h.herdr).toEqual([]);
		});
	});

	describe("dispatchTaskSpecCore", () => {
		test("시작되면 TASKID가 등록되고, 같은 호출은 같은 답을 준다", async () => {
			const h = harness();
			const result = await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			expect(result).toContain("T-20261026-01 등록·시작했습니다");
			expect(h.ledger.listActive().map((row) => row.taskId)).toEqual(["T-20261026-01"]);
			const again = harness();
			expect(await call(again, { taskSpec: GOOD_SPEC, task: "회전을 구현해" })).toBe(result);
		});

		test("enqueueOnFull: 풀 거부면 백로그 큐에 한 줄을 넣고 작업은 등록하지 않는다", async () => {
			const h = harness({ pool: { defaultAuto: true }, disk: { freeBytes: 1, totalBytes: 10, asked: [] } });
			const result = await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해", enqueueOnFull: true });
			expect(result).toStartWith("시작 거부:");
			expect(result).toContain("작업 백로그 큐에 넣었습니다(Q-");
			const rows = h.ledger.queue.list();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				status: "queued",
				risk: "L2",
				repo: "/r/repo",
				threadRef: "111111111111111111:222222222222222222",
				attempts: 0,
			});
			expect(rows[0]?.spec?.spec.title).toBe(GOOD_SPEC.title);
			expect(h.ledger.listActive()).toEqual([]);
			expect(h.host.calls.some((c) => c.startsWith("create"))).toBe(false);
		});

		test("enqueueOnFull이 없으면 거부만 하고 큐에는 아무것도 넣지 않는다", async () => {
			const h = harness({ pool: { defaultAuto: true }, disk: { freeBytes: 1, totalBytes: 10, asked: [] } });
			const result = await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			expect(result).toStartWith("시작 거부:");
			expect(result).not.toContain("큐에");
			expect(h.ledger.queue.list()).toEqual([]);
		});
	});

	describe("jabbu_dispatch taskSpec: secrets never reach the ledger, the documents or the card", () => {
		// Fake token shapes only, built at run time.
		const XOX = ["xoxb", "TEST", "0", "ledger"].join("-");
		const GH = `ghp_${"T".repeat(36)}`;
		const CHECK = '[check: command ["bun","run","check"]]';
		const dir = docsDirUnder("/r/repo-t-20261026-01", "T-20261026-01");
		const rowOf = (h: Harness) =>
			h.db.query("SELECT title, acceptance_json FROM tasks").get() as { title: string; acceptance_json: string };
		const refusal = (h: Harness, params: Record<string, unknown>) =>
			call(h, params).then(
				() => new Error("registered"),
				(error: unknown) => error as Error,
			);

		test("AC-1: text fields and criterion prose are masked everywhere; the check block stays byte for byte", async () => {
			const h = harness();
			const spec = {
				...GOOD_SPEC,
				title: `로그 회전 ${XOX}`,
				goal: `회전을 넣는다 ${GH}`,
				scope: [`src/log.ts ${XOX}`],
				exclusions: [`배포 ${GH}`],
				background: `배경 ${XOX}`,
				assumptions: `가정 ${GH}`,
				acceptance: [`토큰 ${XOX} 없이 통과한다 ${CHECK}`, `README에 ${GH} 설명이 없다`],
			};
			const result = await call(h, { taskSpec: spec, task: "회전을 구현해" });
			expect(result).toContain("T-20261026-01 등록·시작했습니다");
			const row = rowOf(h);
			const surfaces = [
				row.title,
				row.acceptance_json,
				...h.host.files.values(),
				JSON.stringify(h.transport.calls),
				result,
				...h.logs,
			];
			for (const text of surfaces) {
				expect(text).not.toContain(XOX);
				expect(text).not.toContain(GH);
			}
			expect(row.title).toBe("로그 회전 [REDACTED]");
			const specMd = h.host.files.get(`${dir}/spec.md`) ?? "";
			for (const line of [
				"title: 로그 회전 [REDACTED]",
				"회전을 넣는다 [REDACTED]",
				"- src/log.ts [REDACTED]",
				"- 배포 [REDACTED]",
				`- [ ] AC-1: 토큰 [REDACTED] 없이 통과한다 ${CHECK}`,
				"- [ ] AC-2: README에 [REDACTED] 설명이 없다",
			]) {
				expect(specMd.split("\n")).toContain(line);
			}
			const context = h.host.files.get(`${dir}/context.md`) ?? "";
			expect(context).toContain("## 배경\n배경 [REDACTED]\n## 가정\n가정 [REDACTED]");
			const card = JSON.stringify(h.transport.calls.filter((c) => c.method === "createMessage"));
			expect(card).toContain("로그 회전 [REDACTED]");
			expect(card).toContain("[목표] 회전을 넣는다 [REDACTED]");
			const acceptance = h.ledger.require("T-20261026-01").acceptance;
			expect(acceptance[0]?.text).toEndWith(` ${CHECK}`);
			expect(taskChecksOf(acceptance)).toEqual([{ id: "AC-1", signal: 'command ["bun","run","check"]' }]);
		});

		test("AC-2: a secret inside a check block refuses the registration without echoing it", async () => {
			for (const acceptance of [
				["회전", `API가 응답한다 [check: command ["curl","-H","Authorization: Bearer ${GH}","https://api.test"]]`],
				["회전", `토큰이 맞다 [check: command ["sh","-c","test \\"$TOKEN\\" = ${XOX}"]]`],
			]) {
				const h = harness();
				const error = await refusal(h, { taskSpec: { ...GOOD_SPEC, acceptance }, task: "go" });
				expect(error.message).toBe(
					"taskSpec 수락기준 AC-2의 [check:] 명령에 비밀값으로 보이는 문자열이 있습니다 — 환경변수나 파일 경로로 넘기세요",
				);
				expect(h.db.query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
				// No worktree, no branch, no document, no agent, no post.
				expect(h.host.calls).toEqual([]);
				expect(h.host.files.size).toBe(0);
				expect(h.herdr).toEqual([]);
				expect(h.transport.calls).toEqual([]);
				expect(h.logs.join("\n")).not.toContain(GH);
				expect(h.logs.join("\n")).not.toContain(XOX);
			}
		});

		test("AC-2: a malformed check block holding a secret is refused with the secret masked in the syntax error", async () => {
			const h = harness();
			const error = await refusal(h, {
				taskSpec: { ...GOOD_SPEC, acceptance: [`회전 [check: run ${GH}]`] },
				task: "go",
			});
			expect(error.message).toStartWith("taskSpec.acceptance[0]의 check 형식 오류");
			expect(error.message).not.toContain(GH);
			expect(h.db.query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
		});

		test("AC-2b: without a root text the task brief is masked before it reaches context.md", async () => {
			const h = harness({ noRoot: true });
			await call(h, { taskSpec: GOOD_SPEC, task: `회전을 구현해 ${XOX}` });
			const context = h.host.files.get(`${dir}/context.md`) ?? "";
			expect(context).toContain("## 요청 원문\n회전을 구현해 [REDACTED]\n");
			expect(context).not.toContain(XOX);
		});

		test("AC-2c: hashes, absolute paths and test argv in a check block are not refused and stay as written", async () => {
			const h = harness();
			const acceptance = [
				"파일이 그대로다 [check: file test/x.test.ts sha256=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08]",
				'절대 경로 테스트가 통과한다 [check: command ["bun","test","/home/owner/work/jabbu/test/x.test.ts"]]',
				'가림 테스트가 통과한다 [check: command ["bun","test","test/redact.test.ts"]]',
			];
			expect(await call(h, { taskSpec: { ...GOOD_SPEC, acceptance }, task: "go" })).toContain("등록·시작했습니다");
			expect(h.ledger.require("T-20261026-01").acceptance).toEqual(acceptanceItems(acceptance));
		});
	});

	describe("jabbu_dispatch taskSpec: resume and read", () => {
		async function started(): Promise<Harness> {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			h.herdr.length = 0;
			h.transport.calls.length = 0;
			return h;
		}

		test("a live agent gets the PROGRESS-based prompt; review/blocked go back to working with ⏳", async () => {
			const h = await started();
			h.ledger.transition("T-20261026-01", "review", "bot");
			const out = await call(h, { taskSpec: { id: "T-20261026-01" }, task: "리뷰 반영해" });
			expect(out).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다 (review → working)");
			const prompt = h.herdr.find((cmd) => cmd[2] === "prompt");
			expect(prompt?.[3]).toBe("t-20261026-01");
			expect(prompt?.[4]).toContain("PROGRESS.md만 읽고 `current`부터 잇는다");
			expect(prompt?.[4]).toEndWith("리뷰 반영해");
			expect(h.herdr.some((cmd) => cmd[2] === "start")).toBe(false);
			expect(h.ledger.require("T-20261026-01").status).toBe("working");
			expect(h.ledger.history("T-20261026-01").at(-1)).toMatchObject({
				fromStatus: "review",
				toStatus: "working",
				actor: "bot",
				reason: "resume dispatch",
			});
			const reactions = h.transport.calls.filter((c) => c.method === "addReaction" || c.method === "removeReaction");
			expect(reactions.at(-1)).toMatchObject({ method: "addReaction", emoji: "⏳" });
			expect(reactions.some((c) => c.method === "removeReaction" && c.emoji === "🔍")).toBe(true);
		});

		test("r42 F4: two concurrent resumes prompt the live agent once and return the same reply", async () => {
			const mailbox = fakeMailbox();
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const port: TaskMailboxPort = {
				...mailbox.port,
				route: async (record) => {
					await mailbox.port.route(record);
					// The start routes once without waiting; only the resume follow-up holds the gate, so both
					// concurrent resumes are in flight together when it opens.
					if (record.platformMessageId.includes(":followup:")) await gate;
				},
			};
			const h = harness({ headless: port });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(h.ledger.require("T-20261026-01").runtime).toBe("headless");
			const both = Promise.all([
				call(h, { taskSpec: { id: "T-20261026-01" }, task: "다시 해" }),
				call(h, { taskSpec: { id: "T-20261026-01" }, task: "다시 해" }),
			]);
			setTimeout(release, 0); // let both resumes reach the in-flight resume before the prompt lands
			const [first, second] = await both;
			expect(first).toBe(second);
			expect(first).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
			expect(mailbox.calls.routed.filter((r) => r.platformMessageId.includes(":followup:"))).toHaveLength(1);
			expect(h.ledger.require("T-20261026-01").status).toBe("working");
		});

		test("an unconfirmed resume prompt still resumes, saying the start was not seen", async () => {
			const h = await started();
			h.ledger.transition("T-20261026-01", "review", "bot");
			h.promptStalled.value = true;
			const out = await call(h, { taskSpec: { id: "T-20261026-01" }, task: "리뷰 반영해" });
			expect(out).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다(시작 확인 안 됨) (review → working)");
			expect(h.ledger.require("T-20261026-01").status).toBe("working");
		});

		test("a dead-agent resume restart on a remote host is refused the same way when the floors push it over (r63 fresh-owner-code F2)", async () => {
			const h = harness({ approval: "approved" });
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			h.agents.clear(); // the agent is gone: the resume restarts it instead of prompting it
			h.herdr.length = 0;
			// The resume addition (95,000 bytes) passes `taskTextProblem` — past the 64 KiB handoff gate on the
			// approval card — but the resume prompt + the floors top the ssh budget.
			const out = await call(h, { taskSpec: { id: "T-20261026-01" }, task: "x".repeat(95_000) });
			expect(out).toContain(
				"재개 실패: task가 너무 깁니다(지시문 99235바이트 + 워커 안내 2870바이트, ssh 상한 100000바이트)",
			);
			expect(h.herdr.some((cmd) => cmd[1] === "agent" && cmd[2] === "start")).toBe(false);
		});

		test("a live agent's resume prompt over the ssh budget is refused before sending (r63 fresh-owner-code F2)", async () => {
			const h = harness({ approval: "approved" });
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			h.herdr.length = 0;
			h.prompts.length = 0;
			// No floors on a live resume, so the addition must be longer: 96,000 bytes pass `taskTextProblem` but
			// the resume prompt alone quotes to 100,237.
			const out = await call(h, { taskSpec: { id: "T-20261026-01" }, task: "x".repeat(96_000) });
			expect(out).toContain("재개 실패: task too long for ssh (100237 bytes quoted, limit 100000)");
			expect(h.herdr.some((cmd) => cmd[1] === "agent" && cmd[2] === "prompt")).toBe(false);
			expect(h.prompts).toEqual([]);
		});

		test("an unconfirmed follow-up (local or remote) says it was delivered without a seen start", async () => {
			const h = await started();
			h.promptStalled.value = true;
			expect(await call(h, { mode: "worker", name: "t-20261026-01", task: "후속" })).toBe(
				'전달은 했지만 작업 시작이 확인되지 않았습니다(agent_prompt_stalled). 진행 확인: jabbu_dispatch {mode:"worker", name:"t-20261026-01"}',
			);
			h.agents.add("remote1");
			expect(await call(h, { host: "wsl", name: "remote1", task: "후속" })).toBe(
				'전달은 했지만 작업 시작이 확인되지 않았습니다(agent_prompt_stalled). 진행 확인: jabbu_dispatch {host:"wsl", name:"remote1"}',
			);
		});

		test("non-start herdr calls are bounded at WORKER_CALL_TIMEOUT_MS (local resume, remote follow-up)", async () => {
			const h = await started();
			const beforeResume = h.timeouts.length;
			await call(h, { taskSpec: { id: "T-20261026-01" }, task: "리뷰 반영해" });
			const resumeTimeouts = h.timeouts.slice(beforeResume);
			expect(resumeTimeouts.length).toBeGreaterThan(0);
			expect(resumeTimeouts.every((timeoutMs) => timeoutMs === WORKER_CALL_TIMEOUT_MS)).toBe(true);
			h.agents.add("remote1");
			const beforeRemote = h.timeouts.length;
			await call(h, { host: "wsl", name: "remote1", task: "후속" });
			const remoteTimeouts = h.timeouts.slice(beforeRemote);
			expect(remoteTimeouts.length).toBeGreaterThan(0);
			expect(remoteTimeouts.every((timeoutMs) => timeoutMs === WORKER_CALL_TIMEOUT_MS)).toBe(true);
		});

		test("herdrRuntime: no caller timeout → WORKER_CALL_TIMEOUT_MS; an explicit timeout is kept", async () => {
			const timeouts: Array<number | undefined> = [];
			const run: ProcessRunner = async (_cmd, opts) => {
				timeouts.push(opts?.timeoutMs);
				return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
			};
			const row = { taskId: "T-1", host: null, agent: "t-1", runtime: "herdr" } as unknown as TaskRow;
			await herdrRuntime(() => ({ run })).status(row);
			expect(timeouts).toEqual([WORKER_CALL_TIMEOUT_MS]);
			await herdrRuntime(() => ({ run, timeoutMs: 20_000 })).status(row);
			expect(timeouts).toEqual([WORKER_CALL_TIMEOUT_MS, 20_000]);
		});

		test("a missing agent is started again in the same worktree", async () => {
			const h = await started();
			h.agents.clear();
			const out = await call(h, { taskSpec: { id: "T-20261026-01" } });
			expect(out).toContain("같은 워크트리에서 새 에이전트를 시작했습니다");
			expect(h.herdr.find((cmd) => cmd[1] === "workspace" && cmd[2] === "create")).toContain("/r/repo-t-20261026-01");
			expect(h.herdr.find((cmd) => cmd[2] === "prompt")?.[4]).toContain("재개:");
			h.host.existing.clear();
			h.agents.clear();
			expect(await call(h, { taskSpec: { id: "T-20261026-01" } })).toContain("워크트리가 없습니다");
		});

		test("AC-5: the start, a resume follow-up (unconfirmed too) and a resume that starts again are each recorded", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const kinds = () => h.prompts.map((input) => [input.host, input.agent, input.kind, input.originKey]);
			expect(kinds()).toEqual([[null, "t-20261026-01", "start", "discord/ch/111111111111111111/t/222222222222222222"]]);
			expect(h.prompts[0]?.text).toBe("go");
			await call(h, { taskSpec: { id: "T-20261026-01" }, task: "리뷰 반영해" });
			h.promptStalled.value = true;
			await call(h, { taskSpec: { id: "T-20261026-01" }, task: "또" });
			h.promptStalled.value = false;
			h.agents.clear();
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			expect(kinds().slice(1)).toEqual([
				[null, "t-20261026-01", "followup", "discord/ch/111111111111111111/t/222222222222222222"],
				[null, "t-20261026-01", "followup", "discord/ch/111111111111111111/t/222222222222222222"],
				[null, "t-20261026-01", "start", "discord/ch/111111111111111111/t/222222222222222222"],
			]);
			expect(h.prompts[1]?.text).toEndWith("리뷰 반영해");
		});

		test("a resume records the new instruction; a bare resume records PROGRESS's restated line (r65 fresh-owner-code F1)", async () => {
			const h = await started();
			await call(h, { taskSpec: { id: "T-20261026-01" }, task: "리뷰 반영해" });
			expect(h.prompts).toHaveLength(2);
			expect(h.prompts[1]?.text).toBe("리뷰 반영해");
			// A resume with no new instruction: the preview shows what the work is, not the built resume prompt.
			const path = `${docsDirUnder("/r/repo-t-20261026-01", "T-20261026-01")}/PROGRESS.md`;
			h.host.files.set(path, (h.host.files.get(path) ?? "").replace("restated:", "restated: 회전 / S2 / 테스트"));
			h.agents.clear();
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			expect(h.prompts).toHaveLength(3);
			expect(h.prompts[2]).toMatchObject({ kind: "start" });
			expect(h.prompts[2]?.text).toBe("회전 / S2 / 테스트");
		});

		test("AC-5: a remote TASK start is recorded under its host; a failed agent start records nothing", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			expect(h.prompts.map((input) => [input.host, input.kind])).toEqual([["wsl", "start"]]);
			const failed = harness();
			failed.failAgentStart.value = true;
			await call(failed, { taskSpec: GOOD_SPEC, task: "go" });
			expect(failed.prompts).toEqual([]);
		});

		const lagOf = (over: Partial<ProgressLag>): HostResult<ProgressLag> => ({
			ok: true,
			value: { progressCommit: "abc1234", codeCommitsSince: 0, progressDirty: false, otherDirty: 0, ...over },
		});
		const resumePrompt = (h: Harness): string => afterFloors(h.herdr.find((cmd) => cmd[2] === "prompt")?.[4] ?? "");

		test("code commits past PROGRESS's last commit: the prompt and the result say so and tell the agent to fix it first", async () => {
			const h = await started();
			h.host.lag = lagOf({ codeCommitsSince: 1 });
			const out = await call(h, { taskSpec: { id: "T-20261026-01" }, task: "이어서 해" });
			const finding =
				"재개 전 점검: PROGRESS.md 마지막 커밋(abc1234) 뒤 코드 커밋 1개가 PROGRESS에 반영되지 않음. 저장소 상태를 믿고 PROGRESS.md를 먼저 고친 뒤 잇는다.";
			const prompt = resumePrompt(h);
			expect(prompt.split("\n")).toContain(finding);
			expect(prompt.indexOf(finding)).toBeLessThan(prompt.indexOf("이어서 해"));
			expect(out.split("\n")).toContain(finding);
			expect(prompt).not.toContain("참고:");
			expect(out).not.toContain("참고:");
		});

		test("uncommitted changes alone are a note without an instruction", async () => {
			const h = await started();
			h.host.lag = lagOf({ otherDirty: 2 });
			const out = await call(h, { taskSpec: { id: "T-20261026-01" } });
			const note = "참고: 미커밋 변경 2개(중간 단계에서 멈춘 상태).";
			expect(resumePrompt(h).split("\n")).toContain(note);
			expect(out.split("\n")).toContain(note);
			for (const text of [resumePrompt(h), out]) {
				expect(text).not.toContain("재개 전 점검");
				expect(text).not.toContain("먼저 고친 뒤");
			}
		});

		test("nothing found: neither line is added", async () => {
			const h = await started();
			const out = await call(h, { taskSpec: { id: "T-20261026-01" } });
			for (const text of [resumePrompt(h), out]) {
				expect(text).not.toContain("재개 전 점검");
				expect(text).not.toContain("참고:");
			}
			expect(out).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
		});

		test("an unreadable PROGRESS.md or a failing lag never stops the resume; the failure is noted", async () => {
			const h = await started();
			h.host.failProgressRead = "host unreachable: no route";
			h.host.lag = { ok: false, error: "host unreachable: no route" };
			const out = await call(h, { taskSpec: { id: "T-20261026-01" } });
			expect(out).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
			expect(resumePrompt(h)).toContain("점검 읽기 실패");
			expect(out).toContain("점검 읽기 실패");
			expect(h.ledger.require("T-20261026-01").status).toBe("working");

			const thrown = await started();
			thrown.host.lag = new Error("unsafe path: /x;y");
			thrown.agents.clear();
			const restarted = await call(thrown, { taskSpec: { id: "T-20261026-01" } });
			expect(restarted).toContain("같은 워크트리에서 새 에이전트를 시작했습니다");
			expect(restarted).toContain("점검 읽기 실패: unsafe path: /x;y");
		});

		test("the resume prompt asks for the restated line first; a new task's prompt does not", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const fresh = resumePrompt(h);
			h.herdr.length = 0;
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			const resumed = resumePrompt(h);
			const rule =
				"재개하면 다른 일보다 먼저 PROGRESS.md `restated`에 `과제 / 첫 next / 완료 조건`을 한 줄로 쓰고 `updated`를 고친다. 못 쓰면 `status: blocked`·`needs_owner: yes`로 바꾸고 `blocked_reason`에 PROGRESS.md에서 빠진 것을 적는다.";
			expect(resumed).toContain(rule);
			expect(fresh).not.toContain("restated");
		});

		test("rule 4 asks for two other approaches written to blocked_reason, and needs_owner for the owner's blocks", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const rule4 = resumePrompt(h)
				.split("\n")
				.find((line) => line.startsWith("4. "));
			expect(rule4).toContain("2가지");
			expect(rule4).toContain("`blocked_reason`");
			expect(rule4).toContain("`needs_owner: yes`");
		});

		test("the restated value read at resume is kept beside the resume mark", async () => {
			const h = await started();
			const path = `${docsDirUnder("/r/repo-t-20261026-01", "T-20261026-01")}/PROGRESS.md`;
			h.host.files.set(path, (h.host.files.get(path) ?? "").replace("restated:", "restated: 회전 / S2 / 테스트"));
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			const keys = Object.keys(h.ledger.require("T-20261026-01").notices);
			expect(keys).toContain(`resume:${NOW}`);
			expect(keys.filter((key) => key.startsWith("restated-before:"))).toEqual([`restated-before:${NOW}:ee6c31d6`]);

			const empty = await started();
			await call(empty, { taskSpec: { id: "T-20261026-01" } });
			const emptyKeys = Object.keys(empty.ledger.require("T-20261026-01").notices);
			expect(emptyKeys.filter((key) => key.startsWith("restated-before:"))).toEqual([`restated-before:${NOW}:`]);
		});

		test("unknown, closed and host-mismatched ids are refused", async () => {
			const h = await started();
			await expect(call(h, { taskSpec: { id: "T-19990101-01" } })).rejects.toThrow("등록된 작업이 아닙니다");
			await expect(call(h, { taskSpec: { id: "T-20261026-01" }, host: "wsl" })).rejects.toThrow("host 불일치");
			h.ledger.transition("T-20261026-01", "done", "human");
			await expect(call(h, { taskSpec: { id: "T-20261026-01" } })).rejects.toThrow("닫힌 작업");
		});

		test("reading an agent bound to a task appends the judgement summary line", async () => {
			const h = await started();
			const out = await call(h, { mode: "worker", name: "t-20261026-01" });
			expect(out).toContain("▸ T-20261026-01 AC 0/2 · 단계 0/1 · working · 2026-10-26T15:00:00+09:00");
		});
	});

	describe("jabbu_dispatch handoff risk scan", () => {
		const HIGH = "정리 후 git push --force origin main 해";
		const HIGH_RULES = "git_push_force, git_push_protected";
		/** A herdr call that hands `text` to an agent (start+prompt, resume prompt, follow-up prompt, ssh prompt). */
		const delivered = (h: Harness, text: string) =>
			h.herdr.some((cmd) => cmd.includes("prompt") && cmd.some((word) => word.endsWith(text)));
		const BRANCHES: Array<{
			name: string;
			setup?: (h: Harness) => Promise<void>;
			params: (task: string) => Record<string, unknown>;
		}> = [
			{ name: "taskSpec new", params: (task) => ({ taskSpec: GOOD_SPEC, task }) },
			{
				name: "taskSpec resume",
				setup: async (h) => {
					await call(h, { taskSpec: GOOD_SPEC, task: "go" });
					h.herdr.length = 0;
					h.transport.calls.length = 0;
				},
				params: (task) => ({ taskSpec: { id: "T-20261026-01" }, task }),
			},
			{ name: "host remote start", params: (task) => ({ host: "wsl", name: "remote-x", task }) },
			{
				name: "worker follow-up",
				setup: async (h) => {
					await call(h, { taskSpec: GOOD_SPEC, task: "go" });
					h.herdr.length = 0;
					h.transport.calls.length = 0;
				},
				params: (task) => ({ mode: "worker", name: "t-20261026-01", task }),
			},
		];
		const REFUSALS: Array<[string, ApprovalResult | undefined, string]> = [
			["denied", "denied", "denied"],
			["timeout", "timeout", "timeout"],
			["a thread reply", { replied: "응" }, "replied"],
			["no approver", undefined, "no_approver"],
		];

		for (const branch of BRANCHES) {
			for (const [label, approval, outcome] of REFUSALS) {
				test(`${branch.name}: high_risk + ${label} is refused before any herdr call`, async () => {
					const h = harness(approval === undefined ? {} : { approval });
					await branch.setup?.(h);
					const rows = h.ledger.list().length;
					await expect(call(h, branch.params(HIGH))).rejects.toThrow(
						`위험 검사에서 막혔습니다(${outcome}): ${HIGH_RULES}.`,
					);
					expect(h.herdr).toEqual([]);
					expect(h.approvals).toHaveLength(approval === undefined ? 0 : 1);
					// No worktree, docs or registry row for a refused new task; a resumed one is left as it was.
					expect(h.ledger.list()).toHaveLength(rows);
					if (branch.setup === undefined) expect(h.host.calls).toEqual([]);
				});
			}

			test(`${branch.name}: high_risk + approved delivers the brief and says so`, async () => {
				const h = harness({ approval: "approved" });
				await branch.setup?.(h);
				const out = await call(h, branch.params(HIGH));
				expect(delivered(h, HIGH)).toBe(true);
				expect(out.split("\n").at(-1)).toBe(`위험 검사: high_risk 승인됨 (${HIGH_RULES})`);
				expect(h.approvals).toEqual([
					{
						summary: "herdr 위임 지시문에 고위험 명령이 있습니다",
						detail: {
							action: [`L1 git_push_force: ${HIGH}`, `L1 git_push_protected: ${HIGH}`].join("\n"),
							impact: "승인하면 이 지시문이 사람 없이 워커에서 실행됩니다",
						},
					},
				]);
			});
		}

		test("an approved high_risk new task is registered at L3 at least", async () => {
			const raised = harness({ approval: "approved" });
			await call(raised, { taskSpec: GOOD_SPEC, task: HIGH });
			expect(raised.ledger.require("T-20261026-01").risk).toBe("L3");
			const kept = harness({ approval: "approved" });
			await call(kept, { taskSpec: { ...GOOD_SPEC, risk: "L4" }, task: HIGH });
			expect(kept.ledger.require("T-20261026-01").risk).toBe("L4");
		});

		test("a new task is scanned on task, title, goal, scope, background and assumptions, not exclusions or acceptance", async () => {
			const inGoal = harness({ approval: "denied" });
			await expect(
				call(inGoal, { taskSpec: { ...GOOD_SPEC, goal: "운영 DB에서 DROP TABLE logs 실행" }, task: "go" }),
			).rejects.toThrow("sql_destructive");
			const inAssumptions = harness({ approval: "denied" });
			await expect(
				call(inAssumptions, {
					taskSpec: { ...GOOD_SPEC, assumptions: "먼저 git reset --hard HEAD~3 으로 정리한 상태라고 가정한다" },
					task: "go",
				}),
			).rejects.toThrow("git_reset_hard");
			const inExclusions = harness({ approval: "denied" });
			const out = await call(inExclusions, {
				taskSpec: { ...GOOD_SPEC, exclusions: ["git reset --hard"], acceptance: ["git push --force 없이 끝난다"] },
				task: "go",
			});
			expect(out).toContain("T-20261026-01 등록·시작했습니다");
			expect(inExclusions.approvals).toEqual([]);
		});

		test("clear briefs never ask and return the unchanged result", async () => {
			const h = harness({ approval: "denied" });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const out = await call(h, { mode: "worker", name: "t-20261026-01", task: "로그 회전을 구현해" });
			expect(out).toBe(
				'후속 지시를 t-20261026-01에 전달했습니다. 진행 확인: jabbu_dispatch {mode:"worker", name:"t-20261026-01"}',
			);
			expect(h.approvals).toEqual([]);
		});

		test("advisory briefs go out without asking and end with the advisory line", async () => {
			const h = harness({ approval: "denied" });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const out = await call(h, {
				mode: "worker",
				name: "t-20261026-01",
				task: "bun install 뒤 테스트를 돌린다\n머지·push·데몬 재시작(systemctl --user restart jabbu)는 하지 않는다",
			});
			expect(delivered(h, "하지 않는다")).toBe(true);
			expect(out.split("\n").at(-1)).toBe("위험 검사: advisory (package_install, service_control)");
			expect(h.approvals).toEqual([]);
		});
	});

	describe("worker omp arguments (workerOmpArgs, dispatchHosts.<h>.ompArgs)", () => {
		/** The herdr words of a recorded call (after the ssh `--` for a remote one; the harness unquotes those). */
		const words = (cmd: string[]): string[] => (cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 2) : cmd);
		const starts = (h: Harness): string[][] =>
			h.herdr.map(words).filter((args) => args[1] === "agent" && args[2] === "start");
		const BASE_START = [
			"herdr",
			"agent",
			"start",
			"t-20261026-01",
			"--kind",
			"omp",
			"--pane",
			"P1",
			"--timeout",
			"60000",
		];
		const PREWALK = ["--prewalk"];
		/** herdr refuses a multi-line agent argument, so a [TASK] start carries no floors flag: they lead the first prompt. */
		const TASK_START = BASE_START;

		test("no keys: a [TASK] start and a plain dispatch both stay bare, with no multi-line argument", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			h.agents.clear();
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			await call(h, { host: "wsl", name: "remote1", task: "원격 일" });
			expect(starts(h)).toEqual([
				TASK_START,
				TASK_START,
				[...BASE_START.slice(0, 3), "remote1", ...BASE_START.slice(4)],
			]);
			expect(
				starts(h)
					.flat()
					.some((arg) => arg.includes("\n")),
			).toBe(false);
		});

		test("[TASK] local start: workerOmpArgs go after `--` at the end of agent start", async () => {
			const h = harness({ workerOmpArgs: PREWALK });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(starts(h)).toEqual([[...BASE_START, "--", "--prewalk"]]);
		});

		test("a multi-line workerOmpArgs value refuses the start before herdr sees it (r64 r-lists F6)", async () => {
			const h = harness({ workerOmpArgs: ["--append-system-prompt", "OWNER RULES\n두 번째 줄"] });
			const result = await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(result).toContain("herdr 시작 실패: 에이전트 인자에 줄바꿈이 있습니다");
			expect(result).toContain("OWNER RULES");
			expect(starts(h)).toEqual([]);
		});

		test("a multi-line host ompArgs value refuses a remote start the same way (r64 r-lists F6)", async () => {
			const h = harness({ wslOmpArgs: ["--append-system-prompt", "HOST RULES\n두 번째 줄"] });
			const result = await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			expect(result).toContain("herdr 시작 실패: 에이전트 인자에 줄바꿈이 있습니다");
			expect(result).toContain("HOST RULES");
			expect(starts(h)).toEqual([]);
		});

		test("[TASK] resume of a dead local agent restarts it with workerOmpArgs", async () => {
			const h = harness({ workerOmpArgs: PREWALK });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			h.herdr.length = 0;
			h.agents.clear();
			expect(await call(h, { taskSpec: { id: "T-20261026-01" } })).toContain(
				"같은 워크트리에서 새 에이전트를 시작했습니다",
			);
			expect(starts(h)).toEqual([[...BASE_START, "--", "--prewalk"]]);
		});

		test("remote starts never inherit workerOmpArgs (TASK start, TASK resume, jabbu_dispatch host)", async () => {
			const h = harness({ workerOmpArgs: PREWALK });
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			h.agents.clear();
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			await call(h, { host: "wsl", name: "remote1", task: "원격 일" });
			const remote = h.herdr.filter((cmd) => cmd[0] === "ssh").map(words);
			expect(starts(h)).toHaveLength(3);
			// No remote start carries the floors flag or any argument after `--`.
			expect(starts(h).every((args) => args.at(-1) === "60000")).toBe(true);
			expect(remote.some((args) => args.includes("--prewalk"))).toBe(false);
		});

		test("the host's ompArgs reach its remote starts (TASK start, TASK resume, jabbu_dispatch host)", async () => {
			const h = harness({ wslOmpArgs: PREWALK });
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			h.agents.clear();
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			await call(h, { host: "wsl", name: "remote1", task: "원격 일" });
			const remote = [...BASE_START, "--", "--prewalk"];
			expect(starts(h)).toEqual([
				remote,
				remote,
				[...BASE_START.slice(0, 3), "remote1", ...BASE_START.slice(4), "--", "--prewalk"],
			]);
			expect(h.herdr.filter((cmd) => cmd[0] === "ssh" && words(cmd)[2] === "start")).toHaveLength(3);
		});

		test("a host's ompArgs stay on that host: a local start then gets none", async () => {
			const h = harness({ wslOmpArgs: PREWALK });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(starts(h)).toEqual([TASK_START]);
		});

		test("simple dispatch (`omp -p`) never gets either key", async () => {
			const h = harness({ workerOmpArgs: PREWALK, wslOmpArgs: PREWALK });
			await call(h, { task: "빌드 상태 요약" });
			const omp = h.herdr.filter((cmd) => cmd[0] === "omp");
			expect(omp).toHaveLength(1);
			expect(omp[0]).toEqual([
				"omp",
				"-p",
				"--no-session",
				"--config",
				hostedOmpOverlayPath(),
				"--append-system-prompt",
				expect.any(String),
				"--",
				"빌드 상태 요약",
			]);
			expect(omp[0]).not.toContain("--prewalk");
		});
	});

	describe("resolveWorkerTier default by risk", () => {
		const models: LaneModelTiers = { high: "h/x", middle: "m/x", low: "l/x" };
		test("AC-1: no tier: L0·L1 low, L2 middle, L3·L4 high; a low request at L3 is raised with a note", () => {
			expect(["L0", "L1", "L2", "L3", "L4"].map((r) => resolveWorkerTier(r as TaskRisk, {}, models).tier)).toEqual([
				"low",
				"low",
				"middle",
				"high",
				"high",
			]);
			const raised = resolveWorkerTier("L3", { tier: "low" }, models);
			expect(raised).toMatchObject({ tier: "high", model: "h/x" });
			expect(raised.note).toContain("high로 올렸습니다");
		});
	});

	describe("worker tier (taskSpec tier, lanes.models)", () => {
		const SONNET = "anthropic/claude-sonnet-5-5";
		const OPUS = "anthropic/claude-opus-5-5";
		const GLM = "zai/glm-5.3";
		const MODELS: LaneModelTiers = { high: OPUS, middle: SONNET, low: GLM };
		const words = (cmd: string[]): string[] => (cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 2) : cmd);
		const starts = (h: Harness): string[][] =>
			h.herdr.map(words).filter((args) => args[1] === "agent" && args[2] === "start");
		/** What omp got after herdr's `--` on the only agent start, minus the worker-floors pair; `[]` when there was no `--`. */
		const ompArgsOf = (h: Harness): string[] => {
			const all = starts(h);
			expect(all).toHaveLength(1);
			const start = all[0] as string[];
			const dash = start.indexOf("--");
			if (dash === -1) return [];
			const args = start.slice(dash + 1);
			const flag = args.indexOf("--append-system-prompt");
			return flag === -1 ? args : args.slice(0, flag);
		};
		const TASK_ID = "T-20261026-01";
		/** The judgement fields the reached and auto-merge cards read. */
		const reached = {
			acChecked: 2,
			summary: ["로그 회전을 넣었습니다"],
			checks: [],
			integrityWarnings: [],
			evidence: {},
		} as Partial<TaskJudgement> as TaskJudgement;

		test("AC-1: tier=middle starts the worker with `--model <lanes.models.middle>` and stores model, tier and reason", async () => {
			const h = harness({ models: { current: MODELS } });
			const out = await call(h, { taskSpec: { ...GOOD_SPEC, tier: "middle", tierReason: "일반 구현" }, task: "go" });
			expect(ompArgsOf(h)).toEqual(["--model", SONNET]);
			expect(h.ledger.require(TASK_ID)).toMatchObject({ workerModel: SONNET, tier: "middle", tierReason: "일반 구현" });
			expect(out.split("\n")).toContain("워커: claude-sonnet-5-5 (middle — 일반 구현)");
		});

		test("AC-1: a remote TASK takes the tier model on its host's start too", async () => {
			const h = harness({ models: { current: MODELS }, wslOmpArgs: ["--prewalk"] });
			await call(h, { taskSpec: { ...GOOD_SPEC, tier: "low" }, task: "go", host: "wsl" });
			expect(ompArgsOf(h)).toEqual(["--prewalk", "--model", GLM]);
		});

		test("AC-2: risk L3 with tier=low runs on high and the reply says it was raised", async () => {
			const h = harness({ models: { current: MODELS } });
			const out = await call(h, {
				taskSpec: { ...GOOD_SPEC, risk: "L3", tier: "low", tierReason: "기계적" },
				task: "go",
			});
			expect(ompArgsOf(h)).toEqual(["--model", OPUS]);
			expect(out.split("\n")).toContain("위험 L3 이상이라 워커를 high로 올렸습니다");
			expect(h.ledger.require(TASK_ID).tier).toBe("high");
		});

		test("AC-2/AC-10: risk-floor L2→L3 raises tier=low to high; tier_reason keeps the raise and the original ask", async () => {
			const h = harness({ models: { current: MODELS } });
			const spec = { ...GOOD_SPEC, goal: "DB 마이그레이션을 넣는다", tier: "low", tierReason: "기계적 수선" };
			const out = await call(h, { taskSpec: spec, task: "go" });
			expect(h.ledger.require(TASK_ID)).toMatchObject({
				risk: "L3",
				tier: "high",
				workerModel: OPUS,
				tierReason: "위험 L3 이상 상향(요청 low: 기계적 수선)",
			});
			expect(ompArgsOf(h)).toEqual(["--model", OPUS]);
			expect(out).toContain("위험 L3 이상이라 워커를 high로 올렸습니다");
			expect(out).toContain("위험등급을 L2→L3으로 올렸습니다");
		});

		test("AC-1: the default tier's provider being held starts on the next tier with the reason in the reply", async () => {
			const h = harness({
				models: { current: MODELS },
				quotaFor: (model) => (model === SONNET ? "프로바이더 쿼터 보류(anthropic: 5시간 96% 사용)" : undefined),
			});
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(ompArgsOf(h)).toEqual(["--model", OPUS]);
			expect(h.ledger.require(TASK_ID)).toMatchObject({
				tier: "high",
				workerModel: OPUS,
				tierReason: "기본값 (middle → high, 공급자 소진 우회)",
			});
			expect(out).toContain("워커: claude-opus-5-5 (high — 기본값 (middle → high, 공급자 소진 우회))");
		});

		test("AC-2: an explicit tier and a fully held set keep the refusal (no silent downgrade)", async () => {
			const pinned = harness({
				models: { current: MODELS },
				quotaFor: (model) => (model === SONNET ? "프로바이더 쿼터 보류(anthropic)" : undefined),
			});
			const out = await call(pinned, { taskSpec: { ...GOOD_SPEC, tier: "middle" }, task: "go" });
			expect(out).toContain("시작 거부: 프로바이더 쿼터 보류(anthropic)");

			const exhausted = harness({ models: { current: MODELS }, quota: "프로바이더 쿼터 보류(전부)" });
			const held = await call(exhausted, { taskSpec: GOOD_SPEC, task: "go" });
			expect(held).toContain("시작 거부: 프로바이더 쿼터 보류(전부)");
		});

		test("AC-3: no tier on L2 runs on middle with reason 기본값; a tier missing from lanes.models adds no `--model`", async () => {
			const h = harness({ models: { current: MODELS } });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(ompArgsOf(h)).toEqual(["--model", SONNET]);
			expect(h.ledger.require(TASK_ID)).toMatchObject({ tier: "middle", tierReason: "기본값" });

			const bare = harness({ models: { current: { high: OPUS } } });
			const out = await call(bare, { taskSpec: GOOD_SPEC, task: "go" });
			expect(ompArgsOf(bare)).toEqual([]);
			expect(bare.ledger.require(TASK_ID)).toMatchObject({ tier: "middle", workerModel: null });
			expect(out.split("\n")).toContain("워커: 기본 모델 (middle)");
			// No `lanes` at all: the same.
			const none = harness({ models: { current: undefined } });
			await call(none, { taskSpec: GOOD_SPEC, task: "go" });
			expect(ompArgsOf(none)).toEqual([]);
		});

		test("AC-4: a `--model x/y` pair in workerOmpArgs gives way to the tier model; other arguments stay", async () => {
			const h = harness({ models: { current: MODELS }, workerOmpArgs: ["--model", "x/y", "--foo"] });
			await call(h, { taskSpec: { ...GOOD_SPEC, tier: "low" }, task: "go" });
			const args = ompArgsOf(h);
			expect(args).toEqual(["--foo", "--model", GLM]);
			expect(args.filter((arg) => arg === "--model")).toHaveLength(1);
		});

		test("AC-8: `--model=x/y` gives way to the tier model; with no low model it stays as configured", async () => {
			const h = harness({ models: { current: MODELS }, workerOmpArgs: ["--model=x/y"] });
			await call(h, { taskSpec: { ...GOOD_SPEC, tier: "low" }, task: "go" });
			expect(ompArgsOf(h)).toEqual(["--model", GLM]);

			const kept = harness({ models: { current: { middle: SONNET } }, workerOmpArgs: ["--model=x/y"] });
			await call(kept, { taskSpec: { ...GOOD_SPEC, tier: "low" }, task: "go" });
			expect(ompArgsOf(kept)).toEqual(["--model=x/y"]);
		});

		test("AC-5: a dead worker resumed after lanes.models changed starts on the model stored at registration", async () => {
			const models = { current: MODELS };
			const h = harness({ models });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			models.current = { ...MODELS, middle: "openai/gpt-6" };
			h.herdr.length = 0;
			h.agents.clear();
			expect(await call(h, { taskSpec: { id: TASK_ID } })).toContain("같은 워크트리에서 새 에이전트를 시작했습니다");
			expect(ompArgsOf(h)).toEqual(["--model", SONNET]);
		});

		test("tierConfidence is stored on the row; an out-of-range value is refused before anything is registered", async () => {
			const h = harness({ models: { current: MODELS } });
			for (const bad of [1.5, -0.1, "x"]) {
				await expect(call(h, { taskSpec: { ...GOOD_SPEC, tierConfidence: bad }, task: "go" })).rejects.toThrow(
					"tierConfidence",
				);
			}
			expect(h.ledger.list()).toEqual([]);
			await call(h, {
				taskSpec: { ...GOOD_SPEC, tier: "middle", tierReason: "일반", tierConfidence: 0.88 },
				task: "go",
			});
			expect(h.ledger.require(TASK_ID).tierConfidence).toBe(0.88);
		});

		test("AC-6: a resume carrying tierReason without tier, or tierConfidence, is refused with a message", async () => {
			const h = harness({ models: { current: MODELS } });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			h.herdr.length = 0;
			await expect(call(h, { taskSpec: { id: TASK_ID, tierReason: "더 센 모델" } })).rejects.toThrow(
				"tierReason은 tier와 함께",
			);
			await expect(call(h, { taskSpec: { id: TASK_ID, tierConfidence: 0.5 } })).rejects.toThrow("tierConfidence");
			expect(h.herdr).toEqual([]);
		});

		test("a tier outside high·middle·low is refused before anything is registered", async () => {
			const h = harness({ models: { current: MODELS } });
			await expect(call(h, { taskSpec: { ...GOOD_SPEC, tier: "ultra" }, task: "go" })).rejects.toThrow(
				"taskSpec.tier는 high·middle·low 중 하나여야 합니다",
			);
			expect(h.ledger.list()).toEqual([]);
		});

		test("AC-9: lanes.models is read at every registration, so a changed middle model applies to the next TASK", async () => {
			const models: { current: LaneModelTiers | undefined } = { current: { middle: "a/one" } };
			const h = harness({ models });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			models.current = { middle: "b/two" }; // what a reload does: the config object is replaced
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(starts(h).map((args) => args[args.indexOf("--model") + 1])).toEqual(["a/one", "b/two"]);
			expect(h.ledger.list().map((row) => row.workerModel)).toEqual(["a/one", "b/two"]);
		});

		test("AC-7: the accepted, reached and auto-merge cards carry the worker line", async () => {
			const h = harness({ models: { current: MODELS } });
			await call(h, { taskSpec: { ...GOOD_SPEC, tier: "middle", tierReason: "일반 구현" }, task: "go" });
			const line = "워커: claude-sonnet-5-5 (middle — 일반 구현)";
			const post = h.transport.calls.find((c) => c.method === "createMessage");
			expect(contentOf(post).split("\n")).toContain(line);
			const row = h.ledger.require(TASK_ID);
			expect(buildAcceptedCard(row, { goal: "g" }, undefined).body.split("\n")).toContain(line);
			for (const card of [
				buildReachedCard(row, reached, OWNER),
				buildAutoLandCard(row, reached, { state: "in_flight" }),
			]) {
				expect(card.text.split("\n")).toContain(line);
				expect(card.body.split("\n")).toContain(line);
			}
		});

		test("AC-7: a pre-tier row (tier null) has no worker line; tier=middle with no model reads 기본 모델 (middle)", async () => {
			const h = harness({ models: { current: MODELS } });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const base = h.ledger.require(TASK_ID);
			const old = { ...base, workerModel: null, tier: null, tierReason: null };
			const unset = { ...base, workerModel: null, tier: "middle" as const, tierReason: "기본값" };
			const cards = (row: typeof base) => [
				buildAcceptedCard(row, { goal: "g" }, undefined),
				buildReachedCard(row, reached, OWNER),
				buildAutoLandCard(row, reached, { state: "in_flight" }),
			];
			for (const card of cards(old)) expect(card.text).not.toContain("워커:");
			for (const card of cards(unset)) expect(card.text.split("\n")).toContain("워커: 기본 모델 (middle)");
		});
	});

	describe("agy worker trial (taskSpec worker: agy, config workerAgy)", () => {
		const AGY: WorkerAgyConfig = { model: "gemini-4-hydrogen-high" };
		const L1 = { ...GOOD_SPEC, risk: "L1", worker: "agy" };
		const words = (cmd: string[]): string[] => (cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 2) : cmd);
		const starts = (h: Harness): string[][] =>
			h.herdr.map(words).filter((args) => args[1] === "agent" && args[2] === "start");
		/** The first prompt herdr was handed after each start (now a `--wait` call, like a follow-up). */
		const firstPrompts = (h: Harness): string[] => {
			const prompts: string[] = [];
			let afterStart = false;
			for (const args of h.herdr) {
				if (args[1] === "agent" && args[2] === "start") afterStart = true;
				else if (afterStart && args[1] === "agent" && args[2] === "prompt") {
					prompts.push(args[4] as string);
					afterStart = false;
				}
			}
			return prompts;
		};
		const agyStart = (agent: string, worktree: string): string[] => [
			"herdr",
			"agent",
			"start",
			agent,
			"--kind",
			"agy",
			"--pane",
			"P1",
			"--timeout",
			"60000",
			"--",
			"--model",
			AGY.model,
			"--dangerously-skip-permissions",
			"--settings",
			agySettings([worktree], agySecretsDirs("/home/secrets")),
		];
		const FALLBACK = "agy 워커는 L0·L1 로컬·동시 1개만 — omp ";

		test("AC-1: an L1 local TASK starts `--kind agy` with the model, no prompts, session settings; row agy:<model>", async () => {
			const h = harness({ agy: AGY });
			const out = await call(h, { taskSpec: L1, task: "go" });
			const row = h.ledger.require("T-20261026-01");
			expect(starts(h)).toEqual([agyStart("t-20261026-01", row.worktree)]);
			const settings = JSON.parse(starts(h)[0]?.at(-1) as string);
			expect(settings.trustedWorkspaces).toEqual([row.worktree]);
			expect(settings.permissions.deny).toContain("command(git push)");
			expect(settings.permissions.deny).toContain("read_file(/home/secrets)");
			expect(row).toMatchObject({ workerModel: `agy:${AGY.model}`, tier: "low", risk: "L1" });
			expect(out.split("\n")).toContain(`워커: agy ${AGY.model} (low)`);
			expect(out).not.toContain(FALLBACK);
		});

		test("tierConfidence is stored for a TASK that switched to the agy worker too", async () => {
			const h = harness({ agy: AGY });
			await call(h, { taskSpec: { ...L1, tierConfidence: 0.7 }, task: "go" });
			expect(h.ledger.require("T-20261026-01")).toMatchObject({ workerModel: `agy:${AGY.model}`, tierConfidence: 0.7 });
		});

		test("AC-2: L2, a host, no workerAgy, another agy TASK working or blocked → omp tier worker with a reason line", async () => {
			const cases: Array<[string, Harness, Record<string, unknown>]> = [];
			const l2 = harness({ agy: AGY });
			cases.push(["L2", l2, { taskSpec: { ...L1, risk: "L2" }, task: "go" }]);
			const remote = harness({ agy: AGY });
			cases.push(["host", remote, { taskSpec: L1, task: "go", host: "wsl" }]);
			const unset = harness();
			cases.push(["workerAgy", unset, { taskSpec: L1, task: "go" }]);
			const working = harness({ agy: AGY });
			await call(working, { taskSpec: L1, task: "go" });
			cases.push(["working", working, { taskSpec: L1, task: "go" }]);
			const blocked = harness({ agy: AGY });
			await call(blocked, { taskSpec: L1, task: "go" });
			blocked.ledger.transition("T-20261026-01", "blocked", "bot", "test");
			cases.push(["blocked", blocked, { taskSpec: L1, task: "go" }]);
			const tiers: Array<string | null> = [];
			for (const [label, h, params] of cases) {
				const out = await call(h, params);
				const row = h.ledger.require(`T-20261026-0${h.ledger.list().length}`);
				const reasons = out.split("\n").filter((line) => line.startsWith(FALLBACK));
				expect({ label, reasons: reasons.length }).toEqual({ label, reasons: 1 });
				expect({ label, kind: starts(h).at(-1)?.[5] }).toEqual({ label, kind: "omp" });
				expect({ label, model: row.workerModel }).toEqual({ label, model: null });
				tiers.push(row.tier);
			}
			expect(tiers).toEqual(["middle", "low", "low", "low", "low"]);
		});

		test("AC-2: a dead agy TASK is not resumed while another agy TASK holds the slot; it says why", async () => {
			const h = harness({ agy: AGY });
			await call(h, { taskSpec: L1, task: "go" });
			h.ledger.transition("T-20261026-01", "review", "bot", "test"); // frees the slot
			await call(h, { taskSpec: L1, task: "go" });
			expect(h.ledger.require("T-20261026-02").workerModel).toBe(`agy:${AGY.model}`);
			h.agents.clear();
			h.herdr.length = 0;
			const out = await call(h, { taskSpec: { id: "T-20261026-01" } });
			expect(out).toBe(
				"재개 안 함: agy 워커는 동시 1개만 — T-20261026-02가 점유 중입니다(working·blocked). 그 작업이 끝나거나 닫힌 뒤 다시 재개하세요.",
			);
			expect(starts(h)).toEqual([]);
			expect(h.ledger.require("T-20261026-01").status).toBe("review");
		});

		test("AC-3: resume and follow-up of an agy TASK start `--kind agy` with the same --settings", async () => {
			const h = harness({ agy: AGY });
			await call(h, { taskSpec: L1, task: "go" });
			const row = h.ledger.require("T-20261026-01");
			const first = starts(h)[0];
			h.agents.clear();
			expect(await call(h, { taskSpec: { id: row.taskId } })).toContain("같은 워크트리에서 새 에이전트를 시작했습니다");
			h.agents.clear();
			await call(h, { taskSpec: { id: row.taskId }, task: "오너 답: 그대로 진행" });
			expect(starts(h)).toEqual([first, first, first].map((args) => args as string[]));
			expect(first).toEqual(agyStart(row.agent, row.worktree));
		});

		test("AC-3: an omp TASK's start and resume arguments are unchanged by workerAgy", async () => {
			const plain = harness({ workerOmpArgs: ["--prewalk"] });
			const withAgy = harness({ workerOmpArgs: ["--prewalk"], agy: AGY });
			for (const h of [plain, withAgy]) {
				await call(h, { taskSpec: GOOD_SPEC, task: "go" });
				h.agents.clear();
				await call(h, { taskSpec: { id: "T-20261026-01" } });
			}
			expect(starts(withAgy)).toEqual(starts(plain));
			expect(firstPrompts(withAgy)).toEqual(firstPrompts(plain));
			expect(starts(plain)[0]).toEqual([
				"herdr",
				"agent",
				"start",
				"t-20261026-01",
				"--kind",
				"omp",
				"--pane",
				"P1",
				"--timeout",
				"60000",
				"--",
				"--prewalk",
			]);
		});

		test("an omp TASK's start and resume restart open the first prompt with the worker floors", async () => {
			const h = harness({ workerOmpArgs: ["--prewalk"] });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const row = h.ledger.require("T-20261026-01");
			const [first] = firstPrompts(h);
			expect(first?.startsWith("# jabbu 워커 안내")).toBe(true);
			expect(first).toContain("/home/secrets");
			expect(first).toContain("`task/T-20261026-01` 브랜치에만");
			expect(starts(h)[0]).not.toContain("--append-system-prompt");
			h.agents.clear();
			await call(h, { taskSpec: { id: row.taskId } });
			expect(starts(h)).toHaveLength(2);
			const resumed = firstPrompts(h)[1];
			expect(resumed?.startsWith("# jabbu 워커 안내")).toBe(true);
			expect(resumed).toContain("`task/T-20261026-01` 브랜치에만");
		});

		test("an owner-configured --append-system-prompt passes through; the floors still lead the first prompt", async () => {
			const h = harness({ workerOmpArgs: ["--append-system-prompt", "OWNER RULES"] });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			const args = starts(h)[0] ?? [];
			expect(args.filter((arg) => arg === "--append-system-prompt")).toHaveLength(1);
			expect(args).toContain("OWNER RULES");
			expect(args.join("\n")).not.toContain("# jabbu 워커 안내");
			expect(firstPrompts(h)[0]?.startsWith("# jabbu 워커 안내")).toBe(true);
		});

		test("the recorded start prompt is the instruction itself, not the built prompt (r65 fresh-owner-code F1)", async () => {
			const h = harness({ workerOmpArgs: ["--prewalk"] });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(h.prompts).toHaveLength(1);
			expect(h.prompts[0]).toMatchObject({ host: null, kind: "start" });
			// The dashboard's 마지막 지시 previews the first 120 chars: #1451 recorded the built prompt, whose
			// ~3.9 KB header puts the instruction last, so the preview showed boilerplate instead of it.
			expect(h.prompts[0]?.text).toBe("go");
			// The agent itself still gets floors + prompt.
			expect(firstPrompts(h)[0]?.startsWith("# jabbu 워커 안내")).toBe(true);
		});

		test("AC-4: the agy first prompt opens with the worker floors and has no conversation-only line", async () => {
			const h = harness({ agy: AGY });
			await call(h, { taskSpec: L1, task: "go" });
			h.agents.clear();
			await call(h, { taskSpec: { id: "T-20261026-01" } });
			const prompts = firstPrompts(h);
			expect(prompts).toHaveLength(2);
			for (const prompt of prompts) {
				expect(prompt.startsWith("# jabbu 워커 안내 / jabbu worker floors\n")).toBe(true);
				expect(prompt).toContain("`task/T-20261026-01` 브랜치에만");
				expect(prompt).toContain("needs_owner: yes");
				expect(prompt).toContain("사람에게 보이는 글(PROGRESS·outcome·커밋 메시지·답)은 한국어로 쓴다");
				expect(prompt).toContain(
					"outcome 요약이나 답에서 '통과·검증됨·확인함'을 주장할 때는 같은 문장에 실제로 돌린 명령과 결과 숫자를 함께 쓴다",
				);
				expect(prompt).not.toContain("jabbu-pocket apply");
				expect(prompt).not.toContain("jabbu workspace");
			}
		});

		test("a worker other than agy is refused before anything runs", async () => {
			const h = harness({ agy: AGY });
			await expect(call(h, { taskSpec: { ...L1, worker: "claude" }, task: "go" })).rejects.toThrow(
				"taskSpec.worker는 agy만 받습니다",
			);
			expect(h.herdr).toEqual([]);
			expect(h.ledger.list()).toEqual([]);
		});

		test("r61 F3: two concurrent agy resumes from review start one agent; the other is refused, its row stays review", async () => {
			const h = harness({ agy: AGY });
			await call(h, { taskSpec: L1, task: "go" });
			h.ledger.transition("T-20261026-01", "review", "bot", "test");
			await call(h, { taskSpec: L1, task: "go" });
			h.ledger.transition("T-20261026-02", "review", "bot", "test");
			h.agents.clear();
			h.herdr.length = 0;
			const [first, second] = await Promise.all([
				call(h, { taskSpec: { id: "T-20261026-01" } }),
				call(h, { taskSpec: { id: "T-20261026-02" } }),
			]);
			expect(starts(h).filter((args) => args[5] === "agy")).toHaveLength(1);
			const refused = [first, second].find((out) => out.includes("동시 1개만"));
			expect(refused).toBeDefined();
			expect([first, second].find((out) => out.includes("같은 워크트리에서 새 에이전트를 시작했습니다"))).toBeDefined();
			const statuses = h.ledger
				.list()
				.map((row) => row.status)
				.sort();
			expect(statuses).toEqual(["review", "working"]);
		});

		test("r61 F3: two concurrent agy starts never start two agy agents", async () => {
			const h = harness({ agy: AGY });
			const [first, second] = await Promise.all([
				call(h, { taskSpec: L1, task: "go" }),
				call(h, { taskSpec: L1, task: "go" }),
			]);
			expect(starts(h).filter((args) => args[5] === "agy")).toHaveLength(1);
			const failures = [first, second].filter((out) => out.startsWith("시작 실패:"));
			expect(failures.length).toBeLessThanOrEqual(1);
			if (failures.length === 1) expect(failures[0]).toContain("동시 1개만");
			else expect(starts(h).filter((args) => args[5] === "omp")).toHaveLength(1);
		});

		test("r64 F1: two concurrent agy starts past a force-confirm gap start exactly one and keep its row", async () => {
			// Both starts wait on the owner's force card (quota refusal) before registering, so both rows are in the
			// ledger when the first queued agy check runs: without the fix both are refused (each sees the other as the
			// occupant) and both registrations are discarded.
			const h = harness({ agy: AGY, quota: "할당량 초과", approval: "approved" });
			const [first, second] = await Promise.all([
				call(h, { taskSpec: L1, task: "go", force: true }),
				call(h, { taskSpec: L1, task: "go", force: true }),
			]);
			expect(starts(h).filter((args) => args[5] === "agy")).toHaveLength(1);
			const failures = [first, second].filter((out) => out.startsWith("시작 실패:"));
			expect(failures).toHaveLength(1);
			expect(failures[0]).toContain("동시 1개만");
			expect(h.ledger.list().filter((row) => row.status === "working")).toHaveLength(1);
		});

		test("property (r61 F3): N concurrent agy resumes from review start exactly one agent", async () => {
			await assertAsyncProp(
				fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (n) => {
					const h = harness({ agy: AGY });
					for (let i = 1; i <= n; i++) {
						await call(h, { taskSpec: L1, task: "go" });
						h.ledger.transition(`T-20261026-0${i}`, "review", "bot", "test");
					}
					h.agents.clear();
					h.herdr.length = 0;
					const outs = await Promise.all(
						Array.from({ length: n }, (_, i) => call(h, { taskSpec: { id: `T-20261026-0${i + 1}` } })),
					);
					expect(starts(h).filter((args) => args[5] === "agy")).toHaveLength(1);
					expect(outs.filter((out) => out.includes("동시 1개만"))).toHaveLength(n - 1);
					expect(h.ledger.list().filter((row) => row.status === "working")).toHaveLength(1);
				}),
				25,
			);
		});
	});

	describe("wiki session notes of TASK workers", () => {
		const ENV = ["--env", "OMP_WIKI_NOTE_DISABLE=1"];
		const words = (cmd: string[]): string[] => (cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 2) : cmd);
		/** The `workspace create` / `tab create` calls: where herdr takes the environment of the launched pane. */
		const creates = (h: Harness): string[][] =>
			h.herdr.map(words).filter((args) => (args[1] === "workspace" || args[1] === "tab") && args[2] === "create");

		test("AC-5: a local omp TASK, a remote TASK and an agy TASK all start their pane with --env OMP_WIKI_NOTE_DISABLE=1", async () => {
			const local = harness();
			await call(local, { taskSpec: GOOD_SPEC, task: "go" });
			expect(creates(local)).toHaveLength(1);
			expect(creates(local)[0]).toEqual(expect.arrayContaining(ENV));

			const remote = harness();
			await call(remote, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			expect(creates(remote)).toHaveLength(1);
			expect(creates(remote)[0]).toEqual(expect.arrayContaining(ENV));

			const agy = harness({ agy: { model: "gemini-4-hydrogen-high" } });
			await call(agy, { taskSpec: { ...GOOD_SPEC, risk: "L1", worker: "agy" }, task: "go" });
			expect(agy.herdr.map(words).some((args) => args.includes("agy"))).toBe(true);
			expect(creates(agy)[0]).toEqual(expect.arrayContaining(ENV));
		});

		test("AC-5: a plain remote herdr dispatch (no taskSpec) keeps its pane environment as before", async () => {
			const h = harness();
			await call(h, { host: "wsl", name: "plain-1", task: "go" });
			expect(creates(h)).toHaveLength(1);
			expect(creates(h)[0]).not.toContain("--env");
		});
	});

	describe("[TASK] 프롬프트: 비기록 모드와 기록 모드(recordsRepo)", () => {
		const repos: string[] = [];
		afterEach(() => {
			for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
		});
		const TASK = "T-20261026-01";
		const WORKTREE = "/r/repo-t-20261026-01";
		const firstPrompt = (h: Harness): string => {
			const startAt = h.herdr.findIndex((cmd) => cmd[1] === "agent" && cmd[2] === "start");
			return afterFloors(
				h.herdr.slice(startAt + 1).find((cmd) => cmd[1] === "agent" && cmd[2] === "prompt")?.[4] ?? "",
			);
		};
		const withPlan = { ...GOOD_SPEC, goal: "doc/plans/x.md 를 따라 로그 회전을 넣는다" };

		test("비기록 모드 프롬프트 문구는 예전과 글자 하나 다르지 않다", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			const lines = firstPrompt(h).split("\n");
			expect(lines[0]).toBe(
				`너는 ${TASK} 담당이다. 작업 디렉터리는 ${WORKTREE} (branch task/${TASK}), 기준 문서는 docs/tasks/${TASK}/ (${WORKTREE}/docs/tasks/${TASK})다.`,
			);
			expect(lines).toContain(
				`2. 단계를 마치면 \`[x]\`로 체크하고 \`증거:\`에 \`commit <hash>\` 또는 \`test <명령> → <결과 줄>\`을 붙인다. 단계 커밋에는 docs/tasks/${TASK}/ 갱신을 함께 넣는다(문서를 미커밋으로 남기지 않는다).`,
			);
			expect(lines.some((line) => line.startsWith("스펙: "))).toBe(false);
			expect(firstPrompt(h)).not.toContain("문서를 커밋하지 말고");
			expect(firstPrompt(h)).not.toContain("저장소 밖 기록 디렉터리");
		});

		test("recordsRepo getter is read once per dispatch, so a reload moves the next task's records root", async () => {
			let recordsRepo: string | undefined = "/rec/one";
			let reads = 0;
			const h = harness({
				recordsRepo: () => {
					reads += 1;
					return recordsRepo;
				},
			});
			await call(h, { taskSpec: GOOD_SPEC, task: "구현해" });
			expect(reads).toBe(1); // the pick, the remote steps and the start of one dispatch share one read
			recordsRepo = "/rec/two";
			await call(h, { taskSpec: GOOD_SPEC, task: "구현해" });
			recordsRepo = undefined;
			await call(h, { taskSpec: GOOD_SPEC, task: "구현해" });
			const dirs = h.ledger.listActive().map((row) => row.docsDir);
			expect(dirs).toHaveLength(3);
			expect(dirs[0]?.startsWith("/rec/one/")).toBe(true);
			expect(dirs[1]?.startsWith("/rec/two/")).toBe(true);
			expect(dirs[2]?.startsWith("/rec/")).toBe(false);
		});

		test("dispatchToolOf reads config.recordsRepo of the last reload, not the one at build time", async () => {
			const dir = tempDir("jabbu-reload-dispatch-");
			const clock = { now: () => NOW };
			const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			const config: Record<string, unknown> = {
				homeDir: dir,
				workspaceDir: join(dir, "ws"),
				ompExecutable: "omp",
				timezone: "Asia/Seoul",
				herdr: {},
				dispatchHosts: { far: { ssh: "far.invalid" } },
			};
			const ctx = {
				options: { config, statfs: ROOMY_STATFS, hostLoad: IDLE_HOST_LOAD },
				store,
				channels: registryOf(new DiscordChannel(new FakeDiscordTransport(), { ownerUserId: OWNER })),
				clock,
				frozen: () => undefined,
				requestIdleSweep: () => {},
				router: { mailbox: () => ({ state: { threadRef: "111111111111111111:222222222222222222" } }) },
				log: createLogger({ sink: () => {}, clock, redact }),
			} as unknown as DaemonContext;
			try {
				const tool = dispatchToolOf(ctx, "discord/ch/111111111111111111/t/222222222222222222")(async () => "approved");
				config.recordsRepo = "/rec/reloaded"; // a reload after the child's tool was built
				const reply = await tool.execute(
					{ taskSpec: GOOD_SPEC, task: "구현해", host: "far" },
					{ signal: new AbortController().signal },
				);
				expect(reply).toContain("far에 recordsDir 없음");
			} finally {
				store.close();
			}
		});

		test("기록 모드 프롬프트는 docsDir 절대경로와 '문서를 커밋하지 말고'를 담는다", async () => {
			const recordsRepo = makeRepo(repos);
			const h = harness({ recordsRepo });
			await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			const row = h.ledger.require(TASK);
			const docsDir = `${recordsRepo}/docs/tasks/${TASK}`;
			expect(row.docsDir).toBe(docsDir);
			const lines = firstPrompt(h).split("\n");
			expect(lines[0]).toBe(
				`너는 ${TASK} 담당이다. 작업 디렉터리는 ${WORKTREE} (branch task/${TASK}), 기준 문서는 ${docsDir}/ (저장소 밖 기록 디렉터리)다.`,
			);
			const rule2 = lines.find((line) => line.startsWith("2. ")) ?? "";
			expect(rule2).toContain("문서를 커밋하지 말고 저장만 한다 — jabbu가 기록 저장소에 커밋한다");
			expect(rule2).not.toContain("단계 커밋에는");
			// The other rules are the same words in both modes.
			const plain = harness();
			await call(plain, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			const rest = (text: string): string[] => text.split("\n").filter((line) => /^[3-9]\. /.test(line));
			expect(rest(firstPrompt(h))).toEqual(rest(firstPrompt(plain)));
			// No docs commit on the branch: the documents are written to the records directory only.
			expect(h.host.calls.some((entry) => entry.startsWith("commit "))).toBe(false);
			expect([...h.host.files.keys()].every((path) => path.startsWith(`${docsDir}/`))).toBe(true);
		});

		test("spec이 doc/plans/x.md를 가리키면 <docsDir>/plans/x.md로 복사되고 프롬프트 첫 줄이 '스펙: <그 경로>'이다", async () => {
			const recordsRepo = makeRepo(repos);
			mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
			writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙 X\n- 삭제하지 않는다\n");
			const h = harness({ recordsRepo });
			await call(h, { taskSpec: withPlan, task: "go" });
			const target = `${recordsRepo}/docs/tasks/${TASK}/plans/x.md`;
			expect(h.host.files.get(target)).toBe("# 스펙 X\n- 삭제하지 않는다\n");
			expect(firstPrompt(h).split("\n")[0]).toBe(`스펙: ${target}`);

			// A plan the records checkout does not hold is left out, not an error.
			const missing = harness({ recordsRepo: makeRepo(repos) });
			await call(missing, { taskSpec: withPlan, task: "go" });
			expect(firstPrompt(missing)).not.toContain("스펙: ");
		});

		test("agy 기록 모드: trustedWorkspaces에 워크트리와 docsDir가 들어가고, 비기록 모드는 워크트리만이다", async () => {
			const AGY: WorkerAgyConfig = { model: "gemini-4-hydrogen-high" };
			const L1 = { ...GOOD_SPEC, risk: "L1", worker: "agy" };
			const settingsOf = (h: Harness) => {
				const start = h.herdr.find((cmd) => cmd[1] === "agent" && cmd[2] === "start");
				return JSON.parse(start?.at(-1) as string) as { trustedWorkspaces: string[] };
			};
			const recordsRepo = makeRepo(repos);
			const recorded = harness({ agy: AGY, recordsRepo });
			await call(recorded, { taskSpec: L1, task: "go" });
			expect(settingsOf(recorded).trustedWorkspaces).toEqual([WORKTREE, `${recordsRepo}/docs/tasks/${TASK}`]);
			const plain = harness({ agy: AGY });
			await call(plain, { taskSpec: L1, task: "go" });
			expect(settingsOf(plain).trustedWorkspaces).toEqual([WORKTREE]);
		});

		test("재개 프롬프트도 기록 모드 문구를 쓴다", async () => {
			const recordsRepo = makeRepo(repos);
			const h = harness({ recordsRepo });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			h.agents.add("t-20261026-01");
			h.herdr.length = 0;
			await call(h, { taskSpec: { id: TASK }, task: "계속" });
			const resume = h.herdr.find((cmd) => cmd[1] === "agent" && cmd[2] === "prompt")?.[4] ?? "";
			expect(resume).toContain(`기준 문서는 ${recordsRepo}/docs/tasks/${TASK}/ (저장소 밖 기록 디렉터리)다.`);
			expect(resume).toContain("문서를 커밋하지 말고 저장만 한다");
		});
	});

	describe("headless [TASK] runtime (no herdr): registration", () => {
		const ORIGIN = "jabbu/task/t-20261026-01";

		test("AC-1: with no herdr config a local taskSpec registers a headless row, opens the task origin and sends the start prompt once — herdr never runs", async () => {
			const mailbox = fakeMailbox();
			const h = harness({ noHerdr: true, headless: mailbox.port });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "회전을 구현해" });
			expect(out).toContain("T-20261026-01 등록·시작했습니다");
			expect(out).toContain('jabbu_dispatch {mode:"worker", name:"t-20261026-01"}');
			const row = h.ledger.require("T-20261026-01");
			expect(row.runtime).toBe("headless");
			expect(mailbox.calls.ensured).toEqual([[ORIGIN, `/sessions/${ORIGIN}`]]);
			expect(mailbox.calls.routed).toHaveLength(1);
			const sent = mailbox.calls.routed[0];
			expect(sent).toMatchObject({ originKey: ORIGIN, ownerVerified: true, threadRef: "task:T-20261026-01" });
			expect(sent?.platformMessageId).toStartWith("task:t-20261026-01:start:");
			expect(sent?.text).toContain("너는 T-20261026-01 담당이다");
			expect(sent?.text).toContain("회전을 구현해");
			// No pane, no board link, the start prompt kept for the dashboard like a herdr one.
			expect(h.herdr).toEqual([]);
			expect(h.prompts.map((p) => [p.kind, p.agent])).toEqual([["start", "t-20261026-01"]]);
			expect(h.transport.calls.some((c) => c.method === "createMessage")).toBe(true);
		});

		test("AC-3: with a headless port an L0 agy request starts headless with agy:<model>, herdr on or off", async () => {
			const agyModel = "gemini-4-hydrogen-high";
			const spec = { taskSpec: { ...GOOD_SPEC, risk: "L0", worker: "agy" }, task: "go" };
			for (const noHerdr of [true, false]) {
				const mailbox = fakeMailbox();
				const h = harness({ agy: { model: agyModel }, headless: mailbox.port, noHerdr });
				const out = await call(h, spec);
				expect(h.ledger.require("T-20261026-01")).toMatchObject({
					runtime: "headless",
					workerModel: `agy:${agyModel}`,
				});
				expect(out).toContain(`워커: agy ${agyModel} (low)`);
				expect(mailbox.calls.ensured).toEqual([[ORIGIN, `/sessions/${ORIGIN}`]]);
				expect(mailbox.calls.routed).toHaveLength(1);
				// The print driver puts the floors ahead of the first prompt itself; the routed prompt is the plain brief.
				expect(mailbox.calls.routed[0]?.text).toContain("너는 T-20261026-01 담당이다");
				expect(h.herdr).toEqual([]);
			}
		});

		test("AC-3: a resume keeps the row's runtime — a headless agy row resumes headless, a herdr agy row stays on herdr", async () => {
			const agyModel = "gemini-4-hydrogen-high";
			const spec = { taskSpec: { ...GOOD_SPEC, risk: "L0", worker: "agy" }, task: "go" };
			const mailbox = fakeMailbox();
			const headless = harness({ agy: { model: agyModel }, headless: mailbox.port, noHerdr: true });
			await call(headless, spec);
			mailbox.calls.routed.length = 0;
			const resumed = await call(headless, { taskSpec: { id: "T-20261026-01" }, task: "이어서" });
			expect(resumed).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
			expect(headless.ledger.require("T-20261026-01")).toMatchObject({
				runtime: "headless",
				workerModel: `agy:${agyModel}`,
			});
			expect(mailbox.calls.routed.map((r) => r.platformMessageId.split(":")[2])).toEqual(["followup"]);
			expect(headless.herdr).toEqual([]);

			const herdrRow = harness({ agy: { model: agyModel } });
			await call(herdrRow, spec);
			expect(herdrRow.ledger.require("T-20261026-01").runtime).toBe("herdr");
			herdrRow.herdr.length = 0;
			await call(herdrRow, { taskSpec: { id: "T-20261026-01" }, task: "이어서" });
			expect(herdrRow.ledger.require("T-20261026-01")).toMatchObject({
				runtime: "herdr",
				workerModel: `agy:${agyModel}`,
			});
			expect(herdrRow.herdr.some((cmd) => cmd[1] === "agent")).toBe(true);
		});

		test("AC-5: a host task stays on herdr over ssh even when a headless port is given", async () => {
			const mailbox = fakeMailbox();
			const h = harness({ headless: mailbox.port });
			await call(h, { taskSpec: GOOD_SPEC, task: "go", host: "wsl" });
			expect(h.ledger.require("T-20261026-01")).toMatchObject({ runtime: "herdr", host: "wsl" });
			expect(h.herdr.some((cmd) => cmd[0] === "ssh")).toBe(true);
			expect(mailbox.calls.ensured).toEqual([]);
			expect(mailbox.calls.routed).toEqual([]);
		});

		test("without a headless port a local task is the herdr one as before (unit-test deps)", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(h.ledger.require("T-20261026-01").runtime).toBe("herdr");
			expect(h.herdr.some((cmd) => cmd[1] === "agent" && cmd[2] === "start")).toBe(true);
		});

		test("AC-6: a headless local start is refused by the start-capacity gate with the same words and sends nothing", async () => {
			const mailbox = fakeMailbox();
			const h = harness({
				noHerdr: true,
				headless: mailbox.port,
				disk: { freeBytes: 1024, totalBytes: 100 * 1024 ** 3, asked: [] },
			});
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			expect(out).toStartWith("시작 거부: 디스크 여유 부족");
			expect(h.ledger.list()).toEqual([]);
			expect(mailbox.calls.ensured).toEqual([]);
			expect(mailbox.calls.routed).toEqual([]);
		});

		test("resume of a headless task: a live origin gets the resume prompt after the hold is lifted; a missing one is opened again", async () => {
			const mailbox = fakeMailbox();
			const h = harness({ noHerdr: true, headless: mailbox.port });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			mailbox.calls.routed.length = 0;
			h.ledger.pauseTask("T-20261026-01");
			const live = await call(h, { taskSpec: { id: "T-20261026-01" }, task: "이어서" });
			expect(live).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
			expect(mailbox.calls.routed).toHaveLength(1);
			expect(mailbox.calls.routed[0]?.text).toContain("이어서");
			expect(mailbox.calls.routed[0]?.platformMessageId).toStartWith("task:t-20261026-01:followup:");
			expect(h.ledger.isPaused(h.ledger.require("T-20261026-01"))).toBe(false);

			mailbox.origins.clear();
			mailbox.calls.routed.length = 0;
			const gone = await call(h, { taskSpec: { id: "T-20261026-01" } });
			expect(gone).toContain("같은 워크트리에서 새 에이전트를 시작했습니다");
			expect(mailbox.calls.routed.map((r) => r.platformMessageId.split(":")[2])).toEqual(["start"]);
			expect(h.herdr).toEqual([]);
		});

		test("a headless row: follow-up by name goes to the origin and lifts the owner's hold first; the read reads the session file", async () => {
			const mailbox = fakeMailbox();
			const h = harness({ noHerdr: true, headless: mailbox.port });
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			mailbox.calls.routed.length = 0;
			h.ledger.pauseTask("T-20261026-01");
			const out = await call(h, { mode: "worker", name: "t-20261026-01", task: "다음 단계" });
			expect(out).toContain("후속 지시를 t-20261026-01에 전달했습니다");
			expect(mailbox.calls.routed.map((r) => [r.originKey, r.text])).toEqual([[ORIGIN, "다음 단계"]]);
			expect(h.ledger.isPaused(h.ledger.require("T-20261026-01"))).toBe(false);
			const read = await call(h, { mode: "worker", name: "t-20261026-01" });
			expect(read).toStartWith("▸ t-20261026-01 최근 출력:\n");
			expect(read).toContain("▸ T-20261026-01 AC 0/2");
			expect(h.herdr).toEqual([]);
		});
	});

	describe("force:true capacity override asks the owner on a card", () => {
		const tightDisk = () => ({ freeBytes: 1024, totalBytes: 100 * 1024 ** 3, asked: [] as string[] });
		const forcedEvent = (h: Harness, event: string) => h.logs.some((line) => JSON.parse(line).event === event);

		test("an approved force card starts past a disk refusal with the measured numbers", async () => {
			const h = harness({ approval: "approved", disk: tightDisk() });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go", force: true });
			expect(out).toContain("등록·시작했습니다");
			expect(h.approvals).toHaveLength(1);
			expect(h.approvals[0]?.detail.action).toContain("디스크 여유 부족");
			expect(forcedEvent(h, "task_start_forced")).toBe(true);
			expect(h.ledger.list()).toHaveLength(1);
		});

		test("a denied force card refuses the start and registers nothing", async () => {
			const h = harness({ approval: "denied", disk: tightDisk() });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go", force: true });
			expect(out).toStartWith("시작 거부: 디스크 여유 부족");
			expect(h.approvals).toHaveLength(1);
			expect(h.ledger.list()).toEqual([]);
			expect(h.herdr).toEqual([]);
			expect(forcedEvent(h, "task_start_forced")).toBe(false);
		});

		test("force:true with no approver refuses the start", async () => {
			const h = harness({ disk: tightDisk() });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go", force: true });
			expect(out).toStartWith("시작 거부: 디스크 여유 부족");
			expect(h.approvals).toHaveLength(0);
			expect(h.ledger.list()).toEqual([]);
		});

		test("a free-text reply to the force card is not approval", async () => {
			const h = harness({ approval: { replied: "강행해" }, disk: tightDisk() });
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go", force: true });
			expect(out).toStartWith("시작 거부: 디스크 여유 부족");
			expect(h.approvals).toHaveLength(1);
			expect(h.ledger.list()).toEqual([]);
		});

		// round 35 F3: a wrong-typed force is a type error — without it the override is silently dropped
		// (coerced to false) and a capacity refusal is raised again with no hint.
		test("a wrong-typed force is refused instead of being dropped", async () => {
			const h = harness();
			await expect(call(h, { taskSpec: GOOD_SPEC, task: "go", force: "true" })).rejects.toThrow(
				"force must be true or false",
			);
			expect(h.ledger.list()).toEqual([]);
		});

		// round 16 (dispatch F6): a quota hold plus a disk refusal asked the owner twice (one card each); both
		// reasons go on one card now.
		test("force:true with a quota hold and a disk refusal asks the owner once, with both reasons", async () => {
			const h = harness({
				approval: "approved",
				disk: tightDisk(),
				quota: "프로바이더 쿼터 보류(anthropic: 5시간 96% 사용)",
			});
			const out = await call(h, { taskSpec: GOOD_SPEC, task: "go", force: true });
			expect(out).toContain("등록·시작했습니다");
			expect(h.approvals).toHaveLength(1);
			expect(h.approvals[0]?.detail.action).toContain("프로바이더 쿼터 보류");
			expect(h.approvals[0]?.detail.action).toContain("디스크 여유 부족");
			expect(forcedEvent(h, "task_start_forced")).toBe(true);
			expect(h.ledger.list()).toHaveLength(1);
		});
	});

	describe("taskSpec.branch and dispatchHosts.<h>.branchRules", () => {
		const RULE: BranchRule = {
			repoPrefix: "/r/",
			exclude: ["/r/personal"],
			pattern: "^feature/\\d{6}-[^\\s/]+$",
			example: "feature/YYYYMM-기능명",
		};
		const RISKY = "git push --force origin main";
		const HANGUL = "feature/202611-배너교체";
		const rows = (h: Harness) => (h.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

		test("AC-1: a ruled repository without a branch is refused before the approval card, leaving nothing behind", async () => {
			const h = harness({ wslBranchRules: [RULE], approval: "approved" });
			await expect(call(h, { host: "wsl", taskSpec: GOOD_SPEC, task: RISKY })).rejects.toThrow("feature/YYYYMM-기능명");
			expect(h.approvals).toEqual([]);
			expect(rows(h)).toBe(0);
			expect(h.host.calls).toEqual([]);
			expect([...h.host.files.keys()]).toEqual([]);
			expect(h.herdr).toEqual([]);
		});

		test("AC-2: a non-matching branch is refused, a matching one names the row and the worktree branch", async () => {
			const h = harness({ wslBranchRules: [RULE], approval: "approved" });
			await expect(call(h, { host: "wsl", taskSpec: { ...GOOD_SPEC, branch: "task/x" }, task: RISKY })).rejects.toThrow(
				"feature/YYYYMM-기능명",
			);
			expect(h.approvals).toEqual([]);
			expect(rows(h)).toBe(0);
			expect(h.host.calls).toEqual([]);

			expect(await call(h, { host: "wsl", taskSpec: { ...GOOD_SPEC, branch: HANGUL }, task: "go" })).toContain(
				"등록·시작했습니다",
			);
			expect(h.ledger.require("T-20261026-01").branch).toBe(HANGUL);
			expect(h.host.calls[0]).toBe(`create /r/repo-t-20261026-01 ${HANGUL}`);
		});

		test("AC-3: an unruled repository takes the default, or the given name", async () => {
			const h = harness({ wslBranchRules: [{ ...RULE, repoPrefix: "/company/" }] });
			await call(h, { host: "wsl", taskSpec: GOOD_SPEC, task: "go" });
			expect(h.ledger.require("T-20261026-01").branch).toBe("task/T-20261026-01");
			await call(h, { host: "wsl", taskSpec: { ...GOOD_SPEC, repo: "/r/other", branch: "my/work" }, task: "go" });
			expect(h.ledger.require("T-20261026-02").branch).toBe("my/work");
			const excluded = harness({ wslBranchRules: [RULE] });
			await call(excluded, { host: "wsl", taskSpec: { ...GOOD_SPEC, repo: "/r/personal" }, task: "go" });
			expect(excluded.ledger.require("T-20261026-01").branch).toBe("task/T-20261026-01");
		});

		test("an unsafe branch is refused on a local repository too, and resume takes no branch", async () => {
			const h = harness();
			await expect(call(h, { taskSpec: { ...GOOD_SPEC, branch: "a;b" }, task: "go" })).rejects.toThrow(
				"taskSpec.branch",
			);
			expect(rows(h)).toBe(0);
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			await expect(call(h, { taskSpec: { id: "T-20261026-01", branch: "x" } })).rejects.toThrow();
		});
	});

	describe("taskSpec.base and dispatchHosts.<h>.branchRules[].base", () => {
		const RULE: BranchRule = {
			repoPrefix: "/r/",
			pattern: "^feature/\\d{6}-[^\\s/]+$",
			example: "feature/YYYYMM-기능명",
			base: "origin/master",
		};
		const BRANCH = "feature/202611-x";
		const RISKY = "git push --force origin main";
		const rows = (h: Harness) => (h.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

		test("AC-2: taskSpec.base beats the rule's base, the rule beats HEAD", async () => {
			const ruled = harness({ wslBranchRules: [RULE] });
			await call(ruled, {
				host: "wsl",
				taskSpec: { ...GOOD_SPEC, branch: BRANCH, base: "origin/develop" },
				task: "go",
			});
			await call(ruled, { host: "wsl", taskSpec: { ...GOOD_SPEC, branch: BRANCH }, task: "go" });
			expect(ruled.host.bases).toEqual(["origin/develop", "origin/master"]);
			const plain = harness({ wslBranchRules: [{ ...RULE, base: undefined }] });
			await call(plain, { host: "wsl", taskSpec: { ...GOOD_SPEC, branch: BRANCH }, task: "go" });
			await call(plain, { taskSpec: GOOD_SPEC, task: "go" });
			await call(plain, { taskSpec: { ...GOOD_SPEC, base: "release/1" }, task: "go" });
			expect(plain.host.bases).toEqual(["HEAD", "HEAD", "release/1"]);
		});

		test("AC-2: a resume takes no base", async () => {
			const h = harness();
			await call(h, { taskSpec: GOOD_SPEC, task: "go" });
			await expect(call(h, { taskSpec: { id: "T-20261026-01", base: "origin/master" } })).rejects.toThrow();
			expect(h.host.bases).toEqual(["HEAD"]);
		});

		test("AC-4: an unsafe base is refused before the approval card, leaving nothing behind", async () => {
			for (const host of [undefined, "wsl"]) {
				const h = harness({ approval: "approved" });
				const spec = { ...GOOD_SPEC, base: "origin/master;id" };
				await expect(call(h, { ...(host === undefined ? {} : { host }), taskSpec: spec, task: RISKY })).rejects.toThrow(
					"taskSpec.base",
				);
				expect(h.approvals).toEqual([]);
				expect(rows(h)).toBe(0);
				expect(h.host.calls).toEqual([]);
				expect(h.herdr).toEqual([]);
			}
		});
	});

	describe("taskSpec.base on a real git repository", () => {
		const dirs: string[] = [];
		afterEach(() => {
			for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
		});

		/** A bare origin and a clone whose checkout sits on another branch, with a master commit the clone has not fetched. */
		function world() {
			const root = tempDir("jabbu-base-world-");
			dirs.push(root);
			const seed = makeRepo(dirs, "jabbu-base-seed-");
			git(seed, "branch", "-m", "master");
			git(root, "clone", "-q", "--bare", seed, "origin.git");
			const origin = join(root, "origin.git");
			const clone = join(root, "work");
			git(root, "clone", "-q", origin, "work");
			git(clone, "checkout", "-q", "-b", "other");
			writeFileSync(join(clone, "other.txt"), "other\n");
			git(clone, "add", "--", "other.txt");
			git(clone, "commit", "-q", "-m", "other work");
			const staleMaster = git(clone, "rev-parse", "origin/master");
			writeFileSync(join(seed, "new.txt"), "new\n");
			git(seed, "add", "--", "new.txt");
			git(seed, "commit", "-q", "-m", "new on origin");
			git(seed, "push", "-q", origin, "master");
			const latest = git(seed, "rev-parse", "master");
			const recordsRepo = makeRepo(dirs, "jabbu-base-records-");
			return { clone, latest, staleMaster, recordsRepo, worktree: `${clone}-t-20261026-01` };
		}
		const start = (w: ReturnType<typeof world>, base: string) => {
			const h = harness({ recordsRepo: w.recordsRepo, hostOps: createTaskHostOps({ recordsRepo: w.recordsRepo }) });
			return { h, result: call(h, { taskSpec: { ...GOOD_SPEC, repo: w.clone, base }, task: "go" }) };
		};

		test("AC-3: base origin/master forks the worktree from origin's newest master, untracked, and says so", async () => {
			const w = world();
			expect(w.latest).not.toBe(w.staleMaster);
			expect(git(w.clone, "rev-parse", "HEAD")).not.toBe(w.latest);
			const { h, result } = start(w, "origin/master");
			expect(await result).toContain("T-20261026-01 등록·시작했습니다");

			expect(git(w.worktree, "rev-parse", "HEAD")).toBe(w.latest);
			const row = h.ledger.require("T-20261026-01");
			expect(row.baseSha).toBe(w.latest);
			expect(() => git(w.worktree, "rev-parse", "--abbrev-ref", "@{u}")).toThrow();

			const spec = readFileSync(join(row.docsDir, "spec.md"), "utf8");
			expect(spec).toContain("\nbase: origin/master\n");
			expect(spec).toContain(`\nbaseSha: ${w.latest}\n`);
			const line = `기준: origin/master (${w.latest.slice(0, 7)})`;
			expect(readFileSync(join(row.docsDir, "context.md"), "utf8")).toContain(line);
			expect(JSON.stringify(h.transport.calls)).toContain(line);
		});

		test("AC-4: a base that does not exist, or a failing fetch, rolls the registration back", async () => {
			for (const base of ["origin/nope", "no-such-branch"]) {
				const w = world();
				const { h, result } = start(w, base);
				const text = await result;
				expect(text, base).toContain("시작 실패");
				expect(text, base).toContain("등록을 되돌렸습니다");
				expect(h.ledger.list().length, base).toBe(0);
				expect(existsSync(w.worktree), base).toBe(false);
				expect(existsSync(join(w.recordsRepo, "docs", "tasks")), base).toBe(false);
				expect(git(w.clone, "branch", "--list", "task/*"), base).toBe("");
				expect(JSON.stringify(h.transport.calls), base).not.toContain("기준:");
			}
		});
	});
});

describe("task-resume-model", () => {
	const NOW = Date.parse("2026-11-21T00:00:00Z");
	const SONNET = "anthropic/claude-sonnet-5-5";
	const OPUS = "anthropic/claude-opus-5-5";
	const GLM = "zai/glm-5.3";
	const MODELS: LaneModelTiers = { high: OPUS, middle: SONNET, low: GLM };
	const SPEC = {
		title: "로그 회전",
		risk: "L2",
		goal: "로그 회전을 넣는다",
		scope: ["src/log.ts"],
		exclusions: ["배포"],
		acceptance: ["회전 테스트가 통과한다"],
		repo: "/r/repo",
	};
	const TASK_ID = "T-20261121-01";
	const PROGRESS =
		"---\nstatus: working\ncurrent: S2\nnext: 테스트를 쓴다\n---\n# 단계\n- [x] S1: 조사 | 증거: commit abc1234\n";

	function setup(approve?: ApprovalResult) {
		const db = new Database(":memory:", { strict: true });
		const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => NOW } });
		const files = new Map<string, string>();
		const existing = new Set<string>();
		const herdr: string[][] = [];
		const agents = new Set<string>();
		const failStart = { value: false };
		/** A `--wait` follow-up prompt fails (herdr down): a live-agent resume/follow-up fails on it. */
		const failPrompt = { value: false };
		/** The owner closes the task while a resume prompt is in flight (r56 D-F2). */
		const closeMidResume = { value: false };
		const screen = Array.from({ length: 120 }, (_, i) => `screen-line-${i + 1}`).join("\n");
		const host = {
			async pathExists(path: string): Promise<HostResult<boolean>> {
				return { ok: true, value: existing.has(path) };
			},
			async createWorktree(input: { worktree: string }) {
				existing.add(input.worktree);
				return { ok: true as const, value: null };
			},
			async removeWorktree() {},
			async writeFile(path: string, content: string) {
				files.set(path, content);
				return { ok: true as const, value: null };
			},
			async readFile(path: string) {
				return { ok: true as const, value: files.get(path) };
			},
			async progressLag() {
				return {
					ok: true as const,
					value: { progressCommit: "abc1234", codeCommitsSince: 0, progressDirty: false, otherDirty: 0 },
				};
			},
			async commitDocs() {
				return { ok: true as const, value: "abc1234" };
			},
			async headOf() {
				return { sha: "e".repeat(40), clean: true };
			},
		} as unknown as TaskHostOps & TaskResumeOps;
		const run: ProcessRunner = async (cmd) => {
			herdr.push(cmd);
			const ok = (stdout = "{}") => ({ code: 0, stdout, timedOut: false });
			if (cmd[1] === "agent" && cmd[2] === "list") {
				return ok(
					JSON.stringify({
						result: { agents: [...agents].map((name) => ({ name, workspace_id: `W-${name}`, tab_id: `T-${name}` })) },
					}),
				);
			}
			if (cmd[1] === "workspace" && cmd[2] === "list") return ok(JSON.stringify({ result: { workspaces: [] } }));
			if ((cmd[1] === "workspace" || cmd[1] === "tab") && cmd[2] === "create") {
				return ok(
					JSON.stringify({
						result: { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } },
					}),
				);
			}
			if (cmd[1] === "workspace" && cmd[2] === "close") {
				agents.clear();
				return ok();
			}
			if (cmd[1] === "agent" && cmd[2] === "read") return ok(screen);
			if (cmd[1] === "agent" && cmd[2] === "start") {
				if (failStart.value) return { code: 1, stdout: "boom", timedOut: false };
				agents.add(cmd[3] as string);
			}
			if (cmd[1] === "agent" && cmd[2] === "prompt" && cmd.includes("--wait") && failPrompt.value) {
				return { code: 1, stdout: "", stderr: "agent prompt failed: boom", timedOut: false };
			}
			if (cmd[1] === "agent" && cmd[2] === "prompt" && closeMidResume.value)
				ledger.transition(TASK_ID, "done", "human", "owner closed meanwhile");
			return ok();
		};
		const tool = buildDispatchTool({
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			ompExecutable: "omp",
			homeDir: "/home",
			workspaceDir: "/ws",
			herdr: {},
			laneModels: () => MODELS,
			...(approve === undefined ? {} : { approve: async () => approve }),
			run,
			log: { info: () => {}, warn: () => {} },
			tasks: {
				ledger,
				timezone: "Asia/Seoul",
				threadRef: () => "111111111111111111:222222222222222222",
				rootText: () => "[TASK] 로그 회전",
				channels: registryOf(new DiscordChannel(new FakeDiscordTransport(), { ownerUserId: OWNER })),
				now: () => NOW,
				hostOps: () => host,
				hostLoad: IDLE_HOST_LOAD,
				diskHeadroom: (path) => diskHeadroom(path, ROOMY_STATFS),
			},
		});
		const call = (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });
		return { ledger, files, existing, herdr, agents, failStart, failPrompt, closeMidResume, call, screen };
	}

	const startsOf = (herdr: string[][]) => herdr.filter((c) => c[1] === "agent" && c[2] === "start");
	const promptsOf = (herdr: string[][]) => herdr.filter((c) => c[1] === "agent" && c[2] === "prompt");

	describe("TASK resume on another worker tier", () => {
		test("tier=high restarts on the high model; the handoff brief rides the first input", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			const row = h.ledger.require(TASK_ID);
			h.files.set(`${row.worktree}/docs/tasks/${TASK_ID}/PROGRESS.md`, PROGRESS);
			h.herdr.length = 0;

			const out = await h.call({
				taskSpec: { id: TASK_ID, tier: "high", tierReason: "더 센 모델이 필요" },
				task: "이어서",
			});

			expect(out).toContain("middle(anthropic/claude-sonnet-5-5) → high(anthropic/claude-opus-5-5)");
			expect(h.ledger.require(TASK_ID)).toMatchObject({
				tier: "high",
				workerModel: OPUS,
				tierReason: "더 센 모델이 필요",
			});
			const start = startsOf(h.herdr);
			expect(start).toHaveLength(1);
			const args = start[0] as string[];
			// A resume restart is a [TASK] start on herdr-omp: its floors lead the first prompt, not an argument.
			expect(args.slice(args.indexOf("--") + 1)).toEqual(["--model", OPUS]);
			const prompt = (promptsOf(h.herdr)[0] as string[])[4] as string;
			expect(prompt.startsWith("# jabbu 워커 안내")).toBe(true);
			expect(prompt).toContain("인계:");
			expect(prompt).toContain("current: S2");
			expect(prompt).toContain(`docs/tasks/${TASK_ID}/spec.md`);
			expect(prompt).toContain("screen-line-120");
			expect(prompt).toContain("screen-line-41");
			expect(prompt).not.toContain("screen-line-40\n");
			expect(prompt).toEndWith("이어서");
			expect(h.herdr.some((c) => c[1] === "workspace" && c[2] === "close")).toBe(true);
			expect(Object.keys(h.ledger.require(TASK_ID).notices).some((key) => key.startsWith("model-change:"))).toBe(true);
		});

		test("a resume without tier keeps the registered model and carries no handoff brief", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			h.herdr.length = 0;
			await h.call({ taskSpec: { id: TASK_ID }, task: "이어서" });
			expect(h.ledger.require(TASK_ID).workerModel).toBe(SONNET);
			expect(h.herdr.some((c) => c[1] === "workspace" && c[2] === "close")).toBe(false);
			expect(((promptsOf(h.herdr)[0] as string[])[4] as string).includes("인계:")).toBe(false);
		});

		test("a failed start puts the registered worker back", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			h.failStart.value = true;
			const out = await h.call({ taskSpec: { id: TASK_ID, tier: "high" } });
			expect(out).toContain("재개 실패");
			expect(h.ledger.require(TASK_ID)).toMatchObject({ tier: "middle", workerModel: SONNET });
		});

		test("a task closed mid-resume returns a closed-meanwhile message and closes the just-prompted worker (r56 D-F2)", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			h.closeMidResume.value = true;
			h.herdr.length = 0;

			const out = await h.call({ taskSpec: { id: TASK_ID }, task: "이어서" });

			expect(out).toContain("그 사이");
			expect(out).toContain("닫혔습니다");
			expect(h.ledger.require(TASK_ID).status).toBe("done");
			// The resume prompt reached the live agent before the close — and the worker was closed after it.
			expect(promptsOf(h.herdr)).toHaveLength(1);
			expect(h.herdr.some((c) => c[1] === "workspace" && c[2] === "close")).toBe(true);
			expect(h.agents.size).toBe(0);
		});

		test("a failed resume keeps the owner hold: the task stays paused, not silently unpaused", async () => {
			const switched = setup();
			await switched.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			switched.ledger.pauseTask(TASK_ID);
			switched.failStart.value = true;
			const failed = await switched.call({ taskSpec: { id: TASK_ID, tier: "high" } });
			expect(failed).toContain("재개 실패");
			expect(switched.ledger.isPaused(switched.ledger.require(TASK_ID))).toBe(true);

			const prompted = setup();
			await prompted.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			prompted.ledger.pauseTask(TASK_ID);
			prompted.failPrompt.value = true;
			const failedPrompt = await prompted.call({ taskSpec: { id: TASK_ID }, task: "이어서" });
			expect(failedPrompt).toContain("재개 실패");
			expect(prompted.ledger.isPaused(prompted.ledger.require(TASK_ID))).toBe(true);

			prompted.failPrompt.value = false;
			const ok = await prompted.call({ taskSpec: { id: TASK_ID }, task: "이어서" });
			expect(ok).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
			expect(prompted.ledger.isPaused(prompted.ledger.require(TASK_ID))).toBe(false);
		});

		test("a throwing resume keeps the owner hold: a rejected handoff gate re-pauses instead of silently unpausing", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			const row = h.ledger.require(TASK_ID);
			// The handoff brief carries PROGRESS.md: a destructive line scans high_risk, and with no approver the gate
			// rejects instead of returning a failure — the throw path `releaseHold`'s `fail()` never saw before.
			h.files.set(
				`${row.worktree}/docs/tasks/${TASK_ID}/PROGRESS.md`,
				`${PROGRESS}- [ ] S2: 정리 \`rm -rf /tmp/old-logs\`\n`,
			);
			h.ledger.pauseTask(TASK_ID);
			await expect(h.call({ taskSpec: { id: TASK_ID, tier: "high" }, task: "이어서" })).rejects.toThrow(
				"위험 검사에서 막혔습니다",
			);
			expect(h.ledger.isPaused(h.ledger.require(TASK_ID))).toBe(true);
		});

		test("a failed follow-up keeps the owner hold", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			h.ledger.pauseTask(TASK_ID);
			h.failPrompt.value = true;
			const out = await h.call({ mode: "worker", name: "t-20261121-01", task: "다음 단계" });
			expect(out).toContain("전달 실패");
			expect(h.ledger.isPaused(h.ledger.require(TASK_ID))).toBe(true);

			h.failPrompt.value = false;
			const ok = await h.call({ mode: "worker", name: "t-20261121-01", task: "다음 단계" });
			expect(ok).toContain("후속 지시를 t-20261121-01에 전달했습니다");
			expect(h.ledger.isPaused(h.ledger.require(TASK_ID))).toBe(false);
		});

		test("a failed resume of a blocked task keeps the owner hold; a task that moved to review meanwhile fails cleanly", async () => {
			const blocked = setup();
			await blocked.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			blocked.ledger.transition(TASK_ID, "blocked", "bot", "막힘");
			blocked.ledger.pauseTask(TASK_ID);
			blocked.failPrompt.value = true;
			const failedBlocked = await blocked.call({ taskSpec: { id: TASK_ID }, task: "이어서" });
			expect(failedBlocked).toContain("재개 실패");
			expect(blocked.ledger.require(TASK_ID).status).toBe("blocked");
			expect(blocked.ledger.isPaused(blocked.ledger.require(TASK_ID))).toBe(true);

			const moved = setup();
			await moved.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			moved.ledger.pauseTask(TASK_ID);
			moved.ledger.transition(TASK_ID, "review", "bot", "outcome reached");
			moved.failPrompt.value = true;
			const failedMoved = await moved.call({ taskSpec: { id: TASK_ID }, task: "이어서" });
			expect(failedMoved).toContain("재개 실패");
			expect(moved.ledger.require(TASK_ID).status).toBe("review");
		});

		test("a review task with an active PR landing is not resumed: the landing is not orphaned", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			const row = h.ledger.require(TASK_ID);
			h.ledger.transition(TASK_ID, "review", "bot", "outcome reached");
			const land = {
				mode: "pr" as const,
				requestedBy: "auto" as const,
				sha: "a".repeat(40),
				baseBranch: "main",
				prLand: { branch: row.branch },
			};
			h.ledger.setLand(TASK_ID, { ...land, state: "active" as const });
			const startsBefore = startsOf(h.herdr).length;
			const promptsBefore = promptsOf(h.herdr).length;
			const refused = await h.call({ taskSpec: { id: TASK_ID }, task: "하나 더 고쳐" });
			expect(refused).toContain("재개 안 함");
			expect(refused).toContain("PR 반영 진행 중");
			expect(h.ledger.require(TASK_ID).status).toBe("review");
			expect(startsOf(h.herdr)).toHaveLength(startsBefore);
			expect(promptsOf(h.herdr)).toHaveLength(promptsBefore);

			// A held (not active) landing does not block the resume.
			h.ledger.setLand(TASK_ID, { ...land, state: "held" as const, reason: "막힘" });
			const ok = await h.call({ taskSpec: { id: TASK_ID }, task: "이어서" });
			expect(ok).toContain("살아 있는 에이전트에 재개 프롬프트를 보냈습니다");
			expect(h.ledger.require(TASK_ID).status).toBe("working");
		});

		test("tierConfidence and unknown keys on a resume are refused before anything runs", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			h.herdr.length = 0;
			await expect(h.call({ taskSpec: { id: TASK_ID, tierConfidence: 0.5 } })).rejects.toThrow("tierConfidence");
			await expect(h.call({ taskSpec: { id: TASK_ID, tier: "ultra" } })).rejects.toThrow("high·middle·low");
			await expect(h.call({ taskSpec: { id: TASK_ID, title: "x" } })).rejects.toThrow("id");
			expect(h.herdr).toEqual([]);
		});

		test("a high-risk command planted in PROGRESS.md refuses the switch before the old worker is closed", async () => {
			const h = setup();
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			const row = h.ledger.require(TASK_ID);
			h.files.set(
				`${row.worktree}/docs/tasks/${TASK_ID}/PROGRESS.md`,
				`${PROGRESS}- [ ] S2: 정리: rm -rf /var/lib/x\n`,
			);
			h.herdr.length = 0;

			await expect(h.call({ taskSpec: { id: TASK_ID, tier: "high" }, task: "이어서" })).rejects.toThrow(
				"위험 검사에서 막혔습니다",
			);
			expect(h.ledger.require(TASK_ID)).toMatchObject({ tier: "middle", workerModel: SONNET });
			expect(startsOf(h.herdr)).toHaveLength(0);
			expect(h.herdr.some((c) => c[1] === "workspace" && c[2] === "close")).toBe(false);
			expect(h.agents.size).toBe(1);
		});

		test("an owner-approved high-risk brief resumes on the new worker and says so", async () => {
			const h = setup("approved");
			await h.call({ taskSpec: { ...SPEC, tier: "middle" }, task: "go" });
			const row = h.ledger.require(TASK_ID);
			h.files.set(
				`${row.worktree}/docs/tasks/${TASK_ID}/PROGRESS.md`,
				`${PROGRESS}- [ ] S2: 정리: rm -rf /var/lib/x\n`,
			);
			h.herdr.length = 0;

			const out = await h.call({ taskSpec: { id: TASK_ID, tier: "high" }, task: "이어서" });
			expect(out).toContain("middle(anthropic/claude-sonnet-5-5) → high(anthropic/claude-opus-5-5)");
			expect(out).toContain("위험 검사: high_risk 승인됨 (rm_rf_absolute)");
			expect(startsOf(h.herdr)).toHaveLength(1);
		});
	});
});
