import { describe, expect, test } from "bun:test";
import type { PrTools } from "../src/lanes/pr";
import type { RemoteLandMode } from "../src/lanes/pr-land-remote";
import type { GitRunner } from "../src/lanes/verify";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { type RemoteLandEnv, remoteWorktree } from "../src/tasks/land-remote";
import type { TaskRow } from "../src/tasks/ledger";

// r46 F1: `remoteWorktree.cleanUp` re-checks `drift` first, like the local twin in `lanes/land.ts`: a host worktree
// that moved since the gate is left for the owner instead of being wiped with `worktree remove --force` + `branch -D`.
// The host is a stubbed ssh: the answers are matched on the joined remote line (`remoteShellQuote` single-quotes
// every argument, so the verbs survive as substrings).

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const WORKTREE = "/tmp/r46-host/wt";
const REPO = "/tmp/r46-host/repo";
const LOCAL = "/tmp/r46-local";

function row(): TaskRow {
	return {
		taskId: "T-20261203-01",
		title: "r46 F1",
		risk: "L2",
		originKey: "test",
		threadRef: "test",
		host: "h1",
		repo: REPO,
		worktree: WORKTREE,
		branch: "task/T-20261203-01",
		agent: "test",
		status: "review",
		acceptance: [],
		createdAt: 0,
		updatedAt: 0,
		progressAt: null,
		remindedAt: null,
		notices: {},
		closedAt: null,
		workerModel: null,
		tier: null,
		tierReason: null,
		tierConfidence: null,
		gate: null,
		checks: null,
		baseSha: null,
		docsDir: "/tmp/r46-host/docs",
		land: null,
		runtime: "herdr",
	};
}

function mode(): RemoteLandMode {
	return { mode: "pr", localRepo: LOCAL, remoteRepo: REPO, ssh: "fakehost", config: { mode: "pr" } };
}

/** A stub ssh that answers the host's git reads and records any removal attempt. */
function fakeHost(host: { headSha: string; status: string; failHead?: boolean; badHead?: boolean; down?: boolean }): {
	run: ProcessRunner;
	removals: string[];
} {
	const removals: string[] = [];
	const ok = (stdout = ""): RunProcessResult => ({ code: 0, stdout, stderr: "", timedOut: false });
	const run: ProcessRunner = async (argv) => {
		const line = argv.join(" ").replaceAll("'", "");
		// Host down (ssh 255): every remote command fails the way the real ssh does.
		if (host.down === true)
			return {
				code: 255,
				stdout: "",
				stderr: "ssh: connect to host fakehost port 22: Connection refused",
				timedOut: false,
			};
		if (line.includes("worktree remove") || line.includes("branch -D")) {
			removals.push(line);
			return ok();
		}
		if (line.includes("remote get-url")) return ok("https://github.com/o/r\n");
		if (line.includes("fetch")) return ok();
		if (line.includes("worktree list")) return ok();
		// `syncRemoteBase` reads the base branch after the removal: no such ref on the stub host.
		if (line.includes("rev-parse") && line.includes("refs/heads/main")) return { ...ok(), code: 1 };
		// A worktree already gone: its HEAD cannot be read (`git -C` cannot change into the missing dir). The
		// path comes from the command, so a long tmp path clips the failure the same way production does.
		if (host.failHead === true && line.includes("rev-parse") && line.includes("HEAD")) {
			const wt = /-C (\S+) rev-parse/.exec(line)?.[1] ?? WORKTREE;
			return { ...ok(`fatal: cannot change to '${wt}': No such file or directory\n`), code: 1 };
		}
		// A worktree that stands but whose HEAD cannot be read (a corrupt ref): neither down nor gone.
		if (host.badHead === true && line.includes("rev-parse") && line.includes("HEAD"))
			return { ...ok("fatal: bad object HEAD\n"), code: 1 };
		if (line.includes("rev-parse") && line.includes("HEAD")) return ok(`${host.headSha}\n`);
		if (line.includes("status")) return ok(host.status);
		if (line.includes("ls-files")) return ok();
		return ok();
	};
	return { run, removals };
}

function env(host: { headSha: string; status: string; failHead?: boolean; badHead?: boolean; down?: boolean }): {
	env: RemoteLandEnv;
	removals: string[];
} {
	const { run, removals } = fakeHost(host);
	const git: GitRunner = async () => ({ code: 0, stdout: "", stderr: "" });
	const tools: PrTools = {
		git: async () => ({ code: 1, stdout: "", stderr: "unused", timedOut: false }),
		gh: async () => ({ code: 1, stdout: "", stderr: "unused", timedOut: false }),
	};
	return {
		env: { config: { dispatchHosts: { h1: { ssh: "fakehost" } }, recordsRepo: undefined }, run, tools, git },
		removals,
	};
}

describe("r72 F4: remoteWorktree.cleanUp preserves evidence on refusal", () => {
	test("a dirty host worktree collects the draft and does not run beforeCleanup", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: " M a.txt\n" });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(preserved).toBe(1);
		expect(cleaned).toBe(0);
	});

	test("a moved host HEAD collects the draft", async () => {
		const { env: e, removals } = env({ headSha: OTHER_SHA, status: "" });
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(preserved).toBe(1);
	});

	test("an unreadable HEAD collects the draft, like the local twin", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", badHead: true });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(preserved).toBe(1);
		expect(cleaned).toBe(0);
	});

	test("a clean host worktree runs beforeCleanup and not preserveEvidence", async () => {
		const { env: e } = env({ headSha: SHA, status: "" });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		expect(await wt.cleanUp()).toBeUndefined();
		expect(cleaned).toBe(1);
		expect(preserved).toBe(0);
	});

	test("an unreachable host passes through: no draft collection, beforeCleanup runs", async () => {
		const { env: e } = env({ headSha: SHA, status: "", down: true });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(cleaned).toBe(1);
		expect(preserved).toBe(0);
	});
});

describe("r46 F1: remoteWorktree.cleanUp re-checks drift", () => {
	test("a dirty host worktree is left alone: note, no removal, beforeCleanup not run", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: " M a.txt\n" });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("미커밋 변경");
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(cleaned).toBe(0);
	});

	test("a moved host HEAD is left alone: note names the HEAD, no removal", async () => {
		const { env: e, removals } = env({ headSha: OTHER_SHA, status: "" });
		const wt = remoteWorktree(e, row(), mode(), { sha: SHA, baseBranch: "main", slug: "o/r" });
		const note = await wt.cleanUp();
		expect(note).toContain(`HEAD(${OTHER_SHA.slice(0, 12)})`);
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
	});

	test("a clean host worktree at the claim is removed and synced: no note", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "" });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		expect(await wt.cleanUp()).toBeUndefined();
		expect(cleaned).toBe(1);
		expect(removals).toHaveLength(2);
		expect(removals[0]).toContain("worktree remove");
		expect(removals[1]).toContain("branch -D");
	});

	test("an unreachable host does not stop the cleanup: the removal reports it in its own note (r67 F2)", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", down: true });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(note).toContain("원격 h1 정리 필요");
		expect(cleaned).toBe(1);
		expect(removals).toHaveLength(0);
	});

	test("a worktree already gone still gets its branch deleted: the removal runs (r67 F2)", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", failHead: true });
		const wt = remoteWorktree(e, row(), mode(), { sha: SHA, baseBranch: "main", slug: "o/r" });
		expect(await wt.cleanUp()).toBeUndefined();
		expect(removals).toHaveLength(2);
		expect(removals[1]).toContain("branch -D");
		// A long tmp path clips the HEAD failure in the note to 200 chars (the trailing "No such file or
		// directory" is cut), but the pass-through is classified on the unclipped message, like the recovery
		// fixture's paths.
		const longWorktree = `/tmp/${"a".repeat(150)}/wt`;
		const wt2 = remoteWorktree(e, { ...row(), worktree: longWorktree }, mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
		});
		expect(await wt2.cleanUp()).toBeUndefined();
		expect(removals).toHaveLength(4);
		expect(removals[3]).toContain("branch -D");
	});

	test("a worktree whose HEAD cannot be read is left alone, like the local twin (r67 F2)", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", badHead: true });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("HEAD를 읽지 못했습니다");
		expect(note).toContain("지우지 않았습니다");
		expect(note).toContain("손으로 지우세요");
		expect(cleaned).toBe(0);
		expect(removals).toHaveLength(0);
	});
});
