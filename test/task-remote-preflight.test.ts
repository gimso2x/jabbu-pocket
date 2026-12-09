// r58 remote-worker F2+F5: a [TASK] start/resume on an ssh-omp host gets the same preflight a free-form
// remote start gets — a deleted worktree or a missing omp/profile refuses before the start script runs.
// r63 remote-preflight F5: herdr rows go through the same gate (herdr problems only: ssh/cwd).

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DiscordChannel } from "../src/discord/channel";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { resumeTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import { acceptanceItems } from "../src/tasks/docs";
import type { TaskHostOps, TaskResumeOps } from "../src/tasks/host";
import { TaskLedger } from "../src/tasks/ledger";
import { CHANNEL, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const NOW = Date.parse("2026-12-08T00:00:00Z");
const THREAD = "400000000000000001";

/** A dead ssh-omp [TASK] row and the deps to resume it; the fake host answers the health check from `health`. */
function rig(health: string, botOmpProfile?: string, runtime: "ssh-omp" | "herdr" = "ssh-omp") {
	const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
		timezone: "Asia/Seoul",
		clock: { now: () => NOW },
	});
	const row = ledger.register({
		title: "원격 작업",
		risk: "L2",
		originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
		threadRef: `${CHANNEL}:${THREAD}`,
		host: "node2",
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나"]),
		runtime,
	});
	const startScripts: string[] = [];
	const workspaceScripts: string[] = [];
	const run: ProcessRunner = async (cmd) => {
		const script = cmd.at(-1) ?? "";
		// herdr runs arrive as separate, single-quoted argv elements (`ssh … 'herdr' 'agent' 'list'`), not one script.
		const flat = cmd.join(" ").replaceAll("'", "");
		if (script.includes("PROFILE") && script.includes("--version")) return { code: 0, stdout: health, timedOut: false };
		if (flat.includes("agent list")) return { code: 0, stdout: '{"result":{"agents":[]}}', timedOut: false };
		if (flat.includes("workspace list")) {
			workspaceScripts.push(flat);
			return { code: 0, stdout: '{"result":{"workspaces":[]}}', timedOut: false };
		}
		if (script.includes("systemd-run")) {
			startScripts.push(script);
			return { code: 0, stdout: "", timedOut: false };
		}
		if (script.includes("is-active")) return { code: 0, stdout: "NO\n", timedOut: false };
		return { code: 0, stdout: "", timedOut: false };
	};
	const transport = new FakeDiscordTransport();
	const hostOps = {
		pathExists: async () => ({ ok: true, value: true }),
		readFile: async () => ({ ok: false, error: "no docs" }),
		progressLag: async () => ({
			ok: true,
			value: { progressCommit: "", codeCommitsSince: 0, progressDirty: false, otherDirty: 0 },
		}),
	} as unknown as TaskHostOps & TaskResumeOps;
	const deps: TaskDispatchDeps = {
		ledger,
		originKey: row.originKey,
		threadRef: () => row.threadRef,
		rootText: () => undefined,
		channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		now: () => NOW,
		timezone: "Asia/Seoul",
		workspaceDir: "/h/workspace",
		dispatchHosts: { node2: { ssh: "node2-box", runtime, workDir: "/srv/w" } },
		...(botOmpProfile === undefined ? {} : { ompProfile: botOmpProfile }),
		secretsDir: "/h/secrets",
		run,
		healthCache: createHostHealthCache(),
		hostOps: () => hostOps,
		log: { info() {}, warn() {} },
	};
	return { row, deps, startScripts, workspaceScripts };
}

describe("[TASK] resume preflight on an ssh-omp host", () => {
	test("a deleted worktree refuses the resume and no start script runs", async () => {
		const { row, deps, startScripts } = rig("OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n");
		const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
		expect(text).toContain("재개 실패: 시작 거부:");
		expect(text).toContain("작업 디렉터리가 없습니다");
		expect(startScripts).toEqual([]);
	});

	test("a missing bot profile refuses the resume with the bot profile's name", async () => {
		const { row, deps, startScripts } = rig("OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n", "bot-prof");
		const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
		expect(text).toContain("재개 실패: 시작 거부:");
		expect(text).toContain("프로필 bot-prof이 호스트에 없습니다");
		expect(startScripts).toEqual([]);
	});

	test("a passing check resumes in the worktree", async () => {
		const { row, deps, startScripts } = rig("OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n");
		const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
		expect(text).toContain("새 에이전트를 시작했습니다");
		expect(startScripts).toHaveLength(1);
		expect(startScripts[0]).toContain(row.worktree);
	});
});

describe("[TASK] resume preflight on a herdr host", () => {
	test("a deleted worktree refuses the resume and no herdr workspace command runs", async () => {
		const { row, deps, workspaceScripts } = rig(
			"OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n",
			undefined,
			"herdr",
		);
		const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
		expect(text).toContain("재개 실패: 시작 거부:");
		expect(text).toContain("작업 디렉터리가 없습니다");
		expect(workspaceScripts).toEqual([]);
	});

	test("a missing profile does not refuse a herdr resume: the preflight passes and the herdr start proceeds", async () => {
		const { row, deps, workspaceScripts } = rig(
			"OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n",
			undefined,
			"herdr",
		);
		const text = await resumeTask(deps, { id: row.taskId, task: "다시 해", host: undefined });
		expect(text).not.toContain("시작 거부");
		expect(workspaceScripts).toHaveLength(1);
	});
});
