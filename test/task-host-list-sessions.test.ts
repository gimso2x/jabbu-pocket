import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProcessRunner, type RunProcessResult, realProcessRunner } from "../src/dispatch/omp";
import { createTaskHostOps } from "../src/tasks/host";
import {
	LIST_SESSIONS_STDOUT_CAP,
	listSessionsArgv,
	parseRemoteSessionList,
	REMOTE_LIST_SESSIONS_PROGRAM,
} from "../src/tasks/remote-session-io";

type Reply = Partial<RunProcessResult>;
type Script = (words: string[]) => Reply | undefined;

/** A fake ssh: every call is recorded (target and remote words, quotes taken off); `script` answers by the remote words. */
function fake(script: Script): { run: ProcessRunner; calls: { target: string; words: string[] }[] } {
	const calls: { target: string; words: string[] }[] = [];
	const run: ProcessRunner = async (cmd) => {
		expect(cmd.slice(0, 6)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--"]);
		const words = cmd
			.slice(7)
			.map((word) => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word));
		calls.push({ target: cmd[6] as string, words });
		return { code: 0, stdout: "", timedOut: false, ...script(words) };
	};
	return { run, calls };
}

/** One session file with a `session` header line and a first user message, mtime-pinned. */
function writeSession(
	dir: string,
	epoch: string,
	name: string,
	id: string,
	firstUser: string,
	mtimeMs: number,
): string {
	const epochDir = join(dir, epoch);
	mkdirSync(epochDir, { recursive: true });
	const file = join(epochDir, name);
	const lines = [
		{ type: "title", v: 1, title: "" },
		{ type: "session", version: 3, id, timestamp: "2026-10-01T00:00:00Z" },
		{ type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: firstUser }] } },
	];
	writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
	return file;
}

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

describe("r67 F3: TaskHostOps.listSessionFiles", () => {
	test("local: newest first with heads, epoch dirs only, symlinks skipped", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-list-local-"));
		try {
			const old = writeSession(dir, "e1", "2026_11111111-aaaa.jsonl", "11111111-aaaa", "옛날 작업", 1_700_000_000_000);
			const recent = writeSession(
				dir,
				"e2",
				"2026_22222222-bbbb.jsonl",
				"22222222-bbbb",
				"최근 작업",
				1_800_000_000_000,
			);
			mkdirSync(join(dir, "notes"), { recursive: true });
			writeFileSync(join(dir, "notes", "2026_99999999-zzzz.jsonl"), "{}\n");
			const ops = createTaskHostOps();
			const listed = await ops.listSessionFiles?.(dir);
			expect(listed?.ok).toBe(true);
			if (listed?.ok !== true) throw new Error("list failed");
			expect(listed.value.map((entry) => entry.path)).toEqual([recent, old]);
			expect(listed.value[0]?.epochDir).toBe("e2");
			expect(listed.value[0]?.mtimeMs).toBe(1_800_000_000_000);
			expect(listed.value[0]?.head).toContain("최근 작업");
			expect(listed.value[1]?.head).toContain("옛날 작업");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("local: a missing origin dir is an empty list", async () => {
		const ops = createTaskHostOps();
		const listed = await ops.listSessionFiles?.(join(tmpdir(), "jabbu-list-missing-xyz"));
		expect(listed).toEqual({ ok: true, value: [] });
	});

	test("remote: one ssh call lists the origin dir (F lines, newest first)", async () => {
		const head = b64('{"type":"session","id":"22222222-bbbb"}\n{"type":"message","id":"a"}\n');
		const { run, calls } = fake((words) =>
			words[0] === "python3"
				? {
						stdout: [
							`F 1800000000000 ${b64("e2")} ${b64("/remote/node2/sess/e2/2026_22222222-bbbb.jsonl")} ${head}`,
							`F 1700000000000 ${b64("e1")} ${b64("/remote/node2/sess/e1/2026_11111111-aaaa.jsonl")} `,
						].join("\n"),
					}
				: undefined,
		);
		const ops = createTaskHostOps({ sshTarget: "node2", run });
		const listed = await ops.listSessionFiles?.("/remote/node2/sess");
		expect(listed?.ok).toBe(true);
		if (listed?.ok !== true) throw new Error("list failed");
		expect(listed.value).toHaveLength(2);
		expect(listed.value[0]).toEqual({
			epochDir: "e2",
			path: "/remote/node2/sess/e2/2026_22222222-bbbb.jsonl",
			mtimeMs: 1_800_000_000_000,
			head: '{"type":"session","id":"22222222-bbbb"}\n{"type":"message","id":"a"}\n',
		});
		expect(listed.value[1]?.head).toBe("");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.words).toEqual(["python3", "-c", REMOTE_LIST_SESSIONS_PROGRAM, "/remote/node2/sess"]);
		expect(calls[0]?.target).toBe("node2");
	});

	test("remote: MISSING is an empty list, an ERROR line is ok:false", async () => {
		const missing = fake(() => ({}) as Reply);
		const ops = createTaskHostOps({ sshTarget: "node2", run: missing.run });
		// No stdout at all: no F lines and no MISSING — the parse fails, so the caller falls back locally.
		expect((await ops.listSessionFiles?.("/remote/node2/sess"))?.ok).toBe(false);
		const absent = fake((words) => (words[0] === "python3" ? { stdout: "MISSING\n" } : undefined));
		const opsAbsent = createTaskHostOps({ sshTarget: "node2", run: absent.run });
		expect(await opsAbsent.listSessionFiles?.("/remote/node2/sess")).toEqual({ ok: true, value: [] });
		const errored = fake((words) => (words[0] === "python3" ? { stdout: "ERROR cannot list\n" } : undefined));
		const opsErrored = createTaskHostOps({ sshTarget: "node2", run: errored.run });
		expect((await opsErrored.listSessionFiles?.("/remote/node2/sess"))?.ok).toBe(false);
	});

	test("remote: a timed-out ssh is an unreachable host", async () => {
		const { run } = fake(() => ({ timedOut: true, stdout: "", stderr: "" }));
		const ops = createTaskHostOps({ sshTarget: "node2", run });
		const listed = await ops.listSessionFiles?.("/remote/node2/sess");
		expect(listed?.ok).toBe(false);
		if (listed?.ok !== false) throw new Error("list unexpectedly succeeded");
		expect(listed.error).toContain("host unreachable");
	});
});

describe("r67 F3: REMOTE_LIST_SESSIONS_PROGRAM", () => {
	test("the program itself lists a real dir: newest first, heads for the newest ten only", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-list-program-"));
		try {
			for (let i = 0; i < 12; i++) {
				writeSession(
					dir,
					i < 6 ? "e1" : "e2",
					`2026_file-${String(i).padStart(2, "0")}.jsonl`,
					`id-${i}`,
					`작업 ${i}`,
					1_700_000_000_000 + i * 1000,
				);
			}
			// A symlink to a session file is skipped (the local listing's realpath guard would keep an in-root
			// link; the remote program never follows one).
			symlinkSync(join(dir, "e1", "2026_file-00.jsonl"), join(dir, "e1", "2026_link.jsonl"));
			const result = await realProcessRunner(["python3", "-c", REMOTE_LIST_SESSIONS_PROGRAM, dir], {
				timeoutMs: 10_000,
				stdoutCap: LIST_SESSIONS_STDOUT_CAP,
			});
			expect(result.code).toBe(0);
			const files = parseRemoteSessionList(result.stdout);
			expect(files).toHaveLength(12);
			expect(files?.[0]?.mtimeMs).toBe(1_700_000_011_000);
			expect(files?.[0]?.head).toContain("작업 11");
			expect(files?.[9]?.head).toContain("작업 2");
			expect(files?.[10]?.head).toBe("");
			expect(files?.[11]?.head).toBe("");
			expect(files?.[11]?.path).toContain("file-00.jsonl");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("listSessionsArgv quotes the program and the dir", () => {
		expect(listSessionsArgv("/remote/node2/sess")).toEqual([
			"python3",
			"-c",
			`'${REMOTE_LIST_SESSIONS_PROGRAM.replaceAll("'", "'\\''")}'`,
			"'/remote/node2/sess'",
		]);
	});

	test("parseRemoteSessionList: MISSING is [], empty or a bad line is undefined", () => {
		expect(parseRemoteSessionList("MISSING\n")).toEqual([]);
		expect(parseRemoteSessionList("F 1 abc\n")).toBeUndefined();
		expect(parseRemoteSessionList("")).toBeUndefined();
	});
});
