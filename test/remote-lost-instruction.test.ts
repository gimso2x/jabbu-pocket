import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realProcessRunner } from "../src/dispatch/omp";
import { sshOmpRuntime } from "../src/dispatch/ssh-omp-runtime";
import { buildDispatchTool } from "../src/dispatch/tool";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";

/**
 * What a look says about a lost instruction, and how often that instruction then runs when the caller does what the
 * look says. The generated scripts run for real under bash in a temp HOME. The remote shell is stopped at an exact
 * step by the `mkdir` and `mv` the script itself calls: `kill` is a shell that died there, `pause` one that is still
 * running after the caller gave up on it.
 */
const SYSTEMD_RUN = `#!/bin/sh
if [ -e "$FAKE/fail" ]; then echo "systemd-run: boom" >&2; exit 1; fi
while [ "$1" != "--" ]; do shift; done
shift
"$@"
exit 0
`;
const SYSTEMCTL = `#!/bin/sh
case "$*" in *is-active*) exit 1 ;; *show*) echo inactive ;; esac
exit 0
`;
const OMP = `#!/bin/sh
for last in "$@"; do :; done
printf '%s\\n' "$last" >> "$FAKE/executed"
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'
`;
const STOP = `stop() {
	[ -e "$FAKE/at-$1" ] || return 0
	how=$(cat "$FAKE/at-$1")
	rm -f "$FAKE/at-$1"
	if [ "$how" = kill ]; then kill -9 "$PPID"; exit 1; fi
	echo paused > "$FAKE/paused"
	read -r _ < "$FAKE/gate"
}
for last in "$@"; do :; done
`;
const MKDIR = `#!/bin/sh
${STOP}
/bin/mkdir "$@" || exit 1
case "$*" in */session*) stop unsaved ;; esac
if [ -e "$FAKE/undone" ]; then rm -f "$FAKE/undone"; rmdir "$last"; fi
`;
const MV = `#!/bin/sh
${STOP}
case "$last" in */pending/*.txt) put=1 ;; *) put= ;; esac
[ -z "$put" ] || stop saved
/bin/mv "$@" || exit 1
[ -z "$put" ] || stop queued
`;

/** Where the remote shell stops: nothing saved, saved but not queued, queued, or (`ran`) not before its end. */
type Step = "unsaved" | "saved" | "queued" | "ran";
const DROPPED: RunProcessResult = {
	code: 255,
	stdout: "",
	stderr: "Connection to node3 closed by remote host.\n",
	timedOut: false,
};
const TIMED_OUT: RunProcessResult = { code: null, stdout: "", stderr: "", timedOut: true };

let root: string;
let home: string;
let fake: string;
let hosts = 0;
let host: string;
/** How the next instruction-carrying ssh call is lost. `cut`: the remote shell gets only that many bytes of it, then goes on. */
let lose: { at: Step; how: "kill" | "pause" } | { cut: number } | undefined;
/** The remote shell of a paused or cut call. */
let late: Promise<RunProcessResult> | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-lost-instruction-")));
	home = join(root, "u");
	fake = join(root, "fake");
	for (const dir of [home, fake, join(root, "bin")]) mkdirSync(dir);
	const bin = { "systemd-run": SYSTEMD_RUN, systemctl: SYSTEMCTL, omp: OMP, mkdir: MKDIR, mv: MV };
	for (const [name, body] of Object.entries(bin)) writeFileSync(join(root, "bin", name), body, { mode: 0o755 });
	for (const name of ["paused", "gate"]) expect(Bun.spawnSync(["mkfifo", join(fake, name)]).exitCode).toBe(0);
	// Health is cached per host name, and the unconfirmed names per ssh target: both are this test's own.
	hosts += 1;
	host = `node5-${hosts}`;
	lose = undefined;
	late = undefined;
});

afterEach(() => {
	if (existsSync(workerDir())) chmodSync(workerDir(), 0o700);
	rmSync(root, { recursive: true, force: true });
});

const workerDir = (): string => join(home, ".jabbu-workers", "w1");
const env = () => ({
	HOME: home,
	FAKE: fake,
	TMPDIR: root,
	PATH: `${join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
});

const run: ProcessRunner = async (cmd, opts) => {
	const script = (cmd.at(-1) ?? "").slice(1, -1).replaceAll("'\\''", "'");
	if (script.includes("PROFILE") && script.includes("--version"))
		return { code: 0, stdout: `OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${home}\nPROFILE skip\n`, timedOut: false };
	const real = () => realProcessRunner(["bash", "-c", script], { ...opts, cwd: home, env: env() });
	if (opts.stdin === undefined || lose === undefined) return real();
	const lost = lose;
	lose = undefined;
	if ("cut" in lost) {
		// By `head`, in bytes: a cut may fall inside a letter.
		const cmd = ["bash", "-c", 'head -c "$1" | bash -c "$2"', "bash", String(lost.cut), script];
		late = realProcessRunner(cmd, { ...opts, cwd: home, env: env() });
		await late;
		return DROPPED;
	}
	const { at, how } = lost;
	if (at !== "ran") writeFileSync(join(fake, `at-${at}`), how);
	if (how === "kill") {
		await real();
		return DROPPED;
	}
	late = real();
	const stopped = await realProcessRunner(["sh", "-c", 'read -r _ < "$FAKE/paused"'], {
		env: env(),
		timeoutMs: 20_000,
	});
	expect(stopped).toMatchObject({ code: 0, timedOut: false });
	return TIMED_OUT;
};

/** Lets the paused remote shell go on, and waits for its end. */
async function resume(): Promise<RunProcessResult> {
	await realProcessRunner(["sh", "-c", 'echo go > "$FAKE/gate"'], { env: env(), timeoutMs: 20_000 });
	if (late === undefined) throw new Error("no paused call");
	return late;
}

function send(task?: string, runner = run): Promise<string> {
	const built = buildDispatchTool({
		originKey: "o",
		ompExecutable: "/bin/omp",
		homeDir: join(root, "bot"),
		workspaceDir: join(root, "bot", "workspace"),
		dispatchHosts: () => ({ [host]: { ssh: `${host}.example` } }),
		run: runner,
		recordPrompt() {},
		log: { info() {}, warn() {} },
	});
	const args = { host, name: "w1", ...(task === undefined ? {} : { task }) };
	return built.execute(args, { signal: new AbortController().signal });
}

/** Another daemon's runtime over the same worker directory: it shares nothing with `send` but the host. */
const other = () => sshOmpRuntime(() => ({ sshTarget: `other-${host}`, run }));
const row = { agent: "w1", worktree: "~", workerModel: null };

const executed = (): string[] =>
	existsSync(join(fake, "executed")) ? readFileSync(join(fake, "executed"), "utf8").trimEnd().split("\n") : [];

const ARRIVED = "그쪽에 닿았고";
const NOT_ARRIVED = /그쪽에 닿지 않았습니다|그런 worker가 없습니다/;
const UNSURE = "이번에도 확인하지 못했습니다";

/** What a caller does with the answer: send the same instruction again only when told it did not arrive. */
async function obey(looked: string, task: string): Promise<void> {
	if (NOT_ARRIVED.test(looked)) expect(await send(task)).toMatch(/시작했습니다|후속 지시를/);
}

function snapshot(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(workerDir(), { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		out[path.slice(workerDir().length + 1)] = entry.isFile() ? readFileSync(path, "utf8") : "<other>";
	}
	return out;
}

/** An instruction that was lost: the worker's first, or one after `zero` ran. */
const KINDS = ["start", "followup"] as const;
async function loseOne(kind: (typeof KINDS)[number], at: Step, how: "kill" | "pause"): Promise<void> {
	if (kind === "followup") expect(await send("zero")).toContain("시작했습니다");
	lose = { at, how };
	expect(await send("one")).toContain("닿았는지 확인하지 못했습니다");
	expect(await send("one")).toContain("보내지 않았습니다");
}

describe.each(KINDS)("a lost %s whose remote shell died", (kind) => {
	test.each<[Step, string, RegExp, number]>([
		["unsaved", "did not arrive", NOT_ARRIVED, 0],
		["saved", "did not arrive", NOT_ARRIVED, 0],
		["queued", "is waiting", /그쪽에 닿았고 .*대기 중입니다\(대기 지시 1개\)/, 0],
		["ran", "ran", /그쪽에 닿았고 실행이 끝났습니다/, 1],
	])("%s: the look says it %s, and the instruction runs once", async (at, _says, says, ranBefore) => {
		await loseOne(kind, at, "kill");
		expect(executed().filter((task) => task === "one")).toHaveLength(ranBefore);
		const looked = await send();
		expect(looked).toMatch(says);
		if (says === NOT_ARRIVED) expect(looked).not.toContain(ARRIVED);
		await obey(looked, "one");
		// The name is free either way, and whatever still waited runs with the next instruction.
		await send("next");
		expect(executed()).toEqual([...(kind === "followup" ? ["zero"] : []), "one", "next"]);
		expect(readdirSync(join(workerDir(), "pending"))).toEqual([]);
	});
});

describe.each(KINDS)("a %s that timed out while its remote shell is still running", (kind) => {
	const before = kind === "followup" ? ["zero"] : [];

	test.each<[Step]>([["unsaved"], ["saved"]])(
		"%s: once the look says it did not arrive, that shell cannot queue it any more",
		async (at) => {
			await loseOne(kind, at, "pause");
			const looked = await send();
			expect(looked).toMatch(NOT_ARRIVED);
			expect((await resume()).code).not.toBe(0);
			expect(executed()).toEqual(before);
			await obey(looked, "one");
			expect(executed()).toEqual([...before, "one"]);
		},
	);

	test("queued: the look says it arrived, and that shell still starts it", async () => {
		await loseOne(kind, "queued", "pause");
		expect(await send()).toContain("대기 중입니다(대기 지시 1개)");
		expect((await resume()).code).toBe(0);
		expect(executed()).toEqual([...before, "one"]);
	});

	test("resent before that shell goes on: still once", async () => {
		await loseOne(kind, "unsaved", "pause");
		await obey(await send(), "one");
		await resume();
		expect(executed()).toEqual([...before, "one"]);
	});
});

/** A client killed while it sends: the remote shell lives on, reads the end of its input early and carries on. */
describe.each(KINDS)("a %s cut short on its way", (kind) => {
	const before = kind === "followup" ? ["zero"] : [];
	const task = "delete A. but never 나";

	test.each<[string, number]>([
		["before its first byte", 0],
		["half way", "delete A.".length],
		["inside a Korean letter", Buffer.byteLength(task) - 1],
	])("%s: never run, said not to have arrived, and the resend runs whole and once", async (_where, cut) => {
		if (kind === "followup") expect(await send("zero")).toContain("시작했습니다");
		lose = { cut };
		expect(await send(task)).toContain("닿았는지 확인하지 못했습니다");
		expect(executed()).toEqual(before);
		const remote = await late;
		expect(remote?.code).not.toBe(0);
		expect(remote?.stderr).toContain(`${Buffer.byteLength(task)}바이트 중 ${cut}바이트만`);
		// Nothing of it is left behind: a start leaves no worker, a follow-up nothing queued.
		if (kind === "start") expect(existsSync(workerDir())).toBe(false);
		else expect(readdirSync(join(workerDir(), "pending"))).toEqual([]);
		const looked = await send();
		expect(looked).toMatch(NOT_ARRIVED);
		await obey(looked, task);
		expect(executed()).toEqual([...before, task]);
	});

	test.each<[string, string]>([
		["Korean and an emoji", "한글 지시 😀"],
		["several lines", "첫 줄\n\n  둘째 줄"],
		["newlines at the end", "끝 줄바꿈\n\n"],
		["a long line", "가".repeat(5_000)],
	])("whole, with %s: accepted and run", async (_what, whole) => {
		if (kind === "followup") await send("zero");
		expect(await send(whole)).toMatch(/시작했습니다|후속 지시를/);
		// The runner has always dropped the newlines at the end.
		expect(executed()).toEqual([...before, ...whole.trimEnd().split("\n")]);
	});
});

test("a start the look called queued is not taken back when its launch then fails", async () => {
	await loseOne("start", "queued", "pause");
	expect(await send()).toContain("대기 중입니다(대기 지시 1개)");
	writeFileSync(join(fake, "fail"), "");
	expect((await resume()).code).not.toBe(0);
	rmSync(join(fake, "fail"));
	await send("next");
	expect(executed()).toEqual(["one", "next"]);
});

test("a start whose launch failed after the connection was lost did not arrive", async () => {
	writeFileSync(join(fake, "fail"), "");
	await loseOne("start", "ran", "kill");
	rmSync(join(fake, "fail"));
	const looked = await send();
	expect(looked).toMatch(NOT_ARRIVED);
	await obey(looked, "one");
	expect(executed()).toEqual(["one"]);
});

test("a failed start that removes its directory during the look did not arrive", async () => {
	writeFileSync(join(fake, "fail"), "");
	await loseOne("start", "ran", "kill");
	writeFileSync(join(fake, "undone"), "");
	expect(await send()).toMatch(NOT_ARRIVED);
	expect(existsSync(join(fake, "undone"))).toBe(false);
});

describe("a look whose own answer was lost", () => {
	const lostLook: ProcessRunner = async (cmd, opts) => {
		await run(cmd, opts);
		return DROPPED;
	};

	test.each<[Step, RegExp]>([
		["unsaved", NOT_ARRIVED],
		["saved", NOT_ARRIVED],
		["queued", /대기 중입니다/],
		["ran", /실행이 끝났습니다/],
	])("%s: the next look says the same", async (at, says) => {
		for (const kind of KINDS) {
			await loseOne(kind, at, "kill");
			expect(await send(undefined, lostLook)).toContain("읽기 실패");
			expect(await send("one")).toContain("보내지 않았습니다");
			expect(await send()).toMatch(says);
			rmSync(workerDir(), { recursive: true });
		}
	});
});

describe("the record of a follow-up cannot be written", () => {
	beforeEach(async () => {
		expect(await send("zero")).toContain("시작했습니다");
		// Files already there and the queue itself stay writable, as on a full or read-only worker directory.
		chmodSync(workerDir(), 0o500);
	});

	test("lost, and writable again by the look: it did not arrive, the resend runs once", async () => {
		lose = { at: "ran", how: "kill" };
		expect(await send("one")).toContain("닿았는지 확인하지 못했습니다");
		chmodSync(workerDir(), 0o700);
		await obey(await send(), "one");
		await send("next");
		expect(executed()).toEqual(["zero", "one", "next"]);
	});

	test("still not writable at the look: said to be unknown, the name is free, and nothing runs twice", async () => {
		lose = { at: "ran", how: "kill" };
		await send("one");
		const looked = await send();
		expect(looked).toContain(UNSURE);
		expect(looked).toContain("두 번 실행될 수 있으니");
		expect(looked).not.toMatch(NOT_ARRIVED);
		expect(await send("one")).toContain("전달 실패");
		chmodSync(workerDir(), 0o700);
		expect(await send("one")).toContain("후속 지시를");
		expect(executed()).toEqual(["zero", "one"]);
	});

	test("not lost: a plain failure that says why and leaves nothing queued", async () => {
		const failed = await send("one");
		expect(failed).toContain("전달 실패");
		expect(failed).toContain("기록을 남기지 못해");
		expect(readdirSync(join(workerDir(), "pending"))).toEqual([]);
		expect(executed()).toEqual(["zero"]);
	});
});

test("two starts at once: the one whose instruction may have been replaced is not said to have arrived", async () => {
	await loseOne("start", "queued", "kill");
	expect((await other().start(row, "other")).ok).toBe(true);
	expect(executed()).toEqual(["other"]);
	const looked = await send();
	expect(looked).toContain(UNSURE);
	expect(looked).not.toContain(ARRIVED);
});

test("a failed start removes its own record and leaves another instruction's", async () => {
	expect((await other().start(row, "zero")).ok).toBe(true);
	const before = snapshot();
	expect(Object.keys(before).filter((name) => name.endsWith(".sent"))).toHaveLength(1);
	writeFileSync(join(fake, "fail"), "");
	expect((await other().start(row, "one")).ok).toBe(false);
	expect(snapshot()).toEqual(before);
});

describe("a worker directory from before these records", () => {
	beforeEach(() => {
		for (const sub of ["session", "pending"]) mkdirSync(join(workerDir(), sub), { recursive: true });
		const files = {
			"workdir.txt": home,
			"runner.sh": "#!/usr/bin/env bash\nexit 0\n",
			"queued.txt": "1700000000000-abcd.txt\n",
			"last-answer.txt": "earlier answer",
			"pending/1700000000000-abcd.txt": "waiting",
		};
		for (const [name, body] of Object.entries(files)) writeFileSync(join(workerDir(), name), body);
	});

	test("a look shows the last answer and changes nothing", async () => {
		const before = snapshot();
		expect(await send()).toBe(`▸ ${host}/w1 최근 출력:\nearlier answer`);
		expect(snapshot()).toEqual(before);
	});

	test("a follow-up is delivered after what already waited", async () => {
		expect(await send("one")).toContain("후속 지시를");
		expect(executed()).toEqual(["waiting", "one"]);
	});

	test("a lost follow-up is told apart there too", async () => {
		lose = { at: "unsaved", how: "kill" };
		await send("one");
		expect(await send()).toContain("그쪽에 닿지 않았습니다");
		lose = { at: "ran", how: "kill" };
		await send("one");
		expect(await send()).toContain("그쪽에 닿았고 실행이 끝났습니다");
		expect(executed()).toEqual(["waiting", "one"]);
	});

	test.each(["interrupt", "close"] as const)("%s clears the queue and is confirmed", async (stop) => {
		expect(await other()[stop](row)).toMatchObject(stop === "close" ? { ok: true } : { confirmed: true });
		expect(readdirSync(join(workerDir(), "pending"))).toEqual([]);
		expect(await other().status(row)).toEqual({ ok: true, status: "idle" });
	});
});
