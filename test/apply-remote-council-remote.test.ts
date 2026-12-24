import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realProcessRunner } from "../src/dispatch/omp";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";

/**
 * The generated scripts run for real under bash in a temp HOME; systemd-run runs the runner in the foreground and omp
 * appends the instruction it got to `executed`. What is faked is only how the ssh call ends.
 */
const SYSTEMD_RUN = `#!/bin/sh
if [ -e "$FAKE/fail" ]; then echo "systemd-run: boom" >&2; exit 1; fi
if [ -e "$FAKE/no-run" ]; then exit 0; fi
while [ "$1" != "--" ]; do shift; done
shift
"$@"
exit 0
`;
const SYSTEMCTL = `#!/bin/sh
case "$*" in *is-active*) exit 1 ;; *show*) if [ -e "$FAKE/active" ]; then echo active; else echo inactive; fi ;; esac
exit 0
`;
const OMP = `#!/bin/sh
for last in "$@"; do :; done
printf '%s\\n' "$last" >> "$FAKE/executed"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'
`;

const lost = (stderr: string, stdout = ""): RunProcessResult => ({ code: 255, stdout, stderr, timedOut: false });
const DROPPED = lost("Connection to node3 closed by remote host.\n");
const TIMED_OUT: RunProcessResult = { code: null, stdout: "", stderr: "", timedOut: true };

let root: string;
let home: string;
let fake: string;
let hosts = 0;
let host: string;
/** How the next instruction-carrying ssh call ends: after running the script, or without running it. */
let next: { ran: boolean; end: RunProcessResult } | undefined;
let recorded: Array<{ kind: string; text: string }>;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-remote-unconfirmed-")));
	home = join(root, "u");
	fake = join(root, "fake");
	for (const dir of [home, fake, join(root, "bin")]) mkdirSync(dir);
	for (const [name, body] of Object.entries({ "systemd-run": SYSTEMD_RUN, systemctl: SYSTEMCTL, omp: OMP }))
		writeFileSync(join(root, "bin", name), body, { mode: 0o755 });
	// Health is cached per host name, and the unconfirmed names per ssh target: both are this test's own.
	hosts += 1;
	host = `node3-${hosts}`;
	next = undefined;
	recorded = [];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const run: ProcessRunner = async (cmd, opts) => {
	const script = (cmd.at(-1) ?? "").slice(1, -1).replaceAll("'\\''", "'");
	if (script.includes("PROFILE") && script.includes("--version"))
		return { code: 0, stdout: `OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${home}\nPROFILE skip\n`, timedOut: false };
	const end = opts.stdin === undefined ? undefined : next;
	if (end !== undefined) next = undefined;
	if (end?.ran === false) return end.end;
	const real = await realProcessRunner(["bash", "-c", script], {
		...opts,
		cwd: home,
		env: { HOME: home, FAKE: fake, TMPDIR: root, PATH: `${join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` },
	});
	return end === undefined ? real : { ...end.end, stdout: end.end.stdout };
};

function send(task?: string, runner = run): Promise<string> {
	const built = buildDispatchTool({
		originKey: "o",
		ompExecutable: "/bin/omp",
		homeDir: join(root, "bot"),
		workspaceDir: join(root, "bot", "workspace"),
		dispatchHosts: () => ({ [host]: { ssh: `${host}.example` } }),
		run: runner,
		recordPrompt: ({ kind, text }) => recorded.push({ kind, text }),
		log: { info() {}, warn() {} },
	});
	const args = { host, name: "w1", ...(task === undefined ? {} : { task }) };
	return built.execute(args, { signal: new AbortController().signal });
}

const executed = (): string[] => {
	try {
		return readFileSync(join(fake, "executed"), "utf8").trimEnd().split("\n");
	} catch {
		return [];
	}
};

describe("a remote start whose ssh call was lost", () => {
	test.each<[string, RunProcessResult]>([
		["the connection dropped", DROPPED],
		["ssh said nothing", lost("")],
		["the call timed out", TIMED_OUT],
	])(
		"after the worker started (%s): said to be unconfirmed, a resend is held until it is looked at",
		async (_n, end) => {
			next = { ran: true, end };
			const first = await send("one");
			expect(first).not.toContain("시작 실패");
			expect(first).toContain("확인하지 못했습니다");
			expect(first).toContain(`jabbu_dispatch {host:"${host}", name:"w1"}`);
			expect(recorded).toEqual([{ kind: "start", text: "one" }]);
			// Sent again without looking: nothing reaches the host, so nothing runs beside the first instruction.
			expect(await send("two")).toContain("보내지 않았습니다");
			expect(await send("two")).toContain("보내지 않았습니다");
			expect(executed()).toEqual(["one"]);
			expect(recorded).toHaveLength(1);
			// Looked at: it did run, and the next instruction is a follow-up the caller chose to send.
			const looked = await send();
			expect(looked).toContain("그쪽에 닿았고 실행이 끝났습니다");
			expect(looked).toContain("done");
			expect(await send()).not.toContain("그쪽에 닿았고");
			expect(await send("two")).toContain("후속 지시");
			expect(executed()).toEqual(["one", "two"]);
		},
	);

	test("before anything ran there: also unconfirmed, and after a look the resend starts it once", async () => {
		next = { ran: false, end: DROPPED };
		expect(await send("one")).toContain("확인하지 못했습니다");
		expect(executed()).toEqual([]);
		expect(await send("one")).toContain("보내지 않았습니다");
		expect(await send()).toContain("그런 worker가 없습니다");
		expect(await send("one")).toContain("시작했습니다");
		expect(executed()).toEqual(["one"]);
	});

	test("a look that fails itself keeps the name held", async () => {
		next = { ran: true, end: DROPPED };
		await send("one");
		const offline: ProcessRunner = async () => lost("ssh: connect to host node3 port 22: Connection refused\n");
		expect(await send(undefined, offline)).toContain("읽기 실패");
		expect(await send("two")).toContain("보내지 않았습니다");
		expect(executed()).toEqual(["one"]);
	});
});

describe("the look says what became of the lost instruction, not only the last output", () => {
	test("started, no output yet: running", async () => {
		writeFileSync(join(fake, "no-run"), "");
		next = { ran: true, end: TIMED_OUT };
		await send("one");
		writeFileSync(join(fake, "active"), "");
		const looked = await send();
		expect(looked).toContain("그쪽에 닿았고 실행 중입니다");
		expect(looked).toContain("다시 보내지 마세요");
	});

	test("queued but nothing runs it: waiting, with the count", async () => {
		writeFileSync(join(fake, "no-run"), "");
		next = { ran: true, end: TIMED_OUT };
		await send("one");
		expect(await send()).toContain("대기 중입니다(대기 지시 1개)");
	});

	test("a follow-up that ran and one that never arrived are told apart", async () => {
		await send("one");
		next = { ran: true, end: DROPPED };
		await send("two");
		expect(await send()).toContain("그쪽에 닿았고 실행이 끝났습니다");
		next = { ran: false, end: DROPPED };
		await send("three");
		expect(await send()).toContain("그쪽에 닿지 않았습니다");
		expect(await send("three")).toContain("후속 지시");
		expect(executed()).toEqual(["one", "two", "three"]);
	});

	test("the output cannot be read: the state is still told and the name is free again", async () => {
		await send("one");
		next = { ran: true, end: DROPPED };
		await send("two");
		rmSync(join(home, ".jabbu-workers", "w1", "last-answer.txt"));
		writeFileSync(join(home, ".jabbu-workers", "w1", "session", "a.jsonl"), "{}\n");
		const noPython: ProcessRunner = async (cmd, opts) =>
			(cmd.at(-1) ?? "").includes("SESS-PATH")
				? run(cmd, opts)
				: { code: 127, stdout: "", stderr: "no python3", timedOut: false };
		const looked = await send(undefined, noPython);
		expect(looked).toContain("그쪽에 닿았고 실행이 끝났습니다");
		expect(looked).toContain("최근 출력을 읽지 못함");
		expect(await send("three")).toContain("후속 지시");
	});
});

describe("a remote start that certainly did not happen", () => {
	test("the remote script failed: a plain failure, nothing left, the retry runs once", async () => {
		writeFileSync(join(fake, "fail"), "");
		const failed = await send("one");
		expect(failed).toContain("시작 실패");
		expect(failed).toContain("systemd-run: boom");
		expect(recorded).toEqual([]);
		expect(readdirSync(join(home, ".jabbu-workers"))).toEqual([]);
		rmSync(join(fake, "fail"));
		expect(await send("two")).toContain("시작했습니다");
		expect(executed()).toEqual(["two"]);
	});

	test.each([
		"ssh: connect to host node3 port 22: Connection refused\n",
		"ssh: Could not resolve hostname node3: Name or service not known\n",
		"u@node3: Permission denied (publickey).\n",
		"kex_exchange_identification: Connection closed by remote host\nConnection closed by 192.0.2.1 port 22\n",
	])("ssh failed before the remote shell (%j): a plain failure, the retry is not held", async (stderr) => {
		next = { ran: false, end: lost(stderr) };
		expect(await send("one")).toContain("시작 실패");
		expect(await send("two")).toContain("시작했습니다");
		expect(executed()).toEqual(["two"]);
	});

	test("ssh itself could not be started: a plain failure", async () => {
		next = { ran: false, end: { code: null, stdout: "spawn failed: ENOENT", timedOut: false } };
		expect(await send("one")).toContain("시작 실패");
	});
});

describe("a follow-up whose ssh call was lost", () => {
	test("is unconfirmed too, and not sent twice", async () => {
		await send("one");
		next = { ran: true, end: DROPPED };
		expect(await send("two")).toContain("확인하지 못했습니다");
		expect(await send("two")).toContain("보내지 않았습니다");
		expect(executed()).toEqual(["one", "two"]);
		expect(recorded.map((r) => r.kind)).toEqual(["start", "followup"]);
	});

	test("ssh failed before the remote shell: a plain failure", async () => {
		await send("one");
		next = { ran: false, end: lost("ssh: connect to host node3 port 22: Connection refused\n") };
		expect(await send("two")).toContain("전달 실패");
		expect(await send("two")).toContain("후속 지시");
		expect(executed()).toEqual(["one", "two"]);
	});
});
