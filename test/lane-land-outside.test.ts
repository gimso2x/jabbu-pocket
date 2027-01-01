import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import { laneLandBlockers } from "../src/lanes/land";
import { LAND_PROBE_BACKSTOP_MS } from "../src/lanes/land-outside";
import { resetRunMeta } from "../src/lanes/proof-card-guard";
import { appendFollowups } from "../src/lanes/scope";
import { defaultGit, type GitResult, type GitRunner } from "../src/lanes/verify";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL } from "./helpers/bot-home";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { CHECK_A, cardPosts, countingLand, requireLane } from "./helpers/lane-fixtures-a";
import { LANE_START, type LaneHarness, type LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";

describe("lane-land", () => {
	const {
		home,
		repos,
		harness,
		ownerLand,
		tick,
		baseOf,
		headOf,
		repoWithOrigin,
		claim,
		closeLane,
		originHarness,
		plainHarness,
		removeByHand,
		mergeBaseInto,
		followupLines,
		shownNow,
		rootUpdates,
	} = useLandWorld();

	describe("a not-done lane merged into the base branch outside the lane", () => {
		/** Starts the lane `outside` on `repo`, with one check on `a.txt` (which its claims here never add). */
		async function startOutside(h: LaneHarness, repo: string) {
			const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
			await h.settle();
			return started;
		}

		/** The lane's claim of `commit`, which fails its check: the reply says not-done; the lane row is returned. */
		async function claimNotDone(
			h: LaneHarness,
			started: { name: string; originKey: string; cwd: string },
			commit: string,
			summary = "b.txt",
		): Promise<LaneRow> {
			expect(await claim(h, started, summary, commit)).toContain("[not-done]");
			return requireLane(h, started.name);
		}

		/** A harness over `extra` and a worktree lane whose claim of `b.txt` failed its check: not-done with the real claim sha. */
		async function notDoneLane(repo = makeRepo(repos), extra: LaneHarnessExtra = {}) {
			const h = harness(extra);
			const base = baseOf(repo);
			const started = await startOutside(h, repo);
			const sha = commitIn(started.cwd, "b.txt");
			const lane = await claimNotDone(h, started, sha);
			expect(lane.status).toBe("not-done");
			return { repo, h, lane, sha, base };
		}

		/** A lane whose claim is two commits on a detached HEAD, plus a further detached commit after the claim: an
		 * outside squash of the detached tip takes the extra commit too, so the squashed tree is not the claim's tree
		 * and neither the cherry line nor the single-tree probe can see the claim in it. */
		async function detachedMultiClaim(repo: string) {
			const h = harness();
			const base = baseOf(repo);
			const started = await startOutside(h, repo);
			git(started.cwd, "checkout", "-q", "--detach", "HEAD");
			commitIn(started.cwd, "b.txt");
			const sha = commitIn(started.cwd, "c.txt");
			const lane = await claimNotDone(h, started, sha, "b.txt c.txt");
			expect(lane.status).toBe("not-done");
			const tip = commitIn(started.cwd, "d.txt");
			return { h, lane, sha, tip, base };
		}

		function expectLandedOutside(h: LaneHarness, lane: LaneRow, sha: string): void {
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("landed");
			expect(row.meta.land?.cleanup).toBeUndefined();
			expect(row.meta.sha).toBe(sha);
			expect(row.history.at(-1)).toMatchObject({
				event: "landed",
				sha,
				detail: `레인 밖에서 머지됨 · claim ${sha.slice(0, 12)}`,
			});
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).toBe("");
			expect(rootUpdates(h.transport, lane).at(-1)).toBe("✅ outside");
		}

		async function tickLandedOutside(h: LaneHarness, lane: LaneRow, sha: string): Promise<void> {
			await tick(h);
			expectLandedOutside(h, lane, sha);
		}

		function expectUntouched(h: LaneHarness, lane: LaneRow, status: LaneRow["status"]): void {
			const row = requireLane(h, lane.name);
			expect(row.status).toBe(status);
			expect(row.meta.land).toBeUndefined();
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		}

		async function tickUntouched(h: LaneHarness, lane: LaneRow, status: LaneRow["status"]): Promise<void> {
			await tick(h);
			expectUntouched(h, lane, status);
		}

		test("the verdict hands the lane's base branch to verify", async () => {
			const repo = makeRepo(repos);
			const seen: (string | undefined)[] = [];
			const h = harness({
				verify: async (_evidence, _cwd, _baseSha, baseBranch) => {
					seen.push(baseBranch);
					return { ok: false, reasons: ["x"] };
				},
			});
			const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL });
			await h.settle();
			await claim(h, started, "s");
			expect(seen).toEqual([baseOf(repo)]);
		});

		test("(A) fast-forward merge of the claim: the next tick closes it landed, worktree and branch gone", async () => {
			const { repo, bare, base } = repoWithOrigin();
			const { h, lane, sha } = await notDoneLane(repo);
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			await tickLandedOutside(h, lane, sha);
			// origin was not pushed to: nothing recorded as pushed, and nothing pushed by the core.
			expect(requireLane(h, lane.name).meta.land?.pushed).toBeUndefined();
			expect(headOf(bare, `refs/heads/${base}`)).not.toBe(sha);
		});

		test("(r55 F2) a turn that starts after stopWhenIdle leaves the worktree: landed, cleanup recorded", async () => {
			const { repo, bare, base } = repoWithOrigin();
			let busyCalls = 0;
			const { h, lane, sha } = await notDoneLane(repo, {
				// The first two reads (the entry and re-read guards) see an idle lane; the read after `stopWhenIdle`
				// sees the turn that started meanwhile.
				laneBusy: () => {
					busyCalls += 1;
					return busyCalls > 2;
				},
			});
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			busyCalls = 0;
			await tick(h);
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("landed");
			expect(row.meta.land?.cleanup).toContain(lane.meta.branch ?? "");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
			expect(headOf(bare, `refs/heads/${base}`)).not.toBe(sha);
			expect(h.logs.some((line) => line.includes("lane_external_land_deferred"))).toBe(true);
		});

		/** Loose objects in the repo: every full external-land probe mints one (`squashedIn`'s probe commit). */
		function looseObjects(repo: string): number {
			const objects = join(repo, ".git", "objects");
			let count = 0;
			for (const entry of readdirSync(objects, { withFileTypes: true })) {
				if (!entry.isDirectory() || entry.name === "pack" || entry.name === "info") continue;
				count += readdirSync(join(objects, entry.name)).length;
			}
			return count;
		}

		test("r55 opt F1: a tick with unchanged tips does not re-probe; the backstop re-probes", async () => {
			const { repo } = repoWithOrigin();
			const { h, lane } = await notDoneLane(repo);
			const before = looseObjects(repo);
			await tick(h);
			const afterFirst = looseObjects(repo);
			expect(afterFirst).toBeGreaterThan(before);
			expect(requireLane(h, lane.name).status).toBe("not-done");
			await tick(h);
			expect(looseObjects(repo)).toBe(afterFirst);
			h.advance(LAND_PROBE_BACKSTOP_MS + 1);
			await tick(h);
			expect(looseObjects(repo)).toBeGreaterThan(afterFirst);
			expect(requireLane(h, lane.name).status).toBe("not-done");
		});

		test("(r55 F4) a claim made on a detached HEAD and merged outside: the next tick closes it landed", async () => {
			const { repo, bare, base, h } = originHarness();
			const started = await startOutside(h, repo);
			// The lane commits on a detached HEAD: the claim is in no branch reflog.
			git(started.cwd, "checkout", "-q", "--detach", "HEAD");
			const sha = commitIn(started.cwd, "b.txt");
			const lane = await claimNotDone(h, started, sha);
			expect(lane.status).toBe("not-done");
			git(repo, "merge", "-q", "--ff-only", sha);
			await tickLandedOutside(h, lane, sha);
			expect(headOf(bare, `refs/heads/${base}`)).not.toBe(sha);
		});

		test("r33 F2: the claim is a merge commit (the base merged into the branch): the outside merge still closes it landed", async () => {
			const { repo, h } = originHarness();
			const started = await startOutside(h, repo);
			commitIn(started.cwd, "b.txt");
			// The base moves ahead, so merging it into the branch is a real merge commit, not a no-op.
			// The lane merges the base branch into its own branch and claims the merge commit.
			const sha = mergeBaseInto(started.cwd, repo);
			const lane = await claimNotDone(h, started, sha);
			expect(lane.meta.claim?.commit).toBe(sha);
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			await tickLandedOutside(h, lane, sha);
		});

		test("(A) qa-ae B3: a `HEAD` claim that failed its check is settled landed after an outside merge, and the claim holds the resolved sha", async () => {
			const { repo, h } = plainHarness();
			const started = await startOutside(h, repo);
			const sha = commitIn(started.cwd, "b.txt");
			const lane = await claimNotDone(h, started, "HEAD");
			expect(lane.meta.claim?.commit).toBe(sha);
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			await tickLandedOutside(h, lane, sha);
		});

		test("(A) qa-ae B3: a lane that claims `HEAD` again after `!reopen` is settled landed too; meta.sha is cleared by the reopen as before", async () => {
			const { repo, h } = plainHarness();
			const { lane: closed } = await closeLane(h, repo, { title: "outside" });
			expect(requireLane(h, closed.name).meta.sha).toBeDefined();
			h.manager.onOwnerMessage(requireLane(h, closed.name), "!reopen 하나만 더");
			await h.settle();
			const reopened = requireLane(h, closed.name);
			expect(reopened.status).toBe("working");
			expect(reopened.meta.sha).toBeUndefined();
			const sha = commitIn(reopened.cwd, "b.txt");
			git(reopened.cwd, "rm", "-q", "a.txt");
			git(reopened.cwd, "commit", "-q", "-m", "drop a.txt");
			const head = headOf(reopened.cwd);
			const lane = await claimNotDone(h, reopened, "HEAD");
			expect(lane.meta.sha).toBeUndefined();
			expect(lane.meta.claim?.commit).toBe(head);
			expect(head).not.toBe(sha);
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			await tickLandedOutside(h, lane, head);
		});

		test("(A) the claim rebased with the same patch onto a moved base branch: closed landed; origin having it is recorded as pushed", async () => {
			const { repo, base } = repoWithOrigin();
			const { h, lane, sha } = await notDoneLane(repo);
			commitIn(repo, "c.txt");
			git(repo, "cherry-pick", sha);
			expect(headOf(repo)).not.toBe(sha);
			git(repo, "push", "-q", "origin", base);
			git(repo, "fetch", "-q", "origin");
			await tickLandedOutside(h, lane, sha);
			expect(requireLane(h, lane.name).meta.land?.pushed).toBe(`origin/${base}`);
		});

		test("(B) 11-12: the branch rebased with the claim's patch changed, then its tip fast-forward merged: closed landed", async () => {
			const { repo, h, lane, sha, base } = await notDoneLane();
			const worktree = lane.meta.worktree ?? "";
			commitIn(repo, "c.txt");
			// Another session rebases the lane branch, resolving it into a different patch, and commits on top.
			git(worktree, "rebase", "-q", base);
			writeFileSync(join(worktree, "b.txt"), "b.txt resolved\n");
			git(worktree, "commit", "-q", "-a", "--amend", "--no-edit");
			const tip = commitIn(worktree, "d.txt");
			expect(git(repo, "cherry", base, sha)).toStartWith("+ ");
			git(repo, "merge", "-q", "--ff-only", tip);
			await tickLandedOutside(h, lane, sha);
		});

		test("(B) the branch reset away from the claim, then other work merged: not landed, the lane stays", async () => {
			const { repo, h, lane, base } = await notDoneLane();
			const worktree = lane.meta.worktree ?? "";
			// The branch is reset to the base and a different commit, made on the branch, is merged instead: the tip
			// touches only c.txt, so it cannot stand in for the claim (b.txt).
			git(worktree, "reset", "-q", "--hard", base);
			const tip = commitIn(worktree, "c.txt");
			git(repo, "merge", "-q", "--ff-only", tip);
			await tickUntouched(h, lane, "not-done");
		});

		/** A PR squash merge of `ref` into the base branch checked out in `repo`: one new commit, no lane commit in it. */
		const squashMerge = (repo: string, ref: string): void => {
			git(repo, "merge", "-q", "--squash", ref);
			git(repo, "commit", "-q", "-m", "squashed (#1)");
		};

		test("(S) the base merged into the branch after the claim, then the branch squash-merged: closed landed", async () => {
			const { repo, base } = repoWithOrigin();
			const { h, lane, sha } = await notDoneLane(repo);
			const worktree = lane.meta.worktree ?? "";
			commitIn(repo, "c.txt");
			git(worktree, "merge", "-q", "--no-edit", base);
			commitIn(worktree, "d.txt");
			squashMerge(repo, lane.meta.branch ?? "");
			expect(git(repo, "cherry", base, sha)).toStartWith("+ ");
			git(repo, "push", "-q", "origin", base);
			git(repo, "fetch", "-q", "origin");
			await tickLandedOutside(h, lane, sha);
			expect(requireLane(h, lane.name).meta.land?.pushed).toBe(`origin/${base}`);
		});

		test("(S) a merge-commit claim squash-merged, then the worktree and branch removed by hand: closed landed", async () => {
			const { repo, h } = originHarness();
			const started = await startOutside(h, repo);
			commitIn(started.cwd, "b.txt");
			// The claim is the merge of the base: `git cherry` skips merges, so only the squash probe can find it.
			const sha = mergeBaseInto(started.cwd, repo);
			await claim(h, started, "b.txt", sha);
			const lane = requireLane(h, started.name);
			expect(lane.status).toBe("not-done");
			squashMerge(repo, lane.meta.branch ?? "");
			removeByHand(repo, lane);
			await tickLandedOutside(h, lane, sha);
		});

		test("(S) only the claim squash-merged while the branch has a later commit: the lane stays", async () => {
			const { repo, h, lane, sha } = await notDoneLane();
			commitIn(lane.meta.worktree ?? "", "d.txt");
			squashMerge(repo, sha);
			await tickUntouched(h, lane, "not-done");
		});

		test("(r55 F3) a merge-commit claim cherry-picked to the base, then the worktree and branch removed by hand: closed landed", async () => {
			const { repo, h } = originHarness();
			const started = await startOutside(h, repo);
			const b1 = commitIn(started.cwd, "b.txt");
			const b2 = commitIn(started.cwd, "d.txt");
			// The claim is the merge of the base: `git cherry` skips merges, and the squash probe needs one commit
			// carrying the merge's whole patch (b.txt + d.txt) — only the merge probe finds it.
			const sha = mergeBaseInto(started.cwd, repo);
			await claim(h, started, "b.txt d.txt", sha);
			const lane = requireLane(h, started.name);
			expect(lane.status).toBe("not-done");
			git(repo, "cherry-pick", b1);
			git(repo, "cherry-pick", b2);
			removeByHand(repo, lane);
			await tickLandedOutside(h, lane, sha);
		});

		test("(r57 F3) a detached-HEAD claim of two commits squash-merged with a later commit: the next tick closes it landed", async () => {
			const { repo, base } = repoWithOrigin();
			const { h, lane, sha, tip } = await detachedMultiClaim(repo);
			expect(git(repo, "cherry", base, sha)).toContain("+ ");
			squashMerge(repo, tip);
			git(repo, "push", "-q", "origin", base);
			git(repo, "fetch", "-q", "origin");
			await tickLandedOutside(h, lane, sha);
			expect(requireLane(h, lane.name).meta.land?.pushed).toBe(`origin/${base}`);
		});

		test("(r57 F3) the base moved ahead before the detached multi-commit squash: still closed landed", async () => {
			const { repo } = repoWithOrigin();
			const { h, lane, sha, tip } = await detachedMultiClaim(repo);
			// The base moves with unrelated work first: the squash's patch-id differs from the claim's, but the content is the same.
			commitIn(repo, "unrelated.txt");
			squashMerge(repo, tip);
			await tickLandedOutside(h, lane, sha);
		});

		test("(r57 F3) a detached multi-commit squash, then the worktree and branch removed by hand: closed landed, not discarded", async () => {
			const { repo } = repoWithOrigin();
			const { h, lane, sha, tip } = await detachedMultiClaim(repo);
			squashMerge(repo, tip);
			removeByHand(repo, lane);
			await tickLandedOutside(h, lane, sha);
		});

		test("(r55 F3) a merge-commit claim amended with a change that never reached the base: the lane stays", async () => {
			const { repo, h } = plainHarness();
			const started = await startOutside(h, repo);
			const b1 = commitIn(started.cwd, "b.txt");
			mergeBaseInto(started.cwd, repo);
			// The merge is amended with a change of its own (e.txt): only the merge commit carries it, yet the
			// reflog still says the claim was made on the branch (`commit (amend):`).
			writeFileSync(join(started.cwd, "e.txt"), "e\n");
			git(started.cwd, "add", "--", "e.txt");
			git(started.cwd, "commit", "-q", "--amend", "--no-edit");
			const sha = headOf(started.cwd);
			const lane = await claimNotDone(h, started, sha);
			// The branch commit reaches the base by cherry-pick, but the merge's own change (e.txt) does not: the
			// cherry test passes vacuously (no `+` line), and only the merge probe can tell the lane is not landed.
			git(repo, "cherry-pick", b1);
			expect(git(repo, "cherry", baseOf(repo), sha)).not.toContain("+ ");
			await tickUntouched(h, lane, "not-done");
		});

		test("(r57 F3) a co-squashed commit rewrote a claim file: the lane stays, the content check vetoes", async () => {
			const repo = makeRepo(repos);
			const { h, lane, tip } = await detachedMultiClaim(repo);
			git(repo, "merge", "-q", "--squash", tip);
			writeFileSync(join(repo, "b.txt"), "rewritten by the squash\n");
			git(repo, "add", "--", "b.txt");
			git(repo, "commit", "-q", "-m", "squashed (#1)");
			await tickUntouched(h, lane, "not-done");
		});

		test("(r55 F3) a clean merge-commit claim cherry-picked to the base: closed landed", async () => {
			const { repo, h } = plainHarness();
			const started = await startOutside(h, repo);
			const b1 = commitIn(started.cwd, "b.txt");
			const b2 = commitIn(started.cwd, "d.txt");
			const sha = mergeBaseInto(started.cwd, repo);
			const lane = await claimNotDone(h, started, sha, "b.txt d.txt");
			// The merge itself adds nothing beyond the base: its patch is the base's own commit, so it is landed.
			git(repo, "cherry-pick", b1);
			git(repo, "cherry-pick", b2);
			await tickLandedOutside(h, lane, sha);
		});

		test("(A) fast-forward merge of the claim: the Outcome card is refreshed and the leftovers reach followups.jsonl", async () => {
			const { repo, h } = originHarness();
			const started = await startOutside(h, repo);
			const sha = commitIn(started.cwd, "b.txt");
			const text = await h.manager.claimDone(started.originKey, {
				repo: started.cwd,
				commit: sha,
				summary: "b.txt",
				leftovers: [{ text: "문서 정리", blocking: false }],
			});
			await h.settle();
			expect(text).toContain("[not-done]");
			const lane = requireLane(h, started.name);
			expect(lane.meta.leftovers).toHaveLength(1);
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			await tickLandedOutside(h, lane, sha);
			// The close had no Outcome card (not-done never posts one): the landed close posts the result card.
			const cardTs = requireLane(h, lane.name).meta.land?.cardTs;
			expect(cardTs).toBeDefined();
			expect(shownNow(h.transport, cardTs ?? "").text).toContain("✅ 머지 완료");
			const lines = followupLines();
			expect(lines).toHaveLength(1);
			expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ laneId: lane.meta.laneId, sha, text: "문서 정리" });
			expect(h.transport.posts().some((post) => post.content === "후속 1건을 장부에 남김")).toBe(true);
		});

		const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

		/** A not-done lane whose repository ignores `ignored`, its branch then fast-forward merged outside. */
		async function mergedWithIgnored(ignored: string[], extra: LaneHarnessExtra = {}) {
			const repo = makeRepo(repos);
			writeFileSync(join(repo, ".git", "info", "exclude"), `${ignored.join("\n")}\n`);
			const lanes = join(home.dir, "lanes");
			const made = await notDoneLane(repo, { lanesDir: lanes, ...extra });
			git(repo, "merge", "-q", "--ff-only", made.lane.meta.branch ?? "");
			return { ...made, lanes, worktree: made.lane.meta.worktree ?? "" };
		}

		/** The lane is landed, its worktree and branch are left, and `land.cleanup` is returned. */
		function expectLandedKept(h: LaneHarness, lane: LaneRow): string {
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("landed");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
			return row.meta.land?.cleanup ?? "";
		}

		test("an ignored `.env` keeps the worktree and branch: evidence preserved, one reason naming the file", async () => {
			const { h, lane, lanes, worktree } = await mergedWithIgnored([".env"]);
			writeFileSync(join(worktree, ".env"), "LOCAL=1\n");
			const content = readFileSync(join(worktree, "b.txt"), "utf8");
			h.store.patchLane(lane.name, undefined, { evidence: [{ file: "b.txt", sha256: sha256(content) }] });
			await tick(h);
			await tick(h);
			const cleanup = expectLandedKept(h, lane);
			expect(cleanup).toStartWith("git이 무시하는 파일 1건(.env)");
			expect(cleanup.split(".env")).toHaveLength(2);
			expect(cleanup).not.toContain("정리 실패");
			expect(readFileSync(join(worktree, ".env"), "utf8")).toBe("LOCAL=1\n");
			expect(readFileSync(join(lanes, lane.name, "artifacts", sha256(content)), "utf8")).toBe(content);
		});

		test.each([
			["late.txt", "미커밋 변경 1건"],
			[".env", "git이 무시하는 파일 1건(.env)"],
		])("`%s` written while the child stops keeps the worktree and branch", async (file, told) => {
			let worktree = "";
			const made = await mergedWithIgnored([".env"], {
				stopWhenIdle: async () => {
					if (worktree !== "") writeFileSync(join(worktree, file), "late\n");
				},
			});
			worktree = made.worktree;
			await tick(made.h);
			await tick(made.h);
			expect(expectLandedKept(made.h, made.lane)).toStartWith(told);
			expect(readFileSync(join(worktree, file), "utf8")).toBe("late\n");
		});

		test("a lone ignored `PROGRESS.md` is archived, then the worktree and branch go", async () => {
			const { h, lane, sha, lanes, worktree } = await mergedWithIgnored(["/PROGRESS.md"]);
			writeFileSync(join(worktree, "PROGRESS.md"), "진행 기록\n");
			await tickLandedOutside(h, lane, sha);
			expect(readFileSync(join(lanes, lane.name, "artifacts", sha256("진행 기록\n")), "utf8")).toBe("진행 기록\n");
		});

		test("only harness state is ignored: the worktree and branch go", async () => {
			const { h, lane, sha, worktree } = await mergedWithIgnored(["/doc/boulder.json"]);
			mkdirSync(join(worktree, "doc"), { recursive: true });
			writeFileSync(join(worktree, "doc", "boulder.json"), "{}\n");
			await tickLandedOutside(h, lane, sha);
		});

		const exits = async (): Promise<GitResult> => ({ code: 128, stdout: "", stderr: "fatal: index broken\n" });
		const rejects = async (): Promise<GitResult> => {
			throw new Error("fatal: index broken");
		};
		test.each([
			["the change listing exits non-zero", "status", exits, "git status 실패"],
			["the change listing rejects", "status", rejects, "git status 실패"],
			["the ignored-file listing exits non-zero", "--directory", exits, "git ls-files 실패"],
			["the ignored-file listing rejects", "--directory", rejects, "git ls-files 실패"],
		])("%s: nothing is removed", async (_what, asked, broken, told) => {
			const { h, lane, worktree } = await mergedWithIgnored([".env"], {
				landGit: (args) => (args.includes(asked) ? broken() : defaultGit(args)),
			});
			await tick(h);
			const cleanup = expectLandedKept(h, lane);
			expect(cleanup).toContain(told);
			expect(cleanup).toContain("fatal: index broken");
			expect(existsSync(worktree)).toBe(true);
		});

		test("a `PROGRESS.md` that cannot be archived keeps the worktree and branch, with the reason", async () => {
			const { h, lane, worktree } = await mergedWithIgnored(["/PROGRESS.md"]);
			symlinkSync("a.txt", join(worktree, "PROGRESS.md"));
			await tick(h);
			const cleanup = expectLandedKept(h, lane);
			expect(cleanup).toContain("git이 무시하는 파일 1건(PROGRESS.md)");
			expect(cleanup).toContain("보관 실패: ");
		});

		test("a turn that starts during the ignored-file check leaves the worktree", async () => {
			let busy = false;
			const { h, lane } = await mergedWithIgnored([".env"], {
				laneBusy: () => busy,
				landGit: (args) => {
					if (args.includes("ls-files")) busy = true;
					return defaultGit(args);
				},
			});
			await tick(h);
			expect(expectLandedKept(h, lane)).toContain(lane.meta.branch ?? "");
			expect(h.logs.some((line) => line.includes("lane_external_land_deferred"))).toBe(true);
		});

		test("working and paused lanes, and a not-done lane without a claim, stay as they are", async () => {
			const { repo, h, lane } = await notDoneLane();
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			h.store.transitionLane(lane.name, "working", { event: "x" });
			await tickUntouched(h, lane, "working");
			h.store.transitionLane(lane.name, "paused", { event: "x" }, { pausedFrom: "not-done" });
			await tickUntouched(h, lane, "paused");
			h.store.transitionLane(lane.name, "done-claimed", { event: "x" });
			h.store.transitionLane(lane.name, "not-done", { event: "x" }, { claim: undefined });
			await tickUntouched(h, lane, "not-done");
		});

		test("reset --hard to the base branch after the refused claim: stays not-done", async () => {
			const { repo, h, lane, base } = await notDoneLane();
			commitIn(repo, "c.txt");
			git(lane.meta.worktree ?? "", "reset", "-q", "--hard", base);
			await tickUntouched(h, lane, "not-done");
		});

		test("a dirty worktree, then a running turn, keep the lane; once clean and idle it closes", async () => {
			const repo = makeRepo(repos);
			let busy = false;
			const { h, lane, sha } = await notDoneLane(repo, { laneBusy: () => busy });
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			const scratchFile = join(lane.meta.worktree ?? "", "scratch.txt");
			writeFileSync(scratchFile, "x\n");
			await tickUntouched(h, lane, "not-done");
			rmSync(scratchFile);
			busy = true;
			await tickUntouched(h, lane, "not-done");
			busy = false;
			await tickLandedOutside(h, lane, sha);
		});

		test("a commit after the claim that the base branch lacks keeps the lane", async () => {
			const { repo, h, lane } = await notDoneLane();
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			commitIn(lane.meta.worktree ?? "", "e.txt");
			await tickUntouched(h, lane, "not-done");
		});

		test("a git call that fails changes nothing and logs lane_external_land_check_failed", async () => {
			const { repo, h, lane } = await notDoneLane();
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			h.store.patchLane(lane.name, undefined, { baseBranch: "no-such-branch" });
			await tickUntouched(h, lane, "not-done");
			expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(true);
		});

		test("a lane whose worktree and branch were removed by hand closes as discarded; only the worktree gone keeps it", async () => {
			const { repo, h, lane } = await notDoneLane();
			rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
			await tick(h);
			expect(requireLane(h, lane.name).status).toBe("not-done");
			git(repo, "worktree", "prune");
			git(repo, "branch", "-D", lane.meta.branch ?? "");
			await tick(h);
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("discarded");
			expect(row.history.at(-1)?.event).toBe("discarded");
			expect(h.logs.some((line) => line.includes("lane_tree_gone"))).toBe(true);
			expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		});

		test("a lane merged outside and then cleaned by hand closes as landed, not discarded", async () => {
			const { repo, h, lane, sha } = await notDoneLane();
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			removeByHand(repo, lane);
			await tickLandedOutside(h, lane, sha);
		});

		test("r57 F1: only the branch removed by hand after an outside merge: the next tick still closes it landed", async () => {
			const { repo, h, lane, sha } = await notDoneLane();
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			// Detached HEAD: the claim commit, no branch checked out anywhere, so the owner can delete the branch.
			git(lane.meta.worktree ?? "", "checkout", "-q", "--detach", "HEAD");
			git(repo, "branch", "-D", lane.meta.branch ?? "");
			await tickLandedOutside(h, lane, sha);
			expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		});

		test("r57 F1: worktree gone and the claim squash-merged in several commits: the next tick closes it landed", async () => {
			const { repo, h } = plainHarness();
			const base = baseOf(repo);
			const started = await startOutside(h, repo);
			commitIn(started.cwd, "b.txt");
			const sha = commitIn(started.cwd, "c.txt");
			const lane = await claimNotDone(h, started, "HEAD", "b+c");
			expect(lane.status).toBe("not-done");
			// A squash merge of two commits: no single-commit cherry line catches it, only the squash probe does.
			git(repo, "merge", "-q", "--squash", lane.meta.branch ?? "");
			git(repo, "commit", "-q", "-m", "squash b+c");
			expect(baseOf(repo)).toBe(base);
			rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
			git(repo, "worktree", "prune");
			await tickLandedOutside(h, lane, sha);
			expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		});

		test("r57 F2: a failing wiki note after the landed patch still removes the worktree and records a retry note", async () => {
			const { repo, h, lane, sha } = await notDoneLane(undefined, {
				wikiNotes: {
					laneDraft: async () => undefined,
					laneDropDraft: () => undefined,
					laneLanded: async () => {
						throw new Error("wiki down");
					},
				},
			});
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			await tick(h);
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("landed");
			expect(row.meta.land?.cleanup).toContain("정리 재시도 필요");
			expect(row.meta.sha).toBe(sha);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).toBe("");
			expect(h.logs.some((line) => line.includes("lane_external_land_settle_failed"))).toBe(true);
		});

		test("r57 F4: a reopen→reclaim→reclose during the probe keeps the new close, no stale landed patch", async () => {
			const { repo, h, lane, sha } = await notDoneLane();
			git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
			// A closed lane whose landing is still pending: the probe may find the old claim landed.
			h.store.transitionLane(lane.name, "closed", { event: "closed" }, { land: { state: "pending", attempts: 0 } });
			const originalGetLane = h.store.getLane.bind(h.store);
			let probeReads = 0;
			let interleaved = false;
			let sha2 = "";
			h.store.getLane = ((name: string) => {
				const row = originalGetLane(name);
				if (
					!interleaved &&
					name === lane.name &&
					new Error().stack?.includes("closeIfLandedOutside") === true &&
					++probeReads === 2
				) {
					interleaved = true;
					const current = originalGetLane(name);
					if (current === undefined) return row;
					// The owner cycle inside the probe window: reopen, new work, claim and close again.
					h.store.transitionLane(
						name,
						"working",
						{ event: "reopened" },
						{ ...resetRunMeta(current.meta, LANE_START), land: undefined, baseSha: current.meta.sha },
					);
					sha2 = commitIn(current.meta.worktree ?? "", "d.txt");
					h.store.transitionLane(
						name,
						"done-claimed",
						{ event: "claim" },
						{
							sha: sha2,
							claim: { repo: current.meta.worktree ?? "", commit: sha2, summary: "d.txt", claimedAt: LANE_START },
						},
					);
					h.store.transitionLane(name, "closed", { event: "closed" }, { land: { state: "pending", attempts: 0 } });
					return originalGetLane(name);
				}
				return row;
			}) as typeof h.store.getLane;
			try {
				await tick(h);
			} finally {
				h.store.getLane = originalGetLane;
			}
			expect(interleaved).toBe(true);
			expect(sha2).not.toBe(sha);
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("pending");
			expect(row.meta.sha).toBe(sha2);
			expect(row.history.at(-1)?.event).toBe("closed");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
			expect(h.logs.some((line) => line.includes("lane_landed_outside"))).toBe(false);
		});
	});

	describe("lane scope and leftovers", () => {
		const CHECK_IN = 'src/lanes/in.ts가 있다 [check: command ["test","-f","src/lanes/in.ts"]]';

		/** Writes `files` (repository-relative, directories made) in `dir` and commits them; returns the new HEAD. */
		function commitPaths(dir: string, files: string[]): string {
			for (const file of files) {
				mkdirSync(dirname(join(dir, file)), { recursive: true });
				writeFileSync(join(dir, file), `${file}\n`);
			}
			git(dir, "add", "--", ...files);
			git(dir, "commit", "-q", "-m", `add ${files.length} files`);
			return headOf(dir);
		}

		/** Starts a lane (risk L2, one check on `src/lanes/in.ts`), commits `files` and claims; the claim's reply is returned. */
		async function scopedLane(
			h: LaneHarness,
			repo: string,
			over: { scope?: string[]; files: string[]; leftovers?: unknown },
		): Promise<{ lane: LaneRow; sha: string; reply: string }> {
			const started = await h.manager.start({
				title: "scope",
				cwd: repo,
				channel: CHANNEL,
				acceptance: [CHECK_IN],
				risk: "L2",
				...(over.scope === undefined ? {} : { scope: over.scope }),
			});
			await h.settle();
			const sha = commitPaths(started.cwd, over.files);
			const reply = await h.manager.claimDone(started.originKey, {
				repo: started.cwd,
				commit: "HEAD",
				summary: "범위 작업",
				...(over.leftovers === undefined ? {} : { leftovers: over.leftovers }),
			});
			await h.settle();
			return { lane: requireLane(h, started.name), sha, reply };
		}

		test("AC-1·AC-7: a file outside `src/lanes/**` is recorded, holds the auto-merge and is named on the card; no scope, no reason", async () => {
			const { repo } = repoWithOrigin();
			const counted = countingLand();
			const policy = { repos: [repo], maxRisk: "L2" as const };
			const h = harness({ land: counted.land, autoLandPolicy: () => policy });
			const { lane, reply } = await scopedLane(h, repo, {
				scope: ["src/lanes/**"],
				files: ["src/lanes/in.ts", "src/tasks/x.ts"],
			});
			expect(reply).toContain("검증 통과");
			expect(lane.meta.scopeViolations).toEqual(["src/tasks/x.ts"]);
			expect(lane.meta.scopeError).toBeUndefined();
			expect(laneLandBlockers(lane, policy, true, false)).toEqual(["범위 밖 파일 1개"]);
			expect(counted.calls).toHaveLength(0);
			const card = cardPosts(h.transport, lane)[0];
			expect(card?.content).toContain("자동 머지 안 함: 범위 밖 파일 1개");
			expect(card?.content).toContain("⚠️ 범위 밖 파일 1개: src/tasks/x.ts");
			expect(buildLaneOutcomeCard(lane, { kind: "ask" }).fields).toContainEqual({ label: "범위 밖", value: "1개" });

			// The same change without a scope: no scope reason, and it merges.
			const other = repoWithOrigin();
			const unscoped = await scopedLane(h, other.repo, { files: ["src/lanes/in.ts", "src/tasks/x.ts"] });
			expect(unscoped.lane.meta.scopeViolations).toBeUndefined();
			expect(laneLandBlockers(unscoped.lane, { ...policy, repos: [other.repo] }, true, false)).toEqual([]);
		});

		test("AC-2·AC-7: seven files outside are all kept; the card names the first five and counts the rest", async () => {
			const { repo, h } = originHarness();
			const outside = Array.from({ length: 7 }, (_, i) => `src/tasks/x${i}.ts`);
			const { lane } = await scopedLane(h, repo, { scope: ["src/lanes/**"], files: ["src/lanes/in.ts", ...outside] });
			expect(lane.meta.scopeViolations?.slice().sort()).toEqual(outside);
			expect(laneLandBlockers(lane, { repos: [repo], maxRisk: "L2" }, true, false)).toEqual(["범위 밖 파일 7개"]);
			const text = buildLaneOutcomeCard(lane, { kind: "ask" }).text;
			const line = text.split("\n").find((entry) => entry.startsWith("⚠️ 범위 밖 파일 7개: ")) ?? "";
			expect(line.endsWith(" 외 2개")).toBe(true);
			expect(line.split(", ")).toHaveLength(5);
		});

		test("AC-3: the changed-file list cannot be read: `범위 검사 실패(…)` holds the merge", async () => {
			const { repo } = repoWithOrigin();
			const failing: GitRunner = async (args) =>
				args.includes("--name-only") ? { code: 128, stdout: "", stderr: "fatal: bad object\n" } : defaultGit(args);
			const counted = countingLand();
			const policy = { repos: [repo], maxRisk: "L2" as const };
			const h = harness({ land: counted.land, autoLandPolicy: () => policy, changesGit: failing });
			const { lane } = await scopedLane(h, repo, { scope: ["src/lanes/**"], files: ["src/lanes/in.ts"] });
			expect(lane.status).toBe("closed");
			expect(lane.meta.scopeViolations).toBeUndefined();
			const blockers = laneLandBlockers(lane, policy, true, false);
			expect(blockers).toHaveLength(1);
			expect(blockers[0]).toStartWith("범위 검사 실패(");
			expect(blockers[0]).toContain("fatal: bad object");
			expect(counted.calls).toHaveLength(0);
			expect(cardPosts(h.transport, lane)[0]?.content).toContain("⚠️ 범위 검사 실패: ");
		});

		test("AC-4·AC-7: a blocking leftover holds the merge; non-blocking ones do not, and the card counts them", async () => {
			const { repo } = repoWithOrigin();
			const counted = countingLand();
			const policy = { repos: [repo], maxRisk: "L2" as const };
			const h = harness({ land: counted.land, autoLandPolicy: () => policy });
			const { lane } = await scopedLane(h, repo, {
				files: ["src/lanes/in.ts"],
				leftovers: [
					{ text: "마이그레이션 먼저", blocking: true },
					{ text: "문서 정리", blocking: false },
				],
			});
			expect(laneLandBlockers(lane, policy, true, false)).toEqual(["막는 남은 일 1개"]);
			expect(counted.calls).toHaveLength(0);
			const card = cardPosts(h.transport, lane)[0]?.content ?? "";
			expect(card).toContain("자동 머지 안 함: 막는 남은 일 1개");
			expect(card).toContain("남은 일 2개(막는 것 1개)");
			const nonBlocking = { ...lane, meta: { ...lane.meta, leftovers: [{ text: "문서 정리", blocking: false }] } };
			expect(laneLandBlockers(nonBlocking, policy, true, false)).toEqual([]);
			// A malformed list records no claim at all.
			const other = repoWithOrigin();
			const bad = await scopedLane(h, other.repo, { files: ["src/lanes/in.ts"], leftovers: [{ text: "x" }] });
			expect(bad.reply).toContain("claim not recorded");
			expect(bad.lane.status).toBe("working");
		});

		test("AC-5: a landing writes the non-blocking leftovers to followups.jsonl once; landing again adds no line", async () => {
			const { repo, bare, base } = repoWithOrigin();
			const counted = countingLand();
			const h = harness({
				land: counted.land,
				autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
			});
			const { lane, sha } = await scopedLane(h, repo, {
				files: ["src/lanes/in.ts"],
				leftovers: [
					{ text: "문서 정리", blocking: false },
					{ text: "로그 문구 다듬기", blocking: false },
				],
			});
			expect(counted.calls).toHaveLength(1);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			const landed = requireLane(h, lane.name);
			expect(landed.meta.land?.state).toBe("landed");
			const lines = followupLines();
			expect(lines).toHaveLength(2);
			expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
				laneId: lane.meta.laneId,
				title: "scope",
				repo,
				sha,
				text: "문서 정리",
			});
			expect(h.transport.posts().some((post) => post.content === "후속 2건을 장부에 남김")).toBe(true);

			// Landing again: the request is refused, and the ledger itself never takes the same lane, commit and text twice.
			await ownerLand(h, lane.name);
			expect(appendFollowups(join(home.dir, "followups.jsonl"), landed, 0)).toBe(0);
			expect(followupLines()).toHaveLength(2);
		});

		test("AC-6: `!reopen` drops the scope result and leftovers, and the new claim records its own", async () => {
			const { repo, h } = originHarness();
			const { lane } = await scopedLane(h, repo, {
				scope: ["src/lanes/**"],
				files: ["src/lanes/in.ts", "src/tasks/x.ts"],
				leftovers: [{ text: "테스트 보강", blocking: true }],
			});
			expect(lane.meta.scopeViolations).toEqual(["src/tasks/x.ts"]);
			expect(lane.meta.leftovers).toHaveLength(1);
			h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 범위 밖 파일 빼");
			await h.settle();
			const reopened = requireLane(h, lane.name);
			expect(reopened.status).toBe("working");
			expect(reopened.meta.scopeViolations).toBeUndefined();
			expect(reopened.meta.leftovers).toBeUndefined();
			expect(reopened.meta.scope).toEqual(["src/lanes/**"]);

			git(reopened.cwd, "rm", "-q", "src/tasks/x.ts");
			git(reopened.cwd, "commit", "-q", "-m", "범위 밖 파일 제거");
			expect(
				await h.manager.claimDone(reopened.originKey, { repo: reopened.cwd, commit: "HEAD", summary: "범위 정리" }),
			).toContain("검증 통과");
			await h.settle();
			const reclaimed = requireLane(h, lane.name);
			expect(reclaimed.status).toBe("closed");
			expect(reclaimed.meta.scopeViolations).toBeUndefined();
			expect(reclaimed.meta.scopeError).toBeUndefined();
			expect(reclaimed.meta.leftovers).toBeUndefined();
		});
	});
});
