import { expect, test } from "bun:test";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { buildWorkerFloorsPrompt } from "../src/safety/prompt";
import type { TaskDispatchDeps } from "../src/tasks/dispatch";
import {
	herdrPromptTooLong,
	localPromptTooLong,
	MAX_LOCAL_ARG_BYTES,
	startHerdrAgent,
} from "../src/tasks/dispatch-herdr";
import type { TaskRow } from "../src/tasks/ledger";

/** A recorder for the herdr spawns `startHerdrAgent` would make; every call fails. */
function fakeRun(calls: string[][]): ProcessRunner {
	return async (cmd) => {
		calls.push(cmd);
		return { code: 1, stdout: "", stderr: "no herdr", timedOut: false };
	};
}

function fixture(run: ProcessRunner): { deps: TaskDispatchDeps; row: TaskRow } {
	const deps = {
		workspaceDir: "/tmp/jabbu-herdr-test",
		secretsDir: "/tmp/jabbu-herdr-test/secrets",
		run,
		originKey: "discord/ch/1",
	} as unknown as TaskDispatchDeps;
	const row = {
		agent: "t-20261208-01",
		worktree: "/tmp/jabbu-herdr-test/repo",
		branch: "task/T-20261208-01",
		workerModel: null,
		host: null,
	} as unknown as TaskRow;
	return { deps, row };
}

/** The floors bytes of the fixture row, so the test can land the task exactly on the cap. */
function floorsBytes(deps: TaskDispatchDeps, row: TaskRow): number {
	return Buffer.byteLength(buildWorkerFloorsPrompt(deps.secretsDir, row, deps.promptLanguage));
}

test("a local start whose task tops the single-arg cap is refused before any herdr spawn (r67 r-lists F3)", async () => {
	const calls: string[][] = [];
	const { deps, row } = fixture(fakeRun(calls));
	const over = "x".repeat(MAX_LOCAL_ARG_BYTES); // floors push the task well past the cap
	const out = await startHerdrAgent(deps, row, over, true, undefined);
	expect(out.ok).toBe(false);
	if (!out.ok)
		expect(out.error).toBe(
			`task가 너무 깁니다(지시문 ${MAX_LOCAL_ARG_BYTES}바이트 + 워커 안내 ${floorsBytes(deps, row) + 2}바이트, 로컬 한 인자 상한 ${MAX_LOCAL_ARG_BYTES}바이트). 지시문을 줄이거나 파일로 저장하고 경로를 넘기세요`,
		);
	// No spawn at all: no workspace is created, so nothing leaks.
	expect(calls).toEqual([]);
});

test("a local start at exactly the single-arg cap proceeds to the spawn (r67 r-lists F3)", async () => {
	const calls: string[][] = [];
	const { deps, row } = fixture(fakeRun(calls));
	const atCap = "x".repeat(MAX_LOCAL_ARG_BYTES - floorsBytes(deps, row) - 2); // task is exactly the cap
	const out = await startHerdrAgent(deps, row, atCap, true, undefined);
	expect(out.ok).toBe(false);
	// The check passed: the start proceeded to its first spawn (workspace create, before any prompt).
	if (!out.ok) expect(out.error).toContain("workspace create failed");
	expect(calls[0]?.slice(0, 2)).toEqual(["herdr", "workspace"]);
	// One byte more, and the refusal fires before any spawn.
	const calls2: string[][] = [];
	const { deps: deps2, row: row2 } = fixture(fakeRun(calls2));
	const pastCap = "x".repeat(MAX_LOCAL_ARG_BYTES - floorsBytes(deps2, row2) - 2 + 1);
	expect((await startHerdrAgent(deps2, row2, pastCap, true, undefined)).ok).toBe(false);
	expect(calls2).toEqual([]);
});

test("a remote start keeps the ssh refusal, before any ssh call (r67 r-lists F3)", async () => {
	const calls: string[][] = [];
	const { deps, row } = fixture(fakeRun(calls));
	const out = await startHerdrAgent(deps, row, "x".repeat(200_000), true, { ssh: "wsl-ssh" });
	expect(out.ok).toBe(false);
	if (!out.ok) expect(out.error).toContain("ssh 상한 100000바이트");
	expect(calls).toEqual([]);
});

test("herdrPromptTooLong picks the ssh budget over ssh and the single-arg cap locally", () => {
	expect(herdrPromptTooLong("x".repeat(200_000), "wsl")).toContain("task too long for ssh");
	expect(herdrPromptTooLong("x".repeat(200_000), null)).toContain("task too long for a single argument");
	expect(herdrPromptTooLong("go", null)).toBeUndefined();
	expect(herdrPromptTooLong("go", "wsl")).toBeUndefined();
	expect(localPromptTooLong("x".repeat(MAX_LOCAL_ARG_BYTES))).toBeUndefined();
	expect(localPromptTooLong("x".repeat(MAX_LOCAL_ARG_BYTES + 1))).toContain("limit 131072");
});
