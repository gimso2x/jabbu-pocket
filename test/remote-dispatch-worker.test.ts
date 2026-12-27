import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DispatchHostConfig } from "../src/config";
import { realProcessRunner } from "../src/dispatch/omp";
import { remoteHostDispatch } from "../src/dispatch/remote-dispatch";
import { sshOmpRuntime } from "../src/dispatch/ssh-omp-runtime";
import { hostedOmpOverlayPath } from "../src/omp/hosted-overlay";
import type { ProcessRunner } from "../src/omp/process-runner-types";

// The generated remote scripts run for real under bash, with a temp HOME and fake systemd-run, systemctl and omp.

const FAKE_SYSTEMD_RUN = `#!/bin/sh
if [ -e "$FAKE/race" ]; then : > "$FAKE/active"; fi
if [ -e "$FAKE/rival" ]; then
	echo rival > "$HOME/.jabbu-workers/w1/rival"
	mv "$HOME/.jabbu-workers/w1/rival" "$HOME/.jabbu-workers/w1/pending/0000-start.txt"
fi
if [ -e "$FAKE/fail-systemd" ] || [ -e "$FAKE/race" ]; then echo "systemd-run: boom" >&2; exit 1; fi
while [ "$1" != "--" ]; do
	case "$1" in --working-directory=*) cd "\${1#--working-directory=}" || exit 1 ;; esac
	shift
done
shift
"$@"
echo "$?" > "$FAKE/runner-rc"
exit 0
`;

const FAKE_SYSTEMCTL = `#!/bin/sh
case "$*" in
	*is-active*) [ -e "$FAKE/active" ] ;;
	*show*) if [ -e "$FAKE/state" ]; then cat "$FAKE/state"; elif [ -e "$FAKE/active" ]; then echo active; else echo inactive; fi ;;
	*) exit 0 ;;
esac
`;

const FAKE_OMP = `#!/bin/sh
n=$(ls "$FAKE/calls" | wc -l)
call="$FAKE/calls/$(printf '%04d' "$n")"
mkdir "$call"
printf '%s\\0' "$@" > "$call/argv"
pwd -P > "$call/cwd"
i=0
prev=
for arg in "$@"; do
	if [ "$prev" = "--config" ]; then
		[ ! -f "$arg" ] || cp "$arg" "$call/config-$i"
		i=$((i + 1))
	fi
	prev="$arg"
done
if [ -e "$FAKE/fail-omp" ]; then echo "omp failed" >&2; exit 3; fi
if [ -e "$FAKE/term-runner" ]; then kill -TERM "$PPID"; fi
if [ -e "$FAKE/kill-runner" ]; then kill -9 "$PPID"; exit 1; fi
if [ -e "$FAKE/silent-fail" ]; then exit 1; fi
if [ -e "$FAKE/long-fail" ]; then
	printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"%05000d"}]}}\\n' 0
	exit 1
fi
echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'
if [ -e "$FAKE/fail-after-text" ]; then exit 1; fi
`;

let root = "";
let home = "";
let fake = "";
let tmp = "";
let hostCount = 0;
let host = "";

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-remote-worker-")));
	home = join(root, "u");
	fake = join(root, "fake");
	tmp = join(root, "tmp");
	for (const dir of [home, fake, tmp, join(fake, "calls"), join(root, "bin")]) mkdirSync(dir);
	for (const [name, body] of [
		["systemd-run", FAKE_SYSTEMD_RUN],
		["systemctl", FAKE_SYSTEMCTL],
		["omp", FAKE_OMP],
	] as const)
		writeFileSync(join(root, "bin", name), body, { mode: 0o755 });
	// The start preflight caches health per host name.
	hostCount += 1;
	host = `node3-${hostCount}`;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const expand = (path: string): string =>
	path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : resolve(home, path);

const run: ProcessRunner = async (cmd, opts) => {
	// The session tail reader: `python3 -` with its program on stdin.
	if (cmd.at(-2) === "'python3'") return realProcessRunner(["python3", "-"], opts);
	// Inverse of remoteShellQuote.
	const script = (cmd.at(-1) ?? "").slice(1, -1).replaceAll("'\\''", "'");
	if (script.includes("PROFILE") && script.includes("--version")) {
		const cwd = realpathSync(expand(/RAW='([^']*)'/.exec(script)?.[1] ?? "~"));
		return { code: 0, stdout: `OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${cwd}\nPROFILE skip\n`, timedOut: false };
	}
	return realProcessRunner(["bash", "-c", script], {
		...opts,
		cwd: home,
		env: {
			HOME: home,
			FAKE: fake,
			TMPDIR: tmp,
			PATH: `${join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		},
	});
};

const workerDir = (name = "w1") => join(home, ".jabbu-workers", name);
const flag = (name: string) => writeFileSync(join(fake, name), "");

function ompCalls() {
	return readdirSync(join(fake, "calls"))
		.sort()
		.map((id) => {
			const dir = join(fake, "calls", id);
			const argv = readFileSync(join(dir, "argv"), "utf8").split("\0").slice(0, -1);
			return { dir, argv, prompt: argv.at(-1), cwd: readFileSync(join(dir, "cwd"), "utf8").trim() };
		});
}

const recorded: string[] = [];
const dispatch = (task: string | undefined, over: { cwd?: string; entry?: Partial<DispatchHostConfig> } = {}) =>
	remoteHostDispatch({
		host,
		hostEntry: { ssh: "node3", ...over.entry },
		knownHosts: [host],
		name: "w1",
		givenCwd: over.cwd,
		task,
		workspaceDir: "/home/u/workspace",
		originKey: "o",
		signal: new AbortController().signal,
		run,
		recordPrompt: (input) => recorded.push(input.text),
		gateWork: async () => ({ suffix: "" }),
		log: { info() {}, warn() {} },
	});

const runtime = () => sshOmpRuntime(() => ({ sshTarget: "node3", run }));
const row = { agent: "w1", worktree: "~", workerModel: null };

/** A worker directory as an earlier run left it. */
function seedWorker(files: Record<string, string>): void {
	for (const sub of ["session", "pending"]) mkdirSync(join(workerDir(), sub), { recursive: true });
	for (const [path, body] of Object.entries(files)) writeFileSync(join(workerDir(), path), body);
}

function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name);
		out[path.slice(dir.length + 1)] = entry.isDirectory() ? "<dir>" : readFileSync(path).toString("base64");
	}
	return out;
}

describe("a failed start leaves nothing to follow up on", () => {
	test("a retry with the same name starts fresh in the new cwd and runs only the new instruction", async () => {
		mkdirSync(join(home, "first"));
		mkdirSync(join(home, "second"));
		flag("fail-systemd");
		const failed = await dispatch("old instruction", { cwd: "~/first" });
		expect(failed).toContain("시작 실패");
		expect(failed).toContain("systemd-run: boom");
		expect(existsSync(workerDir())).toBe(false);

		rmSync(join(fake, "fail-systemd"));
		expect(await dispatch("new instruction", { cwd: "~/second" })).toContain("시작했습니다");
		expect(ompCalls().map((call) => [call.prompt, call.cwd])).toEqual([["new instruction", join(home, "second")]]);
	});

	test("over an existing worker directory every file stays byte-identical", async () => {
		seedWorker({
			"pending/0000-start.txt": "earlier start\n",
			"pending/1700000000000-abcd.txt": "queued",
			"workdir.txt": "/home/u/work",
			"runner.sh": "#!/usr/bin/env bash\necho old\n",
			"session/a.jsonl": "{}\n",
			"last-answer.txt": "answer",
		});
		const before = snapshot(workerDir());
		flag("fail-systemd");
		const result = await runtime().start(row, "new instruction");
		expect(result).toMatchObject({ ok: false, error: expect.stringContaining("systemd-run: boom") });
		expect(snapshot(workerDir())).toEqual(before);
	});

	test("when another start's unit is active only this call's own prompt is removed", async () => {
		flag("race");
		expect((await runtime().start(row, "loser")).ok).toBe(false);
		expect(Object.keys(snapshot(workerDir())).sort()).toEqual(["pending", "runner.sh", "session", "workdir.txt"]);
	});

	test("the prompt a concurrent start put in place of ours stays", async () => {
		flag("race");
		flag("rival");
		expect((await runtime().start(row, "loser")).ok).toBe(false);
		expect(readFileSync(join(workerDir(), "pending/0000-start.txt"), "utf8")).toBe("rival\n");
	});

	test("a successful start keeps a queued prompt and runs it after the start prompt", async () => {
		seedWorker({ "pending/1700000000000-abcd.txt": "queued", "workdir.txt": "/nowhere", "runner.sh": "old" });
		expect((await runtime().start(row, "resume")).ok).toBe(true);
		expect(ompCalls().map((call) => call.prompt)).toEqual(["resume", "queued"]);
		expect(readdirSync(workerDir()).filter((name) => /\.(prev|tmp)$/.test(name))).toEqual([]);
		expect(readdirSync(join(workerDir(), "pending"))).toEqual([]);
	});
});

describe("the remote runner passes the hosted overlay", () => {
	const own = { ompArgs: ["--config", "/home/u/own.yml"] };

	function expectOverlay(): void {
		const [call] = ompCalls();
		if (call === undefined) throw new Error("omp did not run");
		const first = call.argv.indexOf("--config");
		const path = call.argv[first + 1] ?? "";
		expect(path).toEndWith(".yml");
		expect(call.argv.indexOf("/home/u/own.yml")).toBeGreaterThan(first + 1);
		expect(readFileSync(join(call.dir, "config-0"), "utf8")).toBe(readFileSync(hostedOmpOverlayPath(), "utf8"));
		expect(existsSync(path)).toBe(false);
		expect(readdirSync(tmp)).toEqual([]);
	}

	test("ahead of the owner's --config, removed when the runner ends", async () => {
		await dispatch("go", { entry: own });
		expectOverlay();
	});

	test("removed when omp fails", async () => {
		flag("fail-omp");
		await dispatch("go", { entry: own });
		expectOverlay();
		expect(readFileSync(join(workerDir(), "last-answer.txt"), "utf8")).toContain("omp failed");
	});

	test("removed when the runner is killed by SIGTERM while omp runs", async () => {
		flag("term-runner");
		await dispatch("go", { entry: own });
		expect(readFileSync(join(fake, "runner-rc"), "utf8").trim()).toBe("143");
		expectOverlay();
	});

	test("without a writable temp directory omp does not run and the queue is kept", async () => {
		rmSync(tmp, { recursive: true });
		await dispatch("go");
		expect(ompCalls()).toEqual([]);
		expect(readFileSync(join(workerDir(), "last-answer.txt"), "utf8")).toContain("오버레이");
		expect(readdirSync(join(workerDir(), "pending"))).toEqual(["0000-start.txt"]);
	});

	test("a follow-up replaces an old runner and relaunches with the overlay", async () => {
		seedWorker({ "workdir.txt": home, "runner.sh": "#!/usr/bin/env bash\nexit 0\n" });
		expect(await dispatch("next", { entry: own })).toContain("후속 지시");
		expectOverlay();
		expect(ompCalls().map((call) => call.prompt)).toEqual(["next"]);
	});
});

describe("a follow-up does not silently ignore another cwd", () => {
	beforeEach(async () => {
		for (const dir of ["work", "other"]) mkdirSync(join(home, dir));
		symlinkSync(join(home, "work"), join(home, "link"));
		expect(await dispatch("first", { cwd: "~/work" })).toContain("시작했습니다");
		recorded.length = 0;
	});

	test("a different or missing directory is refused with the actual one, and nothing is sent", async () => {
		for (const asked of [join(home, "other"), "~/none"]) {
			const text = await dispatch("more", { cwd: asked });
			expect(text).toContain("전달하지 않았습니다");
			expect(text).toContain(`${host}/w1`);
			expect(text).toContain(join(home, "work"));
			expect(text).toContain(asked);
		}
		expect(ompCalls()).toHaveLength(1);
		expect(readdirSync(join(workerDir(), "pending"))).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("the same directory in another spelling, or no cwd, is delivered", async () => {
		const spellings = [join(home, "work"), "~/work", `${join(home, "work")}/`, "~/link"];
		for (const cwd of spellings) expect(await dispatch(cwd, { cwd })).toContain("후속 지시");
		expect(await dispatch("plain")).toContain("후속 지시");
		expect(recorded).toEqual([...spellings, "plain"]);
		expect(
			ompCalls()
				.slice(1)
				.map((call) => call.prompt),
		).toEqual([...spellings, "plain"]);
	});
});

describe("reading a worker's output", () => {
	const recent = () => `▸ ${host}/w1 최근 출력:\n`;

	test("an unknown name is said to be unknown", async () => {
		expect(await dispatch(undefined)).toBe(`그런 worker가 없습니다: ${host}/w1`);
	});

	test("an existing idle worker answers with its last answer, or with nothing yet", async () => {
		seedWorker({});
		expect(await dispatch(undefined)).toBe(`${recent()}답을 남기지 못하고 끝났습니다.`);
		writeFileSync(join(workerDir(), "last-answer.txt"), "answer");
		expect(await dispatch(undefined)).toBe(`${recent()}answer`);
	});

	test("an active unit without a session directory yet is not unknown", async () => {
		flag("active");
		expect(await dispatch(undefined)).toBe(recent());
	});

	const session = `${JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text: "half way" }] },
	})}\n`;

	test.each(["inactive", "failed"])(
		"an %s unit with no answer says so ahead of the session's last text",
		async (state) => {
			seedWorker({ "session/a.jsonl": session });
			writeFileSync(join(fake, "state"), state);
			expect(await dispatch(undefined)).toBe(
				`${recent()}답을 남기지 못하고 끝났습니다.\n마지막으로 남은 글(앞 지시의 글일 수 있습니다):\nhalf way`,
			);
		},
	);

	test("a deactivating unit may still be writing its answer: the session's last text alone", async () => {
		seedWorker({ "session/a.jsonl": session });
		writeFileSync(join(fake, "state"), "deactivating");
		expect(await dispatch(undefined)).toBe(`${recent()}half way`);
	});
});

describe("the runner's saved answer is the last instruction's own", () => {
	const answerFile = () => join(workerDir(), "last-answer.txt");
	const saved = () => readFileSync(answerFile(), "utf8");

	test("a runner killed during the next instruction leaves no earlier answer", async () => {
		await dispatch("A");
		expect(saved()).toBe("done");
		flag("kill-runner");
		await dispatch("C");
		expect(ompCalls().map((call) => call.prompt)).toEqual(["A", "C"]);
		expect(readFileSync(join(fake, "runner-rc"), "utf8").trim()).toBe("137");
		expect(existsSync(answerFile())).toBe(false);
	});

	test("a failed exit is named on the last line, after what omp wrote", async () => {
		flag("fail-after-text");
		await dispatch("go");
		expect(saved()).toBe("done\n(비정상 종료: 종료 코드 1)");
	});

	test("a failed exit stays visible in a look at an answer longer than it shows", async () => {
		flag("long-fail");
		await dispatch("go");
		const looked = await dispatch(undefined);
		expect(looked).not.toContain("0".repeat(5000));
		expect(looked).toEndWith("0\n(비정상 종료: 종료 코드 1)");
	});

	test("a failed exit with neither an answer nor an error is that line alone", async () => {
		flag("silent-fail");
		await dispatch("go");
		expect(saved()).toBe("(비정상 종료: 종료 코드 1)");
	});
});
