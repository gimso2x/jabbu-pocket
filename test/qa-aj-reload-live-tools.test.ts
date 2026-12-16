import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { PresetConfig } from "../src/config-presets";
import { openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { dispatchToolOf } from "../src/daemon/daemon-dispatch-tool";
import { buildPresetTool } from "../src/daemon/daemon-preset-tool";
import { DiscordChannel } from "../src/discord/channel";
import { buildDispatchTool } from "../src/dispatch/tool";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import type { TaskHostOps, TaskResumeOps } from "../src/tasks/host";
import { TaskLedger } from "../src/tasks/ledger";
import { diskHeadroom, IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { ROOMY_STATFS } from "./helpers/disk";
import { useTempDirs } from "./helpers/tracked-temp-dir";

// A host tool is built once per omp child, but a config reload can change `recordsRepo` and `presets` afterwards:
// each later call must see the config the last reload left, and a removed presets block must answer, not crash.
const NOW = Date.parse("2026-11-13T06:00:00Z");
const ORIGIN = "discord/ch/300000000000000001";
const CLOCK = { now: () => NOW };
const SIGNAL = new AbortController().signal;
const SPEC = {
	title: "로그 회전",
	risk: "L1",
	goal: "로그 회전을 넣는다",
	scope: ["src/log.ts"],
	exclusions: ["배포"],
	acceptance: ["회전 테스트가 통과한다"],
	repo: "/r/repo",
};

describe("reloaded config reaches host tools built before the reload", () => {
	const tempDir = useTempDirs();

	describe("jabbu_set_preset", () => {
		const PRESETS: Record<string, PresetConfig> = { claude: { label: "Claude" }, codex: { label: "Codex" } };
		const setup = (presets: Record<string, PresetConfig> | undefined) => {
			const dir = tempDir("jabbu-reload-preset-");
			const store = openBotStore(join(dir, "jabbu.db"), CLOCK, "Asia/Seoul");
			store.ensureOrigin(ORIGIN, join(dir, "sessions"));
			const config: { presets?: Record<string, PresetConfig> } = presets === undefined ? {} : { presets };
			const ctx = {
				options: { config },
				store,
				channels: registryOf(),
				log: createLogger({ sink: () => {}, clock: CLOCK, redact }),
				router: { mailbox: () => ({ stopWhenIdle: async () => {} }) },
			} as unknown as DaemonContext;
			return { config, store, ctx };
		};

		test("a preset added by a reload is selectable and a removed one is reported as missing", async () => {
			const { config, store, ctx } = setup({ claude: PRESETS.claude as PresetConfig });
			try {
				const [tool] = buildPresetTool(ctx, ORIGIN);
				if (tool === undefined) throw new Error("no preset tool");
				expect(await tool.execute({ preset: "codex" }, { signal: SIGNAL })).toContain("그런 프리셋이 없습니다");
				config.presets = PRESETS;
				expect(await tool.execute({ preset: "codex" }, { signal: SIGNAL })).toContain("Codex");
				config.presets = { codex: PRESETS.codex as PresetConfig };
				const answer = await tool.execute({ preset: "claude" }, { signal: SIGNAL });
				expect(answer).toContain("그런 프리셋이 없습니다");
				expect(answer).toContain("있는 프리셋: codex");
			} finally {
				store.close();
			}
		});

		test("presets removed or emptied by a reload answer instead of throwing", async () => {
			const { config, store, ctx } = setup(PRESETS);
			try {
				const [tool] = buildPresetTool(ctx, ORIGIN);
				if (tool === undefined) throw new Error("no preset tool");
				delete config.presets;
				expect(await tool.execute({ preset: "claude" }, { signal: SIGNAL })).toBe("설정된 프리셋이 없습니다.");
				config.presets = {};
				expect(await tool.execute({ preset: "claude" }, { signal: SIGNAL })).toBe("설정된 프리셋이 없습니다.");
				expect(store.getCursor(`preset:${ORIGIN}`)).toBeUndefined();
			} finally {
				store.close();
			}
		});
	});

	describe("jabbu_dispatch recordsRepo", () => {
		/** A ledger and a remote-host entry with no `recordsDir`: the start refuses it only while a `recordsRepo` is set. */
		const ledgerOf = () =>
			new TaskLedger(new Database(":memory:", { strict: true }), { timezone: "Asia/Seoul", clock: CLOCK });
		const unused = async (): Promise<never> => {
			throw new Error("not reached");
		};
		const hostOps = (): TaskHostOps & TaskResumeOps => ({
			pathExists: async () => ({ ok: true, value: false }),
			createWorktree: async () => ({ ok: true, value: null }),
			removeWorktree: async () => {},
			writeFile: async () => ({ ok: true, value: null }),
			readFile: async () => ({ ok: true, value: undefined }),
			readBytes: async () => ({ ok: true, value: undefined }),
			commitDocs: async () => ({ ok: true, value: "abc1234" }),
			readPlan: unused,
			removeRecords: async () => {},
			progressLag: unused,
			commitOnTaskBranch: unused,
			runCheck: unused,
			headOf: async () => ({ sha: "e".repeat(40), clean: true }),
			branchDiff: unused,
		});
		const run: ProcessRunner = async (cmd) => {
			if (cmd[2] === "create") {
				const result = { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } };
				return { code: 0, stdout: JSON.stringify({ result }), timedOut: false };
			}
			const list = cmd[2] === "list" ? (cmd[1] === "agent" ? { agents: [] } : { workspaces: [] }) : {};
			return { code: 0, stdout: JSON.stringify({ result: list }), timedOut: false };
		};

		test("a getter is read per call, so a reload moves the next task's records root", async () => {
			const ledger = ledgerOf();
			let recordsRepo: string | undefined = "/rec/one";
			let reads = 0;
			const tool = buildDispatchTool({
				originKey: `${ORIGIN}/t/100000000000000001`,
				ompExecutable: "omp",
				homeDir: "/home",
				workspaceDir: "/ws",
				herdr: {},
				run,
				log: { info: () => {}, warn: () => {} },
				tasks: {
					ledger,
					timezone: "Asia/Seoul",
					threadRef: () => "300000000000000001:100000000000000001",
					rootText: () => "[TASK] L1 로그 회전",
					channels: registryOf(new DiscordChannel(new FakeDiscordTransport(), { ownerUserId: OWNER })),
					now: () => NOW,
					hostOps,
					hostLoad: IDLE_HOST_LOAD,
					diskHeadroom: (path) => diskHeadroom(path, ROOMY_STATFS),
					recordsRepo: () => {
						reads += 1;
						return recordsRepo;
					},
				},
			});
			await tool.execute({ taskSpec: SPEC, task: "구현해" }, { signal: SIGNAL });
			expect(reads).toBe(1); // the pick, the remote steps and the start of one dispatch share one read
			recordsRepo = "/rec/two";
			await tool.execute({ taskSpec: SPEC, task: "구현해" }, { signal: SIGNAL });
			recordsRepo = undefined;
			await tool.execute({ taskSpec: SPEC, task: "구현해" }, { signal: SIGNAL });
			const dirs = ledger.listActive().map((row) => row.docsDir);
			expect(dirs).toHaveLength(3);
			expect(dirs[0]?.startsWith("/rec/one/")).toBe(true);
			expect(dirs[1]?.startsWith("/rec/two/")).toBe(true);
			expect(dirs[2]?.startsWith("/rec/")).toBe(false);
		});

		test("dispatchToolOf reads config.recordsRepo of the last reload, not the one at build time", async () => {
			const dir = tempDir("jabbu-reload-dispatch-");
			const store = openBotStore(join(dir, "jabbu.db"), CLOCK, "Asia/Seoul");
			const logs: string[] = [];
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
				clock: CLOCK,
				frozen: () => undefined,
				requestIdleSweep: () => {},
				router: { mailbox: () => ({ state: { threadRef: "300000000000000001:100000000000000001" } }) },
				log: createLogger({ sink: (line) => logs.push(line), clock: CLOCK, redact }),
			} as unknown as DaemonContext;
			try {
				const tool = dispatchToolOf(ctx, `${ORIGIN}/t/100000000000000001`)(async () => "approved");
				config.recordsRepo = "/rec/reloaded"; // a reload after the child's tool was built
				const reply = await tool.execute({ taskSpec: SPEC, task: "구현해", host: "far" }, { signal: SIGNAL });
				expect(reply).toContain("far에 recordsDir 없음");
			} finally {
				store.close();
			}
		});
	});
});
