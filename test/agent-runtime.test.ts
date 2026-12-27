import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentKind, type JabbuConfig, loadConfig } from "../src/config";
import { isUnattendedOrigin, withUnattendedEnv } from "../src/daemon/bot-driver";
import type { DaemonContext } from "../src/daemon/daemon-context";
import {
	isPeerDialogRefused,
	PEER_APPROVAL_DENIED,
	PEER_DIALOG_NOTICE,
	PEER_DISPATCH_DENIED,
	peerDialogRefusal,
	runHostTool,
	turnAutonomyOf,
	wrapHostTools,
} from "../src/daemon/host-tool-run";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { botRpcEnv } from "../src/daemon/run";
import { getRuntime, runtimeHasHostTools } from "../src/daemon/runtime";
import { type SshOmpRow, sshOmpCheckHost, sshOmpRuntime } from "../src/dispatch/ssh-omp-runtime";
import { systemdLaunchLines } from "../src/dispatch/ssh-omp-scripts";
import { parseForm } from "../src/omp/form";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import { noticeAnswer } from "../src/safety/choice-common";
import { openStore } from "../src/store/db";
import type { InboundRow } from "../src/store/db-rows";
import { makeHome } from "./helpers/bot-home";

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

test("routes undefined/omp/agy to their runtimes with expected capabilities", () => {
	const def = getRuntime(undefined);
	const omp = getRuntime("omp");
	const agy = getRuntime("agy");
	expect(def).toBe(omp);
	expect(omp.kind).toBe("omp");
	expect(omp.capabilities).toEqual({ hostTools: true, hostMcp: false, ownerDialogs: true });
	expect(agy.kind).toBe("agy");
	expect(agy.capabilities).toEqual({ hostTools: true, hostMcp: true, ownerDialogs: false });
});

test("throws on unknown runtime kind", () => {
	expect(() => getRuntime("unknown-kind" as AgentKind)).toThrow("unknown agent runtime");
});

test("runtimeHasHostTools matches runtime capabilities and live HostMcpServer readiness", () => {
	expect(runtimeHasHostTools(undefined, false)).toBe(true);
	expect(runtimeHasHostTools("omp", false)).toBe(true);
	expect(runtimeHasHostTools("omp", true)).toBe(true);
	expect(runtimeHasHostTools("agy", true)).toBe(true);
	expect(runtimeHasHostTools("agy", false)).toBe(false);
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

// 프로바이더 해석: agy 기본값과 모델 접두 해석.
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

const okRun = (stdout: string): RunProcessResult => ({ code: 0, stdout, timedOut: false });

const hostToolBox = (turnOpRef: string): Parameters<typeof runHostTool>[0] =>
	({ turnOpRef, trackHostTool: <T>(fn: () => Promise<T>) => fn() }) as unknown as Parameters<typeof runHostTool>[0];

const assistantSessionJson = (text: string): string =>
	JSON.stringify({
		lines: [JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } })],
	});

const SSH_ROW: SshOmpRow = {
	agent: "t-20261203-01",
	worktree: "/home/worker/work/wt/t-20261203-01",
	workerModel: "anthropic/claude-sonnet-5",
};

function unquoteRemote(word: string): string {
	return word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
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

	test("accepts ssh-omp dispatchHosts with pool/repos/memory limits", () => {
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
		expect(loaded.dispatchHosts?.node2).toMatchObject({
			ssh: "node2",
			runtime: "ssh-omp",
			ompBin: "/home/worker/.bun/bin/omp",
			memoryMax: "6G",
			pool: { enabled: true, weight: 10, maxWorkers: 3 },
		});
	});

	test("rejects invalid ssh-omp host fields and refuses the removed herdr keys", () => {
		const host = (extra: Record<string, unknown>): Record<string, unknown> => ({
			dispatchHosts: { node2: { ssh: "node2", ...extra } },
		});
		const badCases: Array<[Record<string, unknown>, string]> = [
			[host({ runtime: "podman" }), "dispatchHosts.node2.runtime"],
			[host({ runtime: "ssh-omp", memoryMax: "6GB" }), "dispatchHosts.node2.memoryMax"],
			[host({ runtime: "ssh-omp", pool: { enabled: "yes" } }), "dispatchHosts.node2.pool.enabled"],
			[host({ runtime: "ssh-omp", pool: { enabled: true, weight: 200 } }), "dispatchHosts.node2.pool.weight"],
			[host({ runtime: "ssh-omp", repos: { "/a/../b": "/a" } }), "dispatchHosts.node2.repos./a/../b"],
			[{ herdr: {} }, "herdr"],
			[{ dispatchHosts: { node2: { ssh: "node2", herdrBin: "/x/herdr" } } }, "dispatchHosts.node2.herdrBin"],
			[{ dispatchHosts: { node2: { ssh: "node2", runtime: "herdr" } } }, "dispatchHosts.node2.runtime"],
		];
		for (const [patch, field] of badCases) {
			const dir = writeRawConfig(patch);
			expect(() => loadConfig(dir), JSON.stringify(patch)).toThrow(`field=${field}`);
		}
	});
});

const row = SSH_ROW;

test("covers all 7 ssh-omp runtime methods with safe quoting and tilde expansion", async () => {
	const calls: Array<{ cmd: string[]; opts: RunProcessOptions }> = [];
	let phase = "start";
	const replies: Record<string, RunProcessResult> = {
		"exists-yes": okRun("YES\n"),
		"exists-fail": { code: 255, stdout: "", stderr: "Connection refused", timedOut: false },
		"status-work": okRun("active\nyes\n/home/worker/.jabbu-workers/t-20261203-01/session/a.jsonl\n"),
		"status-idle": okRun("inactive\nyes\n\n"),
		"status-gone": okRun("inactive\nno\n\n"),
		"read-text": okRun(
			`STATE inactive\nSESS-PATH \nTEXT\n${"x".repeat(3999)}😀${"z".repeat(10)}secret ${`sk-${"a".repeat(24)}`}`,
		),
		"read-sess": okRun("STATE inactive\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\n"),
		"read-sess-py": okRun(assistantSessionJson("세션 백업 답")),
		"interrupt-ok": okRun("inactive\n"),
		"interrupt-busy": okRun("active\n"),
	};
	const run: ProcessRunner = async (cmd, opts) => {
		calls.push({ cmd, opts });
		return replies[phase] ?? okRun("");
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
				? okRun("STATE inactive\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\n")
				: okRun(assistantSessionJson("세션 백업 답"));
		},
	}));
	expect(await sessRt.read(row)).toEqual({
		ok: true,
		output: "답을 남기지 못하고 끝났습니다.\n마지막으로 남은 글(앞 지시의 글일 수 있습니다):\n세션 백업 답",
	});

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
		async () => okRun("omp+systemd-run ready\n"),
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
	const { run, scripts } = recording(() => okRun("inactive\n"));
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

	const closed = recording(() => okRun(""));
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
		if (script.includes("0000-start")) return okRun("");
		if (script.includes('cat > "$DIR/pending/')) return { code: 255, stdout: "QUEUED\n", timedOut: false };
		if (script.includes("ActiveState")) return okRun("inactive\n");
		return okRun("");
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
	const { run, scripts } = recording(() => okRun("inactive\n"));
	expect(await rtOf(run).close(row)).toEqual({ ok: true });
	const script = scripts[0] ?? "";
	expect(script).toContain('rm -f "$DIR/pending/"*.txt');
	expect(script).toContain("systemctl --user stop --no-block");
	expect(script).not.toContain('systemctl --user stop "');
	// The outcome is the state re-read at the end, not the ssh call's own fate.
	expect(script.trimEnd().split("\n").at(-1)).toContain("ActiveState --value");

	// A unit still active after the bounded wait is a real failure, not a timeout misreport.
	const busy = recording(() => okRun("active\n"));
	expect(await rtOf(busy.run).close(row)).toEqual({ ok: false, error: expect.stringContaining("still active") });
});

test("interrupt still reports the re-read state when the unit stays active (F5)", async () => {
	const { run } = recording(() => okRun("active\n"));
	expect(await rtOf(run).interrupt(row)).toMatchObject({ confirmed: false, status: "working" });
});

test("interrupt treats a deactivating unit as still running, not stopped (r73 F5)", async () => {
	const { run } = recording(() => okRun("deactivating\n"));
	expect(await rtOf(run).interrupt(row)).toMatchObject({
		confirmed: false,
		status: "working",
		text: expect.stringContaining("deactivating"),
	});
});

test("close fails while the unit is still deactivating (r73 F5)", async () => {
	const { run } = recording(() => okRun("deactivating\n"));
	expect(await rtOf(run).close(row)).toEqual({ ok: false, error: expect.stringContaining("still deactivating") });
});

test("the stop waits read ActiveState until inactive, with a 15 s budget (r73 F5)", async () => {
	const { run, scripts } = recording(() => okRun("inactive\n"));
	expect(await rtOf(run).interrupt(row)).toMatchObject({ confirmed: true, status: "idle" });
	const interruptScript = scripts[0] ?? "";
	// 10 s after the SIGINT, then a detached stop and 5 s more: `is-active` is already false while the unit
	// is still deactivating, so neither wait can use it.
	expect(interruptScript).toContain("seq 1 50");
	expect(interruptScript).toContain("seq 1 25");
	expect(interruptScript).toContain('case "$s" in inactive|failed) break');
	expect(interruptScript).not.toContain(`is-active -q "\${unit}" || break`);

	const closed = recording(() => okRun("inactive\n"));
	expect(await rtOf(closed.run).close(row)).toEqual({ ok: true });
	expect(closed.scripts[0]).toContain("seq 1 75");
	expect(closed.scripts[0]).toContain('case "$s" in inactive|failed) break');

	// The launch wait gets the same 15 s grace: a unit still shutting down must not fail the next start.
	const launch = systemdLaunchLines("jabbu-w-t-20261203-01.service", "");
	expect(launch).toContain("seq 1 150");
	expect(launch).toContain("deactivating");
});

test("read does not serve the previous turn's answer while a run is in flight (F6)", async () => {
	// Unit active: the TEXT payload is stale, so the session tail wins.
	const active = recording((_script, step) =>
		step === 1
			? okRun("STATE active\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\nTEXT\n이전 턴 답")
			: okRun(assistantSessionJson("진행 중 답")),
	);
	expect(await rtOf(active.run).read(row)).toEqual({ ok: true, output: "진행 중 답" });
	// Unit idle: the TEXT payload is the completed turn's answer.
	const idle = recording(() =>
		okRun("STATE inactive\nSESS-PATH /home/worker/.jabbu-workers/a/s.jsonl\nTEXT\n완료된 답"),
	);
	expect(await rtOf(idle.run).read(row)).toEqual({ ok: true, output: "완료된 답" });
	// Unit active with no session yet: an empty answer, not the stale one.
	const starting = recording(() => okRun("STATE active\nSESS-PATH \nTEXT\n이전 턴 답"));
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
	const ok = recording(() => okRun("QUEUED\n"));
	expect(await rtOf(ok.run).prompt(row, "후속 지시")).toEqual({ ok: true });
});

test("the launch wait covers a deactivating unit, not just an active one (F7)", async () => {
	const { run, scripts } = recording(() => okRun("QUEUED\n"));
	expect(await rtOf(run).prompt(row, "후속 지시")).toEqual({ ok: true });
	expect(scripts[0]).toContain("deactivating");
	expect(scripts[0]).not.toContain(`is-active -q "\${unit}" || break`);
});

test("isUnattendedOrigin and withUnattendedEnv mark monitor, task and lane origins as OMP_UNATTENDED=1", () => {
	expect(isUnattendedOrigin("monitor/m-1")).toBe(true);
	expect(isUnattendedOrigin("jabbu/task/t-1")).toBe(true);
	expect(isUnattendedOrigin("jabbu/work/lane-1")).toBe(true);
	expect(isUnattendedOrigin("discord/dm/123")).toBe(false);
	expect(withUnattendedEnv(botRpcEnv(undefined, {}), true).env.OMP_UNATTENDED).toBe("1");
	expect(withUnattendedEnv(botRpcEnv(undefined, {}), false).env.OMP_UNATTENDED).toBeUndefined();
});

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

test("peer turns block ask/form and dispatch, injected turns keep their cards, both clear on owner steer", async () => {
	const home = makeHome("jabbu-store-autonomy-");
	const store = openStore({
		path: join(home.dir, "jabbu.db"),
		clock: { now: () => 1_000 },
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
		const peerBox = hostToolBox("op-peer");

		expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: true, peer: true });
		expect(isPeerDialogRefused(store, peerBox, origin, "ask")).toBe(true);
		expect(isPeerDialogRefused(store, peerBox, origin, "form")).toBe(true);
		expect(isPeerDialogRefused(store, peerBox, origin, "select")).toBe(false);
		await expect(runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).rejects.toThrow(
			PEER_DISPATCH_DENIED,
		);
		let approvalCalls = 0;
		await expect(
			runHostTool(
				peerBox,
				origin,
				async () => {
					approvalCalls += 1;
					return "ok";
				},
				{ toolName: "jabbu_request_approval", store },
			),
		).rejects.toThrow(PEER_APPROVAL_DENIED);
		expect(approvalCalls).toBe(0);
		const [wrappedApproval] = wrapHostTools(
			[
				{
					name: "jabbu_request_approval",
					label: "approval",
					description: "approval",
					parameters: {},
					execute: async () => {
						approvalCalls += 1;
						return "ok";
					},
				},
			],
			peerBox,
			origin,
			store,
		);
		await expect(wrappedApproval?.execute({}, { signal: new AbortController().signal })).rejects.toThrow(
			PEER_APPROVAL_DENIED,
		);
		expect(approvalCalls).toBe(0);
		expect(
			peerDialogRefusal(store, peerBox, origin, {
				method: "ask",
				id: "q",
				questions: [{ id: "a", question: "?", options: [{ label: "예" }] }],
			}),
		).toEqual({ answers: [{ id: "a", selectedOptions: [], customInput: PEER_DIALOG_NOTICE }] });
		await expect(
			runHostTool(peerBox, origin, async () => "ok", { toolName: "discord_send_file", store }),
		).resolves.toBe("ok");

		// Owner steer clears autonomy.
		store.recordInbound({ platformMessageId: "m-steer", originKey: origin, textRef: "go", threadRef: "1:1" });
		store.markDispatched("m-steer", { opRef: "op-peer", entryCursor: null });
		expect(turnAutonomyOf(store, peerBox, origin)).toEqual({ autonomous: false, peer: false });
		expect(isPeerDialogRefused(store, peerBox, origin, "ask")).toBe(false);
		await expect(runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).resolves.toBe(
			"ok",
		);
		await expect(
			runHostTool(peerBox, origin, async () => "ok", { toolName: "jabbu_request_approval", store }),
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
		const injBox = hostToolBox("op-inj");

		expect(turnAutonomyOf(store, injBox, origin)).toEqual({ autonomous: true, peer: false });
		expect(isPeerDialogRefused(store, injBox, origin, "ask")).toBe(false);
		expect(isPeerDialogRefused(store, injBox, origin, "form")).toBe(false);
		const injAsk = {
			method: "ask" as const,
			id: "q",
			questions: [{ id: "a", question: "?", options: [{ label: "예" }] }],
		};
		expect(peerDialogRefusal(store, injBox, origin, injAsk)).toBeUndefined();
		await expect(runHostTool(injBox, origin, async () => "ok", { toolName: "jabbu_dispatch", store })).resolves.toBe(
			"ok",
		);
		await expect(
			runHostTool(injBox, origin, async () => "ok", { toolName: "jabbu_request_approval", store }),
		).resolves.toBe("ok");

		// Fake unit check with rowOf helper.
		const fakeStore = { listInbound: () => [rowOf({ peerUserId: "p", opRef: "op-1" })] };
		expect(turnAutonomyOf(fakeStore, { turnOpRef: "op-1" }, origin)).toEqual({ autonomous: true, peer: true });
	} finally {
		store.close();
		home.remove();
	}
});

test("a refused peer ask/form is answered with the notice as free text, never cancelled (cancel aborts the turn)", () => {
	expect(
		noticeAnswer(
			{
				method: "ask",
				id: "d1",
				questions: [
					{ id: "a", question: "레인으로 열까요?", options: [{ label: "예" }, { label: "아니오" }], recommended: 0 },
					{ id: "b", question: "어느 쪽?", options: [{ label: "왼쪽" }], multi: true },
				],
			},
			PEER_DIALOG_NOTICE,
		),
	).toEqual({
		answers: [
			{ id: "a", selectedOptions: [], customInput: PEER_DIALOG_NOTICE },
			{ id: "b", selectedOptions: [], customInput: PEER_DIALOG_NOTICE },
		],
	});

	const form = parseForm(
		'<form><fieldset><legend>진행?</legend><label><input type="radio" name="go" value="yes" checked> 예</label><label><input type="radio" name="go" value="no"> 아니오</label></fieldset>' +
			'<fieldset><legend>대상</legend><label><input type="checkbox" name="what" value="x"> X</label><label><input type="checkbox" name="what" value="y"> Y</label></fieldset>' +
			'<label>메모 <input type="text" name="note"></label>' +
			'<label>지역 <select name="region"><option value="kr">KR</option></select></label>' +
			'<label><input type="checkbox" name="tests" value="yes" checked> 시험</label></form>',
	);
	if (form === undefined) throw new Error("form did not parse");
	expect(noticeAnswer({ method: "form", id: "d2", form }, PEER_DIALOG_NOTICE)).toEqual({
		data: { go: PEER_DIALOG_NOTICE, what: [PEER_DIALOG_NOTICE], note: PEER_DIALOG_NOTICE },
	});
	const selects = parseForm(
		'<form><label>도구 <select name="tools" multiple><option value="a">A</option><option value="b">B</option></select></label></form>',
	);
	if (selects === undefined) throw new Error("form did not parse");
	// No field takes free text: the notice goes in a shape omp reads before it refuses the value, so it quotes it.
	expect(noticeAnswer({ method: "form", id: "d4", form: selects }, PEER_DIALOG_NOTICE)).toEqual({
		data: { tools: [PEER_DIALOG_NOTICE] },
	});

	expect(noticeAnswer({ method: "confirm", id: "d3", title: "t", message: "m" }, PEER_DIALOG_NOTICE)).toBeUndefined();
});
