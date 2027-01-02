import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createBasedWorktree } from "../src/lanes/base-ref";
import { liveCheckoutRefusal } from "../src/lanes/hidden-changes";
import { GitOutputCapError, gitRunner } from "../src/lanes/verify";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const SHA = "c".repeat(40);

const flush = async (turns = 10): Promise<void> => {
	for (let i = 0; i < turns; i++) await Promise.resolve();
};

describe("createBasedWorktree per-repo serialization", () => {
	type FakeResult = { code: number; stdout: string; timedOut: boolean };
	const fakeGit = (onWorktree?: (argv: string[]) => unknown) => async (argv: string[]) => {
		if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
		if (argv[3] === "worktree") {
			const result = await onWorktree?.(argv);
			if (result !== undefined) return result as FakeResult;
		}
		return { code: 0, stdout: "", timedOut: false };
	};

	test("same repo: a concurrent call waits until the active worktree add settles", async () => {
		const gate = Promise.withResolvers<void>();
		const adds: string[] = [];
		const git = fakeGit(async (argv) => {
			adds.push(argv[8] ?? "");
			if (adds.length === 1) await gate.promise;
		});
		const first = createBasedWorktree(git, {
			repo: "/srv/repo-wait",
			worktree: "/srv/repo-wait-1",
			branch: "task/T-1",
		});
		const second = createBasedWorktree(git, {
			repo: "/srv/repo-wait",
			worktree: "/srv/repo-wait-2",
			branch: "task/T-2",
		});
		await flush();
		expect(adds).toEqual(["/srv/repo-wait-1"]);
		gate.resolve();
		expect(await Promise.all([first, second])).toEqual([
			{ ok: true, value: null },
			{ ok: true, value: null },
		]);
		expect(adds).toEqual(["/srv/repo-wait-1", "/srv/repo-wait-2"]);
	});

	test("different repos run in parallel without waiting for each other", async () => {
		const gateA = Promise.withResolvers<void>();
		const adds: string[] = [];
		const git = fakeGit(async (argv) => {
			adds.push(`${argv[2]}:${argv[8]}`);
			if (argv[2] === "/srv/repo-a") await gateA.promise;
		});
		const callA = createBasedWorktree(git, { repo: "/srv/repo-a", worktree: "/srv/repo-a-1", branch: "task/T-1" });
		const callB = createBasedWorktree(git, { repo: "/srv/repo-b", worktree: "/srv/repo-b-1", branch: "task/T-2" });
		expect(await callB).toEqual({ ok: true, value: null });
		expect(adds).toEqual(["/srv/repo-a:/srv/repo-a-1", "/srv/repo-b:/srv/repo-b-1"]);
		gateA.resolve();
		expect(await callA).toEqual({ ok: true, value: null });
	});

	test("a failed worktree add (exit 128) or a throwing git runner does not block later calls", async () => {
		const order: string[] = [];
		const git = fakeGit((argv) => {
			const wt = argv[8] ?? "";
			order.push(wt);
			if (wt.endsWith("-fail")) return { code: 128, stdout: "fatal: lock failed", timedOut: false };
			if (wt.endsWith("-throw")) throw new Error("git spawn boom");
			return undefined;
		});
		const failCall = createBasedWorktree(git, { repo: "/srv/repo-err", worktree: "/srv/wt-fail", branch: "task/T-1" });
		const throwCall = createBasedWorktree(git, {
			repo: "/srv/repo-err",
			worktree: "/srv/wt-throw",
			branch: "task/T-2",
		});
		const okCall = createBasedWorktree(git, { repo: "/srv/repo-err", worktree: "/srv/wt-ok", branch: "task/T-3" });
		expect(await failCall).toEqual({ ok: false, error: "git worktree add failed: fatal: lock failed" });
		await expect(throwCall).rejects.toThrow("git spawn boom");
		expect(await okCall).toEqual({ ok: true, value: null });
		expect(order).toEqual(["/srv/wt-fail", "/srv/wt-throw", "/srv/wt-ok"]);
	});

	test("trailing-slash variants share one queue, run 3-in-a-row, and clean up the key once idle", async () => {
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const adds: string[] = [];
		const git = fakeGit(async (argv) => {
			const idx = adds.length;
			adds.push(argv[8] ?? "");
			if (idx < gates.length) await gates[idx]?.promise;
		});
		const c1 = createBasedWorktree(git, { repo: "/srv/repo-slash", worktree: "/srv/wt-1", branch: "task/T-1" });
		const c2 = createBasedWorktree(git, { repo: "/srv/repo-slash/", worktree: "/srv/wt-2", branch: "task/T-2" });
		const c3 = createBasedWorktree(git, { repo: "/srv/repo-slash///", worktree: "/srv/wt-3", branch: "task/T-3" });
		await flush();
		expect(adds).toEqual(["/srv/wt-1"]);
		gates[0]?.resolve();
		await flush();
		expect(adds).toEqual(["/srv/wt-1", "/srv/wt-2"]);
		gates[1]?.resolve();
		await flush();
		expect(adds).toEqual(["/srv/wt-1", "/srv/wt-2", "/srv/wt-3"]);
		gates[2]?.resolve();
		expect(await Promise.all([c1, c2, c3])).toEqual([
			{ ok: true, value: null },
			{ ok: true, value: null },
			{ ok: true, value: null },
		]);
		// After all queued calls finish, a fresh call proceeds immediately without waiting.
		const fourth = await createBasedWorktree(git, {
			repo: "/srv/repo-slash",
			worktree: "/srv/wt-4",
			branch: "task/T-4",
		});
		expect(fourth).toEqual({ ok: true, value: null });
		expect(adds).toEqual(["/srv/wt-1", "/srv/wt-2", "/srv/wt-3", "/srv/wt-4"]);
	});

	test("unsafe branch/base validation rejects before queuing behind an active call", async () => {
		const gate = Promise.withResolvers<void>();
		const git = fakeGit(() => gate.promise);
		const active = createBasedWorktree(git, { repo: "/srv/repo-val", worktree: "/srv/wt-1", branch: "task/T-1" });
		await flush();
		await expect(
			createBasedWorktree(git, { repo: "/srv/repo-val", worktree: "/srv/wt-bad", branch: "task/../bad" }),
		).rejects.toThrow("unsafe branch");
		gate.resolve();
		expect(await active).toEqual({ ok: true, value: null });
	});
});

/** `liveCheckoutRefusal` over canned git answers: the origin URL, the `receive.denyCurrentBranch` value, whether the origin is bare, its checked-out HEAD (`detached` for one), and its `origin/HEAD` branch. Defaults keep the old tests' live-checkout-on-main shape. */
const gitFor =
	(
		url: string | undefined,
		deny: string | undefined,
		opts: { head?: string; bare?: boolean; originHead?: string } = {},
	) =>
	async (args: string[]) => {
		if (args.includes("get-url"))
			return url === undefined
				? { code: 1, stdout: "", stderr: "error: No such remote 'origin'" }
				: { code: 0, stdout: `${url}\n`, stderr: "" };
		if (args.includes("receive.denyCurrentBranch"))
			return deny === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${deny}\n`, stderr: "" };
		if (args.includes("--is-bare-repository"))
			return { code: 0, stdout: `${opts.bare === true ? "true" : "false"}\n`, stderr: "" };
		if (args.includes("refs/remotes/origin/HEAD"))
			return opts.originHead === undefined
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `origin/${opts.originHead}\n`, stderr: "" };
		if (args.includes("symbolic-ref") && args[args.length - 1] === "HEAD") {
			const head = opts.head ?? "refs/heads/main";
			return head === "detached" || head === "unreadable"
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `${head}\n`, stderr: "" };
		}
		if (args.includes("rev-parse") && args[args.length - 1] === "HEAD")
			return opts.head === "detached"
				? { code: 0, stdout: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", stderr: "" }
				: { code: 1, stdout: "", stderr: "" };
		throw new Error(`unexpected git call: ${args.join(" ")}`);
	};

describe("liveCheckoutRefusal", () => {
	test("no origin: nothing to refuse", async () => {
		expect(await liveCheckoutRefusal(gitFor(undefined, undefined), "/repo")).toBeUndefined();
	});

	test("a remote URL: nothing to refuse", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/acme/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("git@github.com:acme/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
	});

	test("a remote URL without a .git ending: nothing to refuse (a plain clone URL is not a local checkout)", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/acme/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("ssh://git@github.com/acme/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
	});

	test("an scp-like remote without a .git ending: refused, as the task landing refuses it", async () => {
		expect(await liveCheckoutRefusal(gitFor("git@github.com:acme/jabbu-pocket", undefined), "/repo")).toContain(
			"비베어",
		);
	});

	test("a local path with no permissive receive config: nothing to refuse (a bare repository, or the default refuse)", async () => {
		for (const deny of [undefined, "", "refuse"]) {
			expect(await liveCheckoutRefusal(gitFor("/tmp/bare-repo", deny), "/repo")).toBeUndefined();
		}
	});

	test("a local path with ignore or updateInstead: refused, naming the value", async () => {
		for (const deny of ["ignore", "updateInstead"]) {
			const reason = await liveCheckoutRefusal(gitFor("/tmp/live-repo", deny), "/repo");
			expect(reason).toContain("비베어");
			expect(reason).toContain(deny);
		}
	});

	test("a file:// URL to a live checkout with ignore: refused", async () => {
		expect(await liveCheckoutRefusal(gitFor("file:///tmp/live-repo", "ignore"), "/repo")).toContain("비베어");
	});

	test("a file://localhost/ URL is stripped to the local path: refused", async () => {
		const reason = await liveCheckoutRefusal(gitFor("file://localhost/tmp/live-repo", "ignore"), "/repo", "main");
		expect(reason).toContain("비베어");
		expect(reason).toContain("ignore");
	});

	test("a checkout on another branch is not refused: pushing the base branch cannot move it", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/other" }), "/repo", "main"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/other", originHead: "main" }),
				"/repo",
			),
		).toBeUndefined();
	});

	test("a detached HEAD is not refused: no branch is checked out to move", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "detached" }), "/repo", "main"),
		).toBeUndefined();
	});

	test("a bare repository with a permissive config is not refused: it has no checkout", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/bare-repo", "ignore", { bare: true }), "/repo", "main"),
		).toBeUndefined();
	});

	test("the base branch comes from origin/HEAD when the caller does not pass one", async () => {
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/main", originHead: "main" }),
				"/repo",
			),
		).toContain("비베어");
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/main", originHead: "other" }),
				"/repo",
			),
		).toBeUndefined();
	});

	test("an unreadable HEAD in a non-bare repository stays refused", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "unreadable" }), "/repo", "main"),
		).toContain("비베어");
	});
});

describe("gitRunner ends a call at its limits", () => {
	const tempDir = useTempDirs();
	const repos: string[] = [];

	/**
	 * Resolves with "settled"/"rejected", or "hung" when `promise` is still pending after `ms`. Real time on purpose: the
	 * bound is the acceptance itself (real git and its external program in their own process group), and a hang must
	 * fail the test instead of stalling it; nothing waits on it when the awaited signal comes first.
	 */
	const within = async (promise: Promise<unknown>, ms: number): Promise<string> => {
		const deadline = Promise.withResolvers<string>();
		// sleep-ok: the race only bounds a hang; the awaited call settles first when the limit works.
		const timer = setTimeout(() => deadline.resolve("hung"), ms);
		try {
			return await Promise.race([
				promise.then(
					() => "settled",
					() => "rejected",
				),
				deadline.promise,
			]);
		} finally {
			clearTimeout(timer);
		}
	};

	test("its timeout ends the whole process group, a grandchild holding the pipe included (qa-d M-3)", async () => {
		const root = tempDir("jabbu-extdiff-");
		const repo = makeRepo(repos);
		commitIn(repo, "f.txt");
		const held = join(root, "held");
		const ext = join(root, "ext.sh");
		writeFileSync(ext, `#!/bin/sh\nexec 3>'${held}'\nexec sleep 120\n`);
		chmodSync(ext, 0o755);
		git(repo, "config", "diff.external", ext);
		execFileSync("mkfifo", [held]);
		// `cat` sees end of file only when the last writer (the external program) is gone.
		const reader = Bun.spawn(["cat", held], { stdout: "ignore", stderr: "ignore" });
		try {
			expect(await within(gitRunner(1_000)(["-C", repo, "diff", "HEAD~1", "HEAD"]), 3_000)).toBe("rejected");
			expect(await within(reader.exited, 3_000)).toBe("settled");
		} finally {
			reader.kill("SIGKILL");
		}
	});

	test("stderr is capped like stdout: a clone's progress rejects with GitOutputCapError", async () => {
		// Clone progress goes to stderr while stdout stays empty, so only the stderr cap can trip.
		// `--no-local` forces the transport path: a plain local clone hardlinks and stays quiet.
		const dst = join(tempDir("jabbu-stderrcap-"), "dst");
		await expect(
			gitRunner(10_000, 100)(["clone", "--progress", "--no-local", makeRepo(repos), dst]),
		).rejects.toBeInstanceOf(GitOutputCapError);
	});
});
