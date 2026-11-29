import { describe, expect, test } from "bun:test";
import { createBasedWorktree } from "../src/tasks/base-ref";

const SHA = "c".repeat(40);

const flush = async (turns = 10): Promise<void> => {
	for (let i = 0; i < turns; i++) await Promise.resolve();
};

describe("createBasedWorktree per-repo serialization", () => {
	test("same repo: a concurrent call waits until the active worktree add settles", async () => {
		const gate = Promise.withResolvers<void>();
		const adds: string[] = [];
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				adds.push(argv[8] ?? "");
				if (adds.length === 1) await gate.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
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
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				adds.push(`${argv[2]}:${argv[8]}`);
				if (argv[2] === "/srv/repo-a") await gateA.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const callA = createBasedWorktree(git, { repo: "/srv/repo-a", worktree: "/srv/repo-a-1", branch: "task/T-1" });
		const callB = createBasedWorktree(git, { repo: "/srv/repo-b", worktree: "/srv/repo-b-1", branch: "task/T-2" });
		expect(await callB).toEqual({ ok: true, value: null });
		expect(adds).toEqual(["/srv/repo-a:/srv/repo-a-1", "/srv/repo-b:/srv/repo-b-1"]);
		gateA.resolve();
		expect(await callA).toEqual({ ok: true, value: null });
	});

	test("a failed worktree add (exit 128) or a throwing git runner does not block later calls", async () => {
		const order: string[] = [];
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				const wt = argv[8] ?? "";
				order.push(wt);
				if (wt.endsWith("-fail")) return { code: 128, stdout: "fatal: lock failed", timedOut: false };
				if (wt.endsWith("-throw")) throw new Error("git spawn boom");
			}
			return { code: 0, stdout: "", timedOut: false };
		};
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
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				const idx = adds.length;
				adds.push(argv[8] ?? "");
				if (idx < gates.length) await gates[idx]?.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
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
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") await gate.promise;
			return { code: 0, stdout: "", timedOut: false };
		};
		const active = createBasedWorktree(git, { repo: "/srv/repo-val", worktree: "/srv/wt-1", branch: "task/T-1" });
		await flush();
		await expect(
			createBasedWorktree(git, { repo: "/srv/repo-val", worktree: "/srv/wt-bad", branch: "task/../bad" }),
		).rejects.toThrow("unsafe branch");
		await expect(
			createBasedWorktree(git, {
				repo: "/srv/repo-val",
				worktree: "/srv/wt-bad-base",
				branch: "task/T-2",
				base: "../escape",
			}),
		).rejects.toThrow("unsafe base");
		gate.resolve();
		expect(await active).toEqual({ ok: true, value: null });
	});
});
