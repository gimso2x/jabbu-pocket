// r62 remote-lane F1: a remote lane's `{ file }` progress evidence is verified through its host ops — the local fs
// cannot see a host path, so before this fix every remote milestone file was refused as "does not exist".

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import type { ProcessRunner } from "../src/dispatch/omp";
import { MAX_EVIDENCE_FILE_BYTES } from "../src/lanes/manager-constants";
import type { LaneRemoteLaneSeams } from "../src/lanes/manager-host";
import { verifyProgressEvidence } from "../src/lanes/progress-evidence";
import { type ProgressEvidenceReader, verifyRemoteFileEvidence } from "../src/lanes/progress-evidence-remote";
import type { GitResult, GitRunner } from "../src/lanes/verify";
import type { RemoteHostProbe } from "../src/ops/remote-capacity";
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

	test("a file past the 64 KiB read cap verifies through hashFile without being pulled", async () => {
		const bytes = new Uint8Array(100_000).fill(7);
		const pulled: string[] = [];
		const reader: ProgressEvidenceReader = {
			readBytes: async (path) => {
				pulled.push(path);
				throw new Error("must not pull a 100 KiB file through the 64 KiB read");
			},
			statFiles: async () => ({ ok: true, value: [{ size: bytes.length, mtimeMs: 0 }] }),
			hashFile: async () => ({ ok: true, value: sha256(bytes) }),
		};
		expect(await verifyRemoteFileEvidence(WORKTREE, "logs/big.txt", reader)).toEqual({
			ok: true,
			value: { file: "logs/big.txt", sha256: sha256(bytes) },
		});
		expect(pulled).toEqual([]);
	});

	test("a symlinked evidence path is refused with the local twin's reason", async () => {
		const path = join(WORKTREE, "linkdir", "secret.txt");
		const reader: ProgressEvidenceReader = {
			readBytes: async () => ({ ok: true, value: new Uint8Array() }),
			statFiles: async () => ({ ok: true, value: [{ size: 7, mtimeMs: 0 }] }),
			hashFile: async () => ({ ok: false, error: `${path} is a symbolic link, not a regular file` }),
		};
		expect(await verifyRemoteFileEvidence(WORKTREE, "linkdir/secret.txt", reader)).toEqual({
			ok: false,
			reason: "evidence.file is a symbolic link: linkdir/secret.txt",
		});
		const outside: ProgressEvidenceReader = {
			readBytes: async () => ({ ok: true, value: new Uint8Array() }),
			statFiles: async () => ({ ok: true, value: [{ size: 7, mtimeMs: 0 }] }),
			hashFile: async () => ({ ok: false, error: `${path} is outside the lane worktree` }),
		};
		expect(await verifyRemoteFileEvidence(WORKTREE, "linkdir/secret.txt", outside)).toEqual({
			ok: false,
			reason: "evidence.file is outside the lane worktree: linkdir/secret.txt",
		});
	});

	test("a missing file and a host hash failure are reasons, never a throw", async () => {
		const missing: ProgressEvidenceReader = {
			readBytes: async () => ({ ok: true, value: new Uint8Array() }),
			hashFile: async () => ({ ok: true, value: undefined }),
		};
		expect(await verifyRemoteFileEvidence(WORKTREE, "gone.txt", missing)).toEqual({
			ok: false,
			reason: "evidence.file does not exist: gone.txt",
		});
		const failing: ProgressEvidenceReader = {
			readBytes: async () => ({ ok: true, value: new Uint8Array() }),
			hashFile: async () => ({ ok: false, error: "host unreachable: boom" }),
		};
		expect(await verifyRemoteFileEvidence(WORKTREE, "a.txt", failing)).toEqual({
			ok: false,
			reason: "evidence.file could not be read: host unreachable: boom",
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
		hashFile: async (path: string) => {
			const bytes = files.get(path);
			return bytes === undefined ? { ok: true, value: undefined } : { ok: true, value: sha256(bytes) };
		},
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
	// The lane-start preflight's health script: this host is up, omp/profile/cwd all fine.
	// (Without a `run` seam the preflight would ssh for real and refuse the start.)
	const run: ProcessRunner = async (cmd) => {
		const script = cmd.at(-1) ?? "";
		if (script.includes("PROFILE"))
			return { code: 0, stdout: "OMP /bin/omp\nVER 1.0\nSDRUN ok\nCWD /srv/work/repo\nPROFILE ok\n", timedOut: false };
		return { code: 0, stdout: "", timedOut: false };
	};
	// The lane-start capacity probe: this host is idle (16GiB free, 100GiB disk, no workers).
	const probe = async (): Promise<RemoteHostProbe> => ({
		host: "node2",
		ssh: "node2",
		reachable: true,
		probedAt: 0,
		freeMemBytes: 16 * 1024 ** 3,
		totalMemBytes: 32 * 1024 ** 3,
		freeMemRatio: 0.5,
		load15: 0.5,
		cpus: 4,
		freeDiskBytes: 100 * 1024 ** 3,
		totalDiskBytes: 200 * 1024 ** 3,
		freeDiskRatio: 0.5,
		activeWorkers: 0,
		load1: 0.5,
		load5: 0.5,
		swapTotalMb: 0,
		swapUsedMb: 0,
		ompSessions: 0,
	});
	return { dispatchHosts: () => hostsOf(repo), ops: () => ops, git: () => git, run, probe };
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
