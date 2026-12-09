import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readThreadConversationAsync } from "../src/dashboard/remote-conversation";
import type { RunProcessResult } from "../src/dispatch/process-runner";
import { openStore } from "../src/store/db";

const NOW = Date.parse("2026-11-26T10:00:00Z");
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const ORIGIN = "discord/ch/100/t/200";
const HOST = "node2";
const SSH = "worker@node2";
const REMOTE_DIR = "/home/worker/.jabbu/sessions/lane-x/e1";
const REMOTE_FILE = `${REMOTE_DIR}/a1b2c3d4.jsonl`;

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "jabbu-remote-conv-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A home with a real `jabbu.db`: the origin row (optionally pinning `sessionFile`) and the lane row (`meta`). */
function seedHome(home: string, sessionFile: string | null, meta: Record<string, unknown> | null): void {
	mkdirSync(home, { recursive: true });
	openStore({
		timezone: "Asia/Seoul",
		path: join(home, "jabbu.db"),
		clock: { now: () => NOW },
		redact: (t) => t,
	}).close();
	const db = new Database(join(home, "jabbu.db"), { strict: true });
	db.run("INSERT INTO origins (origin_key, epoch, session_dir, session_file, updated_at) VALUES (?, 1, ?, ?, ?)", [
		ORIGIN,
		"/nowhere/local-sessions",
		sessionFile,
		NOW,
	]);
	if (meta !== null) {
		db.run(
			"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, created_at, updated_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			["lane-x", "lane x", "ch/100/t/200", ORIGIN, "/repo", "/nowhere/local-sessions", NOW, NOW, JSON.stringify(meta)],
		);
	}
	db.close();
}

const sessionRecords = [
	{
		type: "message",
		id: "u1",
		timestamp: iso(NOW - MINUTE),
		message: { role: "user", content: [{ type: "text", text: "원격 질문" }] },
	},
	{
		type: "message",
		id: "a1",
		timestamp: iso(NOW),
		message: { role: "assistant", content: [{ type: "text", text: "원격 답변" }] },
	},
];
const sessionText = sessionRecords.map((record) => `${JSON.stringify(record)}\n`).join("");

interface FakeRun {
	calls: Array<{ cmd: string[]; stdin: string; maxBytes: number }>;
	run: (cmd: string[], opts: { stdin?: string }) => Promise<RunProcessResult>;
}

/** An ssh `python3 -` that answers from `content` like the remote tail program would. */
function fakeSshRun(content: string, code = 0, stderr = ""): FakeRun {
	const calls: FakeRun["calls"] = [];
	return {
		calls,
		run: async (cmd, opts) => {
			const program = opts.stdin ?? "";
			const args = JSON.parse(Buffer.from(/ARGS = "([^"]+)"/.exec(program)?.[1] ?? "", "base64").toString("utf8")) as {
				path: string;
				maxBytes: number;
			};
			calls.push({ cmd, stdin: program, maxBytes: args.maxBytes });
			if (code !== 0) return { code, stdout: "", stderr, timedOut: false };
			const bytes = Buffer.from(content, "utf8");
			const start = Math.max(0, bytes.length - args.maxBytes);
			let prevNewline = true;
			if (start > 0) prevNewline = bytes[start - 1] === 0x0a;
			const out = {
				tail: bytes.subarray(start).toString("base64"),
				whole: start === 0,
				prevNewline,
			};
			return { code: 0, stdout: JSON.stringify(out), timedOut: false };
		},
	};
}

const dispatchHosts = { [HOST]: { ssh: SSH } };

describe("remote lane conversation", () => {
	test("reads a remote lane from its pinned session file over ssh", async () => {
		const home = join(root, "home");
		seedHome(home, REMOTE_FILE, { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
		});
		expect(answer.ok).toBe(true);
		if (answer.ok) {
			expect(answer.turns.map((turn) => [turn.role, turn.parts[0]])).toEqual([
				["user", { kind: "text", text: "원격 질문" }],
				["assistant", { kind: "text", text: "원격 답변" }],
			]);
		}
		expect(ssh.calls).toHaveLength(1);
		expect(ssh.calls[0]?.cmd).toEqual([
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=8",
			"--",
			SSH,
			"'python3'",
			"'-'",
		]);
		expect(ssh.calls[0]?.maxBytes).toBe(1 << 20);
	});

	test("reads a bumped lane's e2 session after /new, not only the frozen e1 (r70 F2)", async () => {
		const home = join(root, "home");
		const e2File = "/home/worker/.jabbu/sessions/lane-x/e2/a1b2c3d4.jsonl";
		seedHome(home, e2File, { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
		});
		expect(answer.ok).toBe(true);
		if (answer.ok) {
			expect(answer.turns.map((turn) => [turn.role, turn.parts[0]])).toEqual([
				["user", { kind: "text", text: "원격 질문" }],
				["assistant", { kind: "text", text: "원격 답변" }],
			]);
		}
		expect(ssh.calls).toHaveLength(1);
	});

	test("asks the daemon for the session file when nothing is pinned", async () => {
		const home = join(root, "home");
		seedHome(home, null, { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText);
		const daemonCalls: Array<{ sock: string; req: unknown }> = [];
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
			askDaemon: async (sock, req) => {
				daemonCalls.push({ sock, req });
				return { ok: true, sessionFile: REMOTE_FILE };
			},
		});
		expect(answer.ok).toBe(true);
		expect(daemonCalls).toEqual([{ sock: join(home, "jabbu.sock"), req: { op: "session_file", origin: ORIGIN } }]);
		expect(ssh.calls).toHaveLength(1);
	});

	test("a local pin is not read over ssh", async () => {
		const home = join(root, "home");
		seedHome(home, "/home/worker/.jabbu/sessions/local.jsonl", { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
			askDaemon: async () => ({ ok: true, sessionFile: null }),
		});
		expect(answer).toEqual({ ok: false, error: "remote_session" });
		expect(ssh.calls).toHaveLength(0);
	});

	test("no discoverable session file reads as remote_session", async () => {
		const home = join(root, "home");
		seedHome(home, null, { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
			askDaemon: async () => ({ ok: true, sessionFile: null }),
		});
		expect(answer).toEqual({ ok: false, error: "remote_session" });
		expect(ssh.calls).toHaveLength(0);
	});

	test("a host gone from dispatchHosts reads as remote_session without ssh", async () => {
		const home = join(root, "home");
		seedHome(home, REMOTE_FILE, { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts: {},
			run: ssh.run,
		});
		expect(answer).toEqual({ ok: false, error: "remote_session" });
		expect(ssh.calls).toHaveLength(0);
	});

	test("an ssh failure reads as remote_session, not a throw", async () => {
		const home = join(root, "home");
		seedHome(home, REMOTE_FILE, { host: HOST, remoteSessionDir: REMOTE_DIR });
		const ssh = fakeSshRun(sessionText, 255, "ssh: connect to host node2 port 22: Connection refused");
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
		});
		expect(answer).toEqual({ ok: false, error: "remote_session" });
	});

	test("a non-remote lane stays no_session", async () => {
		const home = join(root, "home");
		seedHome(home, null, { host: HOST });
		const ssh = fakeSshRun(sessionText);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
		});
		expect(answer).toEqual({ ok: false, error: "no_session" });
		expect(ssh.calls).toHaveLength(0);
	});

	test("widens the window until the page is covered, at most 4 MiB", async () => {
		const home = join(root, "home");
		seedHome(home, REMOTE_FILE, { host: HOST, remoteSessionDir: REMOTE_DIR });
		// One 1.1 MiB assistant line: the 1 MiB window holds only its torn tail, so the read widens once.
		const big = JSON.stringify({
			type: "message",
			id: "a1",
			timestamp: iso(NOW),
			message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1_100_000) }] },
		});
		const ssh = fakeSshRun(`${big}\n`);
		const answer = await readThreadConversationAsync(home, ORIGIN, undefined, {
			dispatchHosts,
			run: ssh.run,
		});
		expect(answer.ok).toBe(true);
		expect(ssh.calls.map((call) => call.maxBytes)).toEqual([1 << 20, 2 << 20]);
	});
});
