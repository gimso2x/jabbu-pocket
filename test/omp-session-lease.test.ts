import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { presetCursorKey } from "../src/core/presets";
import { createLogger, type Logger } from "../src/log";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import {
	checkOmpSessionLease,
	createDaemonSessionLeaseChecker,
	readSessionIdFromFile,
	SESSION_LEASE_TIMEOUT_MS,
	type SessionLeaseCheck,
} from "../src/omp/session-lease";
import { redact } from "../src/redact";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const FREE_JSON = JSON.stringify({ held: [], unknown: [] });
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSession(name = "s.jsonl"): string {
	const file = join(trackedTempDir(dirs, "omp-lease-"), name);
	writeFileSync(
		file,
		`${JSON.stringify({ type: "title", title: "t" })}\n${JSON.stringify({ type: "session", id: SESSION_ID })}\n`,
	);
	return file;
}

function ok(stdout: string): RunProcessResult {
	return { code: 0, stdout, timedOut: false };
}

function fakeRunner(results: RunProcessResult[]): {
	run: ProcessRunner;
	calls: { argv: string[]; opts: RunProcessOptions }[];
} {
	const calls: { argv: string[]; opts: RunProcessOptions }[] = [];
	const queue = [...results];
	const run: ProcessRunner = async (argv, opts) => {
		calls.push({ argv, opts });
		const next = queue.shift();
		if (next === undefined) throw new Error("runner queue empty");
		return next;
	};
	return { run, calls };
}

function makeLog(): { log: Logger; lines: string[] } {
	const lines: string[] = [];
	return { log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => 0 }, redact }), lines };
}

describe("readSessionIdFromFile", () => {
	test("reads the session id from the second line", () => {
		expect(readSessionIdFromFile(writeSession())).toEqual({ kind: "ok", sessionId: SESSION_ID });
	});

	test("missing path", () => {
		const dir = trackedTempDir(dirs, "omp-lease-");
		expect(readSessionIdFromFile(join(dir, "nope.jsonl"))).toEqual({ kind: "missing" });
	});

	test("corrupt json only", () => {
		const file = join(trackedTempDir(dirs, "omp-lease-"), "c.jsonl");
		writeFileSync(file, "{not json\n");
		expect(readSessionIdFromFile(file)).toEqual({ kind: "invalid", reason: "corrupt_json" });
	});

	test("valid json without a session record", () => {
		const file = join(trackedTempDir(dirs, "omp-lease-"), "h.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "title", title: "t" })}\n`);
		expect(readSessionIdFromFile(file)).toEqual({ kind: "invalid", reason: "session_header_missing" });
	});

	test("directory is not a regular file", () => {
		const dir = trackedTempDir(dirs, "omp-lease-");
		expect(readSessionIdFromFile(dir)).toEqual({ kind: "invalid", reason: "not_regular_file" });
	});

	const mkfifo = Bun.which("mkfifo");
	test.skipIf(mkfifo === null)("FIFO is not a regular file (never opened)", () => {
		if (mkfifo === null) return;
		const dir = trackedTempDir(dirs, "omp-lease-fifo-");
		const fifo = join(dir, "p.jsonl");
		expect(Bun.spawnSync([mkfifo, fifo]).exitCode).toBe(0);
		expect(readSessionIdFromFile(fifo)).toEqual({ kind: "invalid", reason: "not_regular_file" });
	});
});

describe("checkOmpSessionLease", () => {
	test("free: exact argv, profile, default timeout, env passthrough", async () => {
		const file = writeSession();
		const { run, calls } = fakeRunner([ok(FREE_JSON)]);
		const env = { FOO: "bar" };
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: file,
			profile: "p",
			env,
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("free");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.argv).toEqual(["omp-bin", "--profile=p", "session", "lease", "--json", "--", SESSION_ID]);
		expect(calls[0]?.opts.timeoutMs).toBe(SESSION_LEASE_TIMEOUT_MS);
		expect(calls[0]?.opts.env).toEqual(env);
	});

	test("free without profile has no profile flag", async () => {
		const { run, calls } = fakeRunner([ok(FREE_JSON)]);
		await checkOmpSessionLease({ executable: "omp-bin", sessionFile: writeSession(), run, log: makeLog().log });
		expect(calls[0]?.argv).toEqual(["omp-bin", "session", "lease", "--json", "--", SESSION_ID]);
	});

	test("held is authoritative: one call", async () => {
		const { run, calls } = fakeRunner([ok(JSON.stringify({ held: [SESSION_ID], unknown: [] }))]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("held");
		expect(calls).toHaveLength(1);
	});

	test("unknown is authoritative: one call", async () => {
		const { run, calls } = fakeRunner([ok(JSON.stringify({ held: [], unknown: [SESSION_ID] }))]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("unknown");
		expect(calls).toHaveLength(1);
	});

	test("timeout then success retries once", async () => {
		const { run, calls } = fakeRunner([{ code: null, stdout: "", timedOut: true }, ok(FREE_JSON)]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("free");
		expect(calls).toHaveLength(2);
	});

	test("two timeouts give timed_out", async () => {
		const timedOut = { code: null, stdout: "", timedOut: true };
		const { run, calls } = fakeRunner([timedOut, timedOut]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("timed_out");
		expect(calls).toHaveLength(2);
	});

	test("no retry while stopping", async () => {
		const { run, calls } = fakeRunner([{ code: null, stdout: "", timedOut: true }]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
			isStopping: () => true,
		});
		expect(result.status).toBe("timed_out");
		expect(calls).toHaveLength(1);
	});

	test("no retry with an aborted signal", async () => {
		const { run, calls } = fakeRunner([{ code: null, stdout: "", timedOut: true }]);
		const controller = new AbortController();
		controller.abort();
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
			signal: controller.signal,
		});
		expect(result.status).toBe("timed_out");
		expect(calls).toHaveLength(1);
	});

	test("old omp without the subcommand is free and warns once", async () => {
		const file = writeSession();
		const old = { code: 1, stdout: "", stderr: "unknown command: session", timedOut: false };
		const { run, calls } = fakeRunner([old, old]);
		const { log, lines } = makeLog();
		const warnedUnsupported = { done: false };
		const first = await checkOmpSessionLease({ executable: "omp-bin", sessionFile: file, run, log, warnedUnsupported });
		const second = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: file,
			run,
			log,
			warnedUnsupported,
		});
		expect(first.status).toBe("free");
		expect(second.status).toBe("free");
		expect(calls).toHaveLength(2);
		expect(lines.filter((line) => line.includes("omp_session_lease_unsupported"))).toHaveLength(1);
	});

	test.skipIf(!existsSync("/proc/self/fd"))(
		"omp says free but a process holds the file open for writing: held (a fresh omp daemon forgets live sessions)",
		async () => {
			const file = writeSession();
			const link = `${file}.link.jsonl`;
			symlinkSync(file, link);
			const old = { code: 1, stdout: "", stderr: "unknown command: session", timedOut: false };
			const status = async (sessionFile: string, answer = ok(FREE_JSON)) => {
				const { run } = fakeRunner([answer]);
				return checkOmpSessionLease({ executable: "omp-bin", sessionFile, run, log: makeLog().log });
			};
			const held: SessionLeaseCheck = { status: "held", detail: `open_for_write_by_pid_${process.pid}` };
			const writer = openSync(file, "a");
			try {
				expect(await status(file)).toEqual(held);
				expect(await status(link)).toEqual(held);
				expect(await status(file, old)).toEqual(held);
			} finally {
				closeSync(writer);
			}
			const reader = openSync(file, "r");
			try {
				expect((await status(file)).status).toBe("free");
			} finally {
				closeSync(reader);
			}
		},
	);

	test("generic non-zero exit is unknown", async () => {
		const { run } = fakeRunner([{ code: 2, stdout: "", stderr: "boom", timedOut: false }]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("unknown");
	});

	test("exit 0 with invalid json is unknown", async () => {
		const { run } = fakeRunner([ok("not json")]);
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: writeSession(),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("unknown");
	});

	test("missing session file is free without running", async () => {
		const { run, calls } = fakeRunner([]);
		const dir = trackedTempDir(dirs, "omp-lease-");
		const result = await checkOmpSessionLease({
			executable: "omp-bin",
			sessionFile: join(dir, "nope.jsonl"),
			run,
			log: makeLog().log,
		});
		expect(result.status).toBe("free");
		expect(calls).toHaveLength(0);
	});

	test("corrupt header is unknown without running", async () => {
		const { run, calls } = fakeRunner([]);
		const file = join(trackedTempDir(dirs, "omp-lease-"), "c.jsonl");
		writeFileSync(file, "{broken\n");
		const result = await checkOmpSessionLease({ executable: "omp-bin", sessionFile: file, run, log: makeLog().log });
		expect(result.status).toBe("unknown");
		expect(calls).toHaveLength(0);
	});
});

describe("createDaemonSessionLeaseChecker", () => {
	const noStore = { getCursor: () => undefined };

	test("agy agent is free without running", async () => {
		const { run, calls } = fakeRunner([]);
		const check = createDaemonSessionLeaseChecker({
			config: () => ({ agent: "agy", ompExecutable: "omp-bin" }),
			store: noStore,
			log: makeLog().log,
			run,
		});
		expect((await check("origin-a", writeSession())).status).toBe("free");
		expect(calls).toHaveLength(0);
	});

	test("non-jsonl path is free without running", async () => {
		const { run, calls } = fakeRunner([]);
		const check = createDaemonSessionLeaseChecker({
			config: () => ({ agent: "omp", ompExecutable: "omp-bin" }),
			store: noStore,
			log: makeLog().log,
			run,
		});
		expect((await check("origin-a", "/tmp/session.txt")).status).toBe("free");
		expect(calls).toHaveLength(0);
	});

	test("reads the live config: profile argv and env follow reloads", async () => {
		const file = writeSession();
		const { run, calls } = fakeRunner([ok(FREE_JSON), ok(FREE_JSON)]);
		let config: { agent: string; ompExecutable: string; ompProfile?: string } = {
			agent: "omp",
			ompExecutable: "omp-bin",
			ompProfile: "alpha",
		};
		const check = createDaemonSessionLeaseChecker({
			config: () => config,
			store: noStore,
			log: makeLog().log,
			run,
			env: () => ({ ...process.env, PI_CODING_AGENT_DIR: "/tmp/x" }),
		});
		expect((await check("origin-a", file)).status).toBe("free");
		expect(calls[0]?.argv).toEqual(["omp-bin", "--profile=alpha", "session", "lease", "--json", "--", SESSION_ID]);
		expect(calls[0]?.opts.env?.OMP_PROFILE).toBe("alpha");
		expect(calls[0]?.opts.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
		config = { ...config, ompProfile: "beta" };
		expect((await check("origin-a", file)).status).toBe("free");
		expect(calls[1]?.argv).toEqual(["omp-bin", "--profile=beta", "session", "lease", "--json", "--", SESSION_ID]);
		expect(calls[1]?.opts.env?.OMP_PROFILE).toBe("beta");
	});

	test("origin preset profile overrides the config profile", async () => {
		const file = writeSession();
		const { run, calls } = fakeRunner([ok(FREE_JSON)]);
		const check = createDaemonSessionLeaseChecker({
			config: () => ({
				agent: "omp",
				ompExecutable: "omp-bin",
				presets: { claude: { ompProfile: "gamma" } },
			}),
			store: { getCursor: (key) => (key === presetCursorKey("origin-a") ? "claude" : undefined) },
			log: makeLog().log,
			run,
		});
		await check("origin-a", file);
		expect(calls[0]?.argv).toEqual(["omp-bin", "--profile=gamma", "session", "lease", "--json", "--", SESSION_ID]);
		expect(calls[0]?.opts.env?.OMP_PROFILE).toBe("gamma");
	});

	test("isStopping is forwarded", async () => {
		const { run, calls } = fakeRunner([{ code: null, stdout: "", timedOut: true }]);
		const check = createDaemonSessionLeaseChecker({
			config: () => ({ agent: "omp", ompExecutable: "omp-bin" }),
			store: noStore,
			log: makeLog().log,
			run,
			isStopping: () => true,
		});
		expect((await check("origin-a", writeSession())).status).toBe("timed_out");
		expect(calls).toHaveLength(1);
	});
});
