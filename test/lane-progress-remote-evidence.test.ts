// r62 remote-lane F1: a remote lane's `{ file }` progress evidence is verified through its host ops — the local fs
// cannot see a host path, so before this fix every remote milestone file was refused as "does not exist".

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { MAX_EVIDENCE_FILE_BYTES } from "../src/lanes/manager-constants";
import type { LaneRemoteLaneSeams } from "../src/lanes/manager-host";
import { verifyProgressEvidence } from "../src/lanes/progress-evidence";
import { type ProgressEvidenceReader, verifyRemoteFileEvidence } from "../src/lanes/progress-evidence-remote";
import type { GitResult, GitRunner } from "../src/lanes/verify";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const WORKTREE = "/srv/work/repo-l-20270115-01";
const REMOTE_REPO = "/srv/work/repo";

function readerOf(files: Map<string, Uint8Array>, sizeOverride?: Map<string, number>): ProgressEvidenceReader {
	return {
		readBytes: async (path) => ({ ok: true, value: files.get(path) }),
		statFiles: async (paths) => ({
			ok: true,
			value: paths.map((path) => {
				const size = sizeOverride?.get(path) ?? files.get(path)?.length;
				return size === undefined ? undefined : { size, mtimeMs: 0 };
			}),
		}),
	};
}

describe("verifyRemoteFileEvidence", () => {
	test("a file on the host verifies to its hash with a worktree-relative name", async () => {
		const bytes = new TextEncoder().encode("suite green\n");
		const result = await verifyRemoteFileEvidence(
			WORKTREE,
			"logs/run.txt",
			readerOf(new Map([[join(WORKTREE, "logs/run.txt"), bytes]])),
		);
		expect(result).toEqual({ ok: true, value: { file: "logs/run.txt", sha256: sha256(bytes) } });
	});

	test("an absolute path inside the worktree verifies; one outside is refused", async () => {
		const bytes = new TextEncoder().encode("x");
		const files = new Map([[join(WORKTREE, "a.txt"), bytes]]);
		expect(await verifyRemoteFileEvidence(WORKTREE, join(WORKTREE, "a.txt"), readerOf(files))).toEqual({
			ok: true,
			value: { file: "a.txt", sha256: sha256(bytes) },
		});
		expect(await verifyRemoteFileEvidence(WORKTREE, "/etc/passwd", readerOf(files))).toEqual({
			ok: false,
			reason: "evidence.file is outside the lane worktree: /etc/passwd",
		});
	});

	test("a `..` escape, a missing file and a host error are reasons, never a throw", async () => {
		const reader = readerOf(new Map());
		expect(await verifyRemoteFileEvidence(WORKTREE, "../evil.txt", reader)).toEqual({
			ok: false,
			reason: "evidence.file is outside the lane worktree: ../evil.txt",
		});
		expect(await verifyRemoteFileEvidence(WORKTREE, "gone.txt", reader)).toEqual({
			ok: false,
			reason: "evidence.file does not exist: gone.txt",
		});
		const failing: ProgressEvidenceReader = { readBytes: async () => ({ ok: false, error: "host unreachable: boom" }) };
		expect(await verifyRemoteFileEvidence(WORKTREE, "a.txt", failing)).toEqual({
			ok: false,
			reason: "evidence.file could not be read: host unreachable: boom",
		});
		const throwing: ProgressEvidenceReader = {
			readBytes: async () => {
				throw new Error("unsafe path: /srv/work/repo-l-20270115-01/my notes.txt");
			},
		};
		const thrown = await verifyRemoteFileEvidence(WORKTREE, "my notes.txt", throwing);
		expect(thrown.ok).toBe(false);
	});

	test("a file over the cap is refused by its stat size without being read", async () => {
		const read: string[] = [];
		const reader: ProgressEvidenceReader = {
			readBytes: async (path) => {
				read.push(path);
				return { ok: true, value: new Uint8Array() };
			},
			statFiles: async () => ({ ok: true, value: [{ size: MAX_EVIDENCE_FILE_BYTES + 1, mtimeMs: 0 }] }),
		};
		expect(await verifyRemoteFileEvidence(WORKTREE, "huge.log", reader)).toEqual({
			ok: false,
			reason: `evidence.file is too large: huge.log (${MAX_EVIDENCE_FILE_BYTES + 1} bytes, max ${MAX_EVIDENCE_FILE_BYTES})`,
		});
		expect(read).toEqual([]);
	});

	test("without statFiles the read still verifies (the reader's own cap applies)", async () => {
		const bytes = new TextEncoder().encode("small");
		const reader: ProgressEvidenceReader = { readBytes: async () => ({ ok: true, value: bytes }) };
		expect(await verifyRemoteFileEvidence(WORKTREE, "a.txt", reader)).toEqual({
			ok: true,
			value: { file: "a.txt", sha256: sha256(bytes) },
		});
	});
});

describe("verifyProgressEvidence with a host reader", () => {
	test("a remote file report goes through the reader, not the local fs", async () => {
		const bytes = new TextEncoder().encode("done");
		const result = await verifyProgressEvidence(
			WORKTREE,
			{ file: "out.txt" },
			undefined,
			readerOf(new Map([[join(WORKTREE, "out.txt"), bytes]])),
		);
		expect(result).toEqual({ ok: true, value: { file: "out.txt", sha256: sha256(bytes) } });
	});
});

// --- manager-level: a remote lane's progress call records host file evidence ---

const HOST_ENTRY = {
	ssh: "node2",
	runtime: "ssh-omp",
	laneSessionRoot: "/srv/jabbu/lanes",
	repos: { "/jabbu/repo": REMOTE_REPO },
} as unknown as DispatchHostConfig;
function hostsOf(repo: string): Record<string, DispatchHostConfig> {
	return { node2: { ...HOST_ENTRY, repos: { [repo]: REMOTE_REPO } } };
}
const BASE = "c".repeat(40);

function gitOk(stdout = ""): GitResult {
	return { code: 0, stdout, stderr: "" };
}

function remoteSeams(repo: string, files: Map<string, Uint8Array>): LaneRemoteLaneSeams {
	const ops = {
		pathExists: async () => ({ ok: true, value: true }),
		createWorktree: async () => ({ ok: true, value: null }),
		removeWorktree: async () => undefined,
		removeRecords: async () => undefined,
		commitOnTaskBranch: async () => "ok",
		commitDocs: async () => ({ ok: false, error: "read-only" }),
		writeFile: async () => ({ ok: false, error: "read-only" }),
		readFile: async () => ({ ok: true, value: undefined }),
		readBytes: async (path: string) => ({ ok: true, value: files.get(path) }),
		statFiles: async (paths: readonly string[]) => ({
			ok: true,
			value: paths.map((path) => {
				const size = files.get(path)?.length;
				return size === undefined ? undefined : { size, mtimeMs: 0 };
			}),
		}),
		readPlan: async () => ({ ok: true, value: undefined }),
		runCheck: async () => ({ code: 0, output: "ok", timedOut: false }),
		headOf: async () => ({ sha: BASE, clean: true }),
		branchDiff: async () => ({ ok: false, error: "read-only" }),
	} as unknown as TaskHostOps;
	const git: GitRunner = async (argv) => {
		const cmd = argv.join(" ");
		if (cmd.includes("rev-parse --show-toplevel")) return gitOk(argv[argv.indexOf("-C") + 1] ?? "");
		if (cmd.includes("status --porcelain") || cmd.includes("cat-file -e")) return gitOk();
		if (cmd.includes("branch --list")) return gitOk();
		if (cmd.includes("rev-parse")) return gitOk(BASE);
		if (cmd.includes("merge-base")) return gitOk(BASE);
		return gitOk();
	};
	return { dispatchHosts: () => hostsOf(repo), ops: () => ops, git: () => git };
}

let home: TestHome;
let repos: string[] = [];

beforeEach(() => {
	home = makeHome("jabbu-lane-remote-evidence-");
	repos = [];
});

afterEach(() => {
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

describe("remote lane progress (r62 remote-lane F1)", () => {
	test("a host file is recorded as milestone evidence; a missing one is refused, not recorded", async () => {
		const repo = makeRepo(repos);
		const bytes = new TextEncoder().encode("all green\n");
		const files = new Map([[join(WORKTREE, "notes.txt"), bytes]]);
		const h = laneHarness(home.dir, {
			landMode: async () => ({ config: { mode: "pr" } }),
			remoteLane: remoteSeams(repo, files),
		});
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
		await h.settle();
		expect(h.store.getLane(lane.name)?.meta.host).toBe("node2");
		expect(await h.manager.progress(lane.originKey, "tests green", { evidence: { file: "notes.txt" } })).toBe(
			"progress recorded",
		);
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toEqual({
			file: "notes.txt",
			sha256: sha256(bytes),
		});
		expect(await h.manager.progress(lane.originKey, "nothing there", { evidence: { file: "missing.txt" } })).toBe(
			"progress not recorded: evidence.file does not exist: missing.txt",
		);
		expect(h.store.getLane(lane.name)?.meta.evidence).toHaveLength(1);
		h.close();
	});
});

// --- `{ toolCallId }` evidence of a remote lane (r65 remote-primitives F1) ---

const SESSION_FILE = "/srv/jabbu/lanes/jabbu/work/demo-task/e1/s1.jsonl";

const sessionLine = (message: Record<string, unknown>): string => JSON.stringify({ type: "message", message });
const sessionCall = (id: string, name: string) =>
	sessionLine({ role: "assistant", content: [{ type: "toolCall", id, name }] });
const sessionResult = (id: string, text: string, extra: Record<string, unknown> = {}) =>
	sessionLine({ role: "toolResult", toolCallId: id, content: [{ type: "text", text }], ...extra });

describe("verifyProgressEvidence with a host reader and a toolCallId", () => {
	const session = (lines: string[]): Map<string, Uint8Array> =>
		new Map([[SESSION_FILE, new TextEncoder().encode(lines.join("\n"))]]);
	const good = () => session([sessionCall("c1", "bash"), sessionResult("c1", "ran ok")]);

	test("a finished remote tool call verifies to the hash of its result text", async () => {
		const result = await verifyProgressEvidence(WORKTREE, { toolCallId: "c1" }, SESSION_FILE, readerOf(good()));
		expect(result).toEqual({
			ok: true,
			value: { toolCallId: "c1", tool: "bash", sha256: sha256("ran ok") },
		});
	});

	test("the last result wins over earlier duplicates, like the local file read", async () => {
		const dup = session([
			sessionCall("c1", "old-tool"),
			sessionResult("c1", "old"),
			sessionCall("c1", "new-tool"),
			sessionResult("c1", "new"),
		]);
		expect(await verifyProgressEvidence(WORKTREE, { toolCallId: "c1" }, SESSION_FILE, readerOf(dup))).toEqual({
			ok: true,
			value: { toolCallId: "c1", tool: "new-tool", sha256: sha256("new") },
		});
	});

	test("a failed call, a jabbu tool and an unknown id are refused like the local read", async () => {
		const failed = session([sessionCall("c1", "bash"), sessionResult("c1", "boom", { isError: true })]);
		expect(await verifyProgressEvidence(WORKTREE, { toolCallId: "c1" }, SESSION_FILE, readerOf(failed))).toEqual({
			ok: false,
			reason: "tool call c1 (bash) failed",
		});
		const jabbu = session([sessionCall("c1", "jabbu_lane_progress"), sessionResult("c1", "ok")]);
		expect(await verifyProgressEvidence(WORKTREE, { toolCallId: "c1" }, SESSION_FILE, readerOf(jabbu))).toEqual({
			ok: false,
			reason: "tool call c1 is jabbu_lane_progress: jabbu tools cannot be evidence",
		});
		expect(await verifyProgressEvidence(WORKTREE, { toolCallId: "nope" }, SESSION_FILE, readerOf(good()))).toEqual({
			ok: false,
			reason: "no finished tool call nope in the lane session",
		});
	});

	test("an unreadable or missing session file is a refusal, never a throw", async () => {
		const failing: ProgressEvidenceReader = {
			readBytes: async () => ({ ok: false, error: "host unreachable: boom" }),
		};
		expect(await verifyProgressEvidence(WORKTREE, { toolCallId: "c1" }, SESSION_FILE, failing)).toEqual({
			ok: false,
			reason: "the lane session could not be read: host unreachable: boom",
		});
		expect(await verifyProgressEvidence(WORKTREE, { toolCallId: "c1" }, SESSION_FILE, readerOf(new Map()))).toEqual({
			ok: false,
			reason: "the lane session could not be read: the session file does not exist",
		});
	});
});

describe("remote lane progress with toolCallId evidence (r65 remote-primitives F1)", () => {
	test("a finished host tool call is recorded; an unknown id is refused, not recorded", async () => {
		const repo = makeRepo(repos);
		const files = new Map([
			[SESSION_FILE, new TextEncoder().encode([sessionCall("c1", "bash"), sessionResult("c1", "ran ok")].join("\n"))],
		]);
		const h = laneHarness(home.dir, {
			landMode: async () => ({ config: { mode: "pr" } }),
			remoteLane: remoteSeams(repo, files),
			// The live driver reports the host session file, like the real ssh-omp driver does.
			driver: (_origin, sessionDir) =>
				new FakeOmpDriver({ sessionDir, store: new FakeSessionStore(), holdTurns: true, sessionFile: SESSION_FILE }),
		});
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
		await h.settle();
		expect(h.store.getLane(lane.name)?.meta.host).toBe("node2");
		expect(await h.manager.progress(lane.originKey, "tests green", { evidence: { toolCallId: "c1" } })).toBe(
			"progress recorded",
		);
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toEqual({
			toolCallId: "c1",
			tool: "bash",
			sha256: sha256("ran ok"),
		});
		expect(await h.manager.progress(lane.originKey, "nothing there", { evidence: { toolCallId: "nope" } })).toBe(
			"progress not recorded: no finished tool call nope in the lane session",
		);
		expect(h.store.getLane(lane.name)?.meta.evidence).toHaveLength(1);
		h.close();
	});
});
