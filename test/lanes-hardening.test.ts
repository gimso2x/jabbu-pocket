import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerQuestionOf } from "../src/lanes/owner-silence";
import { parseExternalPrInput } from "../src/lanes/pr";
import { runTreeProc } from "../src/lanes/proc-runner";
import { parseQaVerdict } from "../src/lanes/qa";
import { buildChildEnv } from "../src/omp/env";
import { aliveNotZombie as alive } from "./helpers/process-wait";
import { within } from "./helpers/within";

// 레인 축이 보여 주는 텍스트의 글자 수 컷이 이모지(서로게이트 쌍) 중간을 끊지 않아야 한다: PR 제목(`gh pr create
// --title` 인자), 오너 무응답 추천안(스레드 공지·레인 프롬프트), QA 발견(알림 카드 인용) 모두 고아 서로게이트가
// 그대로 Discord·GitHub로 나가면 전송이 깨진다.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("externalPr.title 컷은 이모지를 통째로 버린다(TITLE_MAX 경계)", () => {
	const parsed = parseExternalPrInput({ title: `${"제".repeat(199)}😀 부가 설명` });
	expect(parsed.ok).toBe(true);
	if (parsed.ok !== true) return;
	const title = parsed.value?.title ?? "";
	expect(title.length).toBe(199);
	expect(LONE.test(title)).toBe(false);
});

test("externalPr.title이 짧으면 그대로다", () => {
	const parsed = parseExternalPrInput({ title: "짧은 제목 😀" });
	expect(parsed.ok).toBe(true);
	if (parsed.ok !== true) return;
	expect(parsed.value?.title).toBe("짧은 제목 😀");
});

test("오너 무응답 추천안 컷은 이모지를 통째로 버린다(MAX_MILESTONE_CHARS 경계)", () => {
	const question = ownerQuestionOf(
		{ needsOwner: true, reversible: true, recommend: `${"가".repeat(299)}😀 나머지` },
		0,
	);
	expect(question).toBeDefined();
	expect(question?.recommend.length).toBe(299);
	expect(LONE.test(question?.recommend ?? "")).toBe(false);
});

test("QA 발견 컷은 이모지를 통째로 버린다(FINDING_CHARS 경계)", () => {
	const output = `앞줄\n${JSON.stringify({ verdict: "FAIL", findings: [`${"발".repeat(199)}😀 뒷부분`] })}`;
	const parsed = parseQaVerdict(output);
	expect("reason" in parsed).toBe(false);
	if ("reason" in parsed) return;
	expect(parsed.findings[0]?.length).toBe(199);
	expect(LONE.test(parsed.findings[0] ?? "")).toBe(false);
});

test("QA 발견이 짧으면 그대로다", () => {
	const parsed = parseQaVerdict(JSON.stringify({ verdict: "PASS", findings: ["테스트 통과 ✅"] }));
	expect("reason" in parsed).toBe(false);
	if ("reason" in parsed) return;
	expect(parsed.findings).toEqual(["테스트 통과 ✅"]);
});

/** Resolves once `dir/name` exists (watched, not polled). */
function fileAppears(dir: string, name: string): Promise<void> {
	const done = Promise.withResolvers<void>();
	const watcher = watch(dir, () => {
		if (existsSync(join(dir, name))) done.resolve();
	});
	if (existsSync(join(dir, name))) done.resolve();
	return done.promise.finally(() => watcher.close());
}

/** Whether `pid` is a live process (gone or a zombie waiting to be reaped = not alive). */
/**
 * Resolves once `pid` is gone. The runner returns when the leader is killed, right after it sent SIGKILL to the
 * whole tree; the kernel finishes killing each member on its own schedule, so a sleeper can still read as alive for
 * a moment. Polls on a short timer, not a setImmediate spin: a busy loop burns a core the parallel files next to
 * this one need. Fails at `ms`.
 */
async function goneWithin(pid: number, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (alive(pid)) {
		if (Date.now() > deadline) throw new Error(`process ${pid} still alive after ${ms} ms`);
		await Bun.sleep(5); // sleep-ok: /proc에서 사라지기까지의 찰나를 5ms씩만 기다리는 유한 폴
	}
}

/**
 * Best-effort cleanup kill. The sleeper can die between the alive check and the kill - the runner's own SIGKILL
 * reaches it on the kernel's schedule - and killing an already-gone pid throws ESRCH, failing the test in its
 * finally instead of its body. A dead sleeper is the cleanup's goal already met.
 */
function killIfAlive(pid: number): void {
	if (!alive(pid)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// died between the check and the kill: nothing left to clean up
	}
}

/**
 * A shell that leaves its group (`setsid`) and holds the run's stdout open, recording the sleeper's pid so the
 * test can tell whether the kill reached it. The old leader-only kill leaves this sleeper alive and the pipe
 * reads pending forever, so both tests below hang on the unfixed runner.
 */
const HOLD_STDOUT = "setsid sleep 30 & echo $! > pid.tmp && mv pid.tmp pid; wait";

/** The setsid sleeper's pid, once its pid file appears; throws when it never started or already died. */
async function sleeperPid(dir: string): Promise<number> {
	await within(fileAppears(dir, "pid"), 4_000, "the setsid sleeper pid file");
	const pidText = readFileSync(join(dir, "pid"), "utf8").trim();
	if (!/^\d+$/.test(pidText)) {
		throw new Error(`no setsid sleeper pid recorded before the kill (pid file holds ${JSON.stringify(pidText)})`);
	}
	const pid = Number(pidText);
	if (!alive(pid)) throw new Error(`setsid sleeper ${pid} was not alive before the kill`);
	return pid;
}

describe("runTreeProc", () => {
	test("abort kills the whole tree, bounds the reads, and reports cause aborted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-proc-runner-abort-"));
		let sleeper: number | undefined;
		try {
			const abort = new AbortController();
			const run = runTreeProc(["sh", "-c", HOLD_STDOUT], {
				cwd: dir,
				env: { PATH: "/usr/bin:/bin" },
				signal: abort.signal,
				timeoutMs: 60_000,
				program: "sh",
			});
			sleeper = await sleeperPid(dir);
			abort.abort();
			// The run settles once the 2 s stream-close grace cancels the readers the sleeper held open.
			const result = await within(run, 8_000, "the aborted run returning");
			expect(result.cause).toBe("aborted");
			await goneWithin(sleeper, 4_000);
		} finally {
			// A runner that ignored the signal leaves the sleep behind: clean it up so the failure is the only effect.
			if (sleeper !== undefined) killIfAlive(sleeper);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("timeout kills the whole tree and reports cause timed out after ...ms", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-proc-runner-timeout-"));
		let sleeper: number | undefined;
		try {
			const run = runTreeProc(["sh", "-c", HOLD_STDOUT], {
				cwd: dir,
				env: { PATH: "/usr/bin:/bin" },
				signal: new AbortController().signal,
				timeoutMs: 1_000,
				program: "sh",
			});
			sleeper = await sleeperPid(dir);
			const result = await within(run, 8_000, "the timed-out run returning");
			expect(result.cause).toBe("timed out after 1000ms");
			await goneWithin(sleeper, 4_000);
		} finally {
			if (sleeper !== undefined) killIfAlive(sleeper);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a normal run still returns its exit code and output", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-proc-runner-ok-"));
		try {
			const result = await within(
				runTreeProc(["sh", "-c", "echo out; echo err >&2"], {
					cwd: dir,
					env: { PATH: "/usr/bin:/bin" },
					signal: new AbortController().signal,
					timeoutMs: 60_000,
					program: "sh",
				}),
				4_000,
				"the normal run returning",
			);
			expect(result).toEqual({ code: 0, stdout: "out\n", stderr: "err\n" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("bunRunner", () => {
	/** `bun <script>` in `cwd` through the lane process runner, as the retired covered-file refresh ran it. */
	const bunRunner = (argv: string[], { cwd, signal }: { cwd: string; signal: AbortSignal }) =>
		runTreeProc([process.execPath, ...argv], {
			cwd,
			env: buildChildEnv({ LC_ALL: "C" }),
			signal,
			timeoutMs: 600_000,
			program: "bun",
		});
	test("abort kills the bun child and its setsid sleeper, and returns promptly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-bun-runner-abort-"));
		let sleeper: number | undefined;
		try {
			writeFileSync(
				join(dir, "sleeper.ts"),
				[
					`import { renameSync, writeFileSync } from "node:fs";`,
					`const child = Bun.spawn(["setsid", "sleep", "30"], { stdout: "inherit", stderr: "inherit" });`,
					// Rename, not a direct write: the watcher resolves on the file's creation, and a direct write
					// could still be empty when it is read.
					`writeFileSync("pid.tmp", String(child.pid));`,
					`renameSync("pid.tmp", "pid");`,
					`await Bun.sleep(30_000);`,
					"",
				].join("\n"),
			);
			const abort = new AbortController();
			const run = bunRunner(["sleeper.ts"], { cwd: dir, signal: abort.signal });
			sleeper = await sleeperPid(dir);
			abort.abort();
			// The run settles once the 2 s stream-close grace cancels the readers the sleeper held open.
			await within(run, 8_000, "the aborted bun run returning");
			await goneWithin(sleeper, 4_000);
		} finally {
			if (sleeper !== undefined) killIfAlive(sleeper);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("killIfAlive", () => {
	test("tolerates the sleeper dying between the alive check and the kill", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-kill-if-alive-"));
		const origKill = process.kill.bind(process);
		try {
			// The inner shell records its own pid and execs the sleep, so the pid file names the sleeper even
			// when setsid forks (it does when it is already a process group leader).
			const HOLD_PID = "setsid sh -c 'echo $$ > pid.tmp && mv pid.tmp pid; exec sleep 30'";
			Bun.spawn(["sh", "-c", HOLD_PID], { cwd: dir, env: { PATH: "/usr/bin:/bin" } });
			const pid = await sleeperPid(dir);
			// Force the lost race: when killIfAlive's process.kill runs, the sleeper is already gone. The setsid
			// sleeper is reaped by its own parent shell, so /proc clears without an event-loop turn.
			process.kill = ((target: number, signal?: string | number): boolean => {
				if (target === pid) {
					origKill(pid, "SIGKILL");
					const deadline = Date.now() + 4_000;
					const slot = new Int32Array(new SharedArrayBuffer(4));
					while (alive(pid)) {
						if (Date.now() > deadline) throw new Error(`forced-ordering sleeper ${pid} did not die`);
						Atomics.wait(slot, 0, 0, 5);
					}
				}
				return origKill(target, signal);
			}) as typeof process.kill;
			try {
				killIfAlive(pid);
			} finally {
				process.kill = origKill;
			}
		} finally {
			process.kill = origKill;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
