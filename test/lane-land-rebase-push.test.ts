import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LandLane } from "../src/lanes/land";
import { defaultGit } from "../src/lanes/verify";
import { OWNER } from "./helpers/bot-home";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { cardPosts, countingLand, realLander, requireLane } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";
import { within } from "./helpers/within";

describe("lane-land", () => {
	const {
		NO_CHECK,
		repos,
		tempDir,
		harness,
		ownerLand,
		tick,
		baseOf,
		headOf,
		repoWithOrigin,
		recordingGit,
		countingOps,
		claim,
		closeLane,
		closedLane,
		startLandLane,
		autoLandHarness,
		originHarness,
		identityGit,
		isRebase,
		hidingRebaseGit,
		gatedRebase,
		killedAfter,
		pushTheirs,
		mergedNotPushed,
		mergeBaseInto,
		shownNow,
		mergeId,
		discardId,
		rootUpdates,
		conflictIn,
		expectRestored,
		expectSteered,
	} = useLandWorld();

	describe("landLane: ff merge, push, cleanup (AC-1)", () => {
		test("a closed ff-able lane: the checked-out base branch moves by `merge --ff-only`, preSha is recorded, the worktree and lane branch are gone, state landed", async () => {
			const rec = recordingGit();
			const { repo, bare, base, h, lane, sha } = await closedLane({ land: realLander(rec.git) });
			const before = headOf(repo);
			expect(lane.meta.land).toMatchObject({ state: "pending", attempts: 0 });
			expect(rootUpdates(h.transport, lane).at(-1)).toBe("🔍 land");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);

			expect((await ownerLand(h, lane.name)).handled).toBe(true);
			const landed = requireLane(h, lane.name);
			expect(landed.status).toBe("closed");
			expect(landed.meta.land).toMatchObject({ state: "landed", preSha: before, pushed: `origin/${base}` });
			expect(rec.count("merge", "--ff-only", sha)).toBe(1);
			expect(rec.count("update-ref")).toBe(0);
			// The live checkout followed the merge: HEAD is the claim and the file is in the working tree.
			expect(headOf(repo)).toBe(sha);
			expect(baseOf(repo)).toBe(base);
			expect(existsSync(join(repo, "a.txt"))).toBe(true);
			expect(git(repo, "status", "--porcelain")).toBe("");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
			expect(rootUpdates(h.transport, lane).at(-1)).toBe("✅ land");
		});
	});

	describe("landLane: the live checkout is left alone or refuses (AC-2)", () => {
		test("another branch is checked out: only the base ref moves by `update-ref`; HEAD, index and working tree are untouched", async () => {
			const rec = recordingGit();
			const { repo, bare, base, h, lane, sha } = await closedLane({ land: realLander(rec.git) });
			const before = headOf(repo);
			git(repo, "checkout", "-q", "-b", "other");
			writeFileSync(join(repo, "wip.txt"), "wip\n");
			const statusBefore = git(repo, "status", "--porcelain");

			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", preSha: before });
			expect(headOf(repo, `refs/heads/${base}`)).toBe(sha);
			expect(baseOf(repo)).toBe("other");
			expect(headOf(repo)).toBe(before);
			expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
			expect(existsSync(join(repo, "a.txt"))).toBe(false);
			expect(rec.count("update-ref", `refs/heads/${base}`, sha, before)).toBe(1);
			expect(rec.count("merge", "--ff-only")).toBe(0);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		});

		test("the checked-out base branch is dirty: nothing changes, state blocked with the reason, the card keeps its buttons", async () => {
			const { repo, bare, base, h, lane } = await closedLane();
			const before = headOf(repo);
			writeFileSync(join(repo, "README.md"), "edited by somebody\n");

			await ownerLand(h, lane.name);
			const blocked = requireLane(h, lane.name);
			expect(blocked.meta.land?.state).toBe("blocked");
			expect(blocked.meta.land?.reason).toContain("README.md");
			expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			expect(git(repo, "status", "--porcelain")).toContain("README.md");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
			const card = shownNow(h.transport, blocked.meta.land?.cardTs ?? "");
			expect(card.text).toContain("README.md");
			expect(card.components).toContain(mergeId(lane));
			expect(card.components).toContain(discardId(lane));

			// The owner cleans the checkout and asks again: a blocked lane lands.
			git(repo, "checkout", "-q", "--", "README.md");
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		});
	});

	describe("landLane: the base branch moved ahead (AC-3)", () => {
		test("not ff-able: base and remote unchanged; the core rebases the lane and runs the checks again; the second refusal is blocked", async () => {
			const ops = countingOps();
			const { repo, bare, base, h, lane, sha } = await closedLane({ hostOps: ops.ops });
			expect(ops.checks()).toBe(1);
			const ahead = commitIn(repo, "elsewhere.txt");
			const remoteBefore = headOf(bare, `refs/heads/${base}`);

			expect((await ownerLand(h, lane.name)).text).toContain("코어가");
			const rebased = headOf(lane.cwd);
			expect(rebased).not.toBe(sha);
			expect(headOf(lane.cwd, "HEAD~1")).toBe(ahead);
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(ops.checks()).toBe(2);
			const reclaimed = requireLane(h, lane.name);
			expect(reclaimed.status).toBe("closed");
			expect(reclaimed.meta.sha).toBe(rebased);
			expect(reclaimed.meta.claim?.summary).toBe(
				`a.txt 추가 (코어 rebase ${sha.slice(0, 12)}→${rebased.slice(0, 12)})`,
			);
			expect(reclaimed.meta.land).toMatchObject({ state: "pending", attempts: 1 });
			expect(reclaimed.history.find((entry) => entry.event === "core_rebased")?.detail).toBe(
				`${sha.slice(0, 12)}→${rebased.slice(0, 12)}`,
			);
			// The owner's request does not land by itself: the base and the remote wait for the next 머지.
			expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(remoteBefore);

			// The base moved again before this landing: the second refusal goes to the owner instead of the core or the lane.
			const aheadAgain = commitIn(repo, "elsewhere-2.txt");
			await ownerLand(h, lane.name);
			const blocked = requireLane(h, lane.name);
			expect(blocked.status).toBe("closed");
			expect(blocked.meta.land).toMatchObject({ state: "blocked", attempts: 2 });
			expect(headOf(lane.cwd)).toBe(rebased);
			expect(headOf(repo, `refs/heads/${base}`)).toBe(aheadAgain);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(remoteBefore);
			expect(h.steers(lane.originKey)).toHaveLength(0);
			const told = blocked.history.filter((entry) => entry.event === "land_blocked");
			const warned = h.logs.filter((line) => line.includes("lane_land_blocked"));

			// The same claim sha blocking again is the same block: the card and the reply still tell, history and log don't.
			await ownerLand(h, lane.name);
			const again = requireLane(h, lane.name);
			expect(again.meta.land).toMatchObject({ state: "blocked", attempts: 3 });
			expect(again.history.filter((entry) => entry.event === "land_blocked")).toEqual(told);
			expect(h.logs.filter((line) => line.includes("lane_land_blocked"))).toEqual(warned);
			expect(told).toHaveLength(1);
		});

		test("frozen: the owner's not-ff landing stays closed until the unfreeze, the core does not rebase and nothing is steered (qa50b M-2)", async () => {
			let frozen = false;
			const { repo, h, lane, sha } = await closedLane({
				frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
			});
			commitIn(repo, "elsewhere.txt");
			frozen = true;
			const outcome = await ownerLand(h, lane.name);
			const held = requireLane(h, lane.name);
			expect(held.status).toBe("closed");
			expect(held.meta.land).toMatchObject({ state: "pending", requestedBy: "owner" });
			expect(held.history.some((entry) => entry.event === "core_rebased")).toBe(false);
			expect(headOf(lane.cwd)).toBe(sha);
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(h.logs.some((line) => line.includes("event=lane_land_rework_held_frozen"))).toBe(true);
			expect(outcome.text).toContain("동결");
			// The first check after the unfreeze goes on where it stopped: the core rebases the lane and judges it again.
			frozen = false;
			await tick(h);
			expect(requireLane(h, lane.name).history.filter((entry) => entry.event === "core_rebased")).toHaveLength(1);
			expect(h.steers(lane.originKey)).toHaveLength(0);
		});
	});

	describe("the core rebases a not-ff lane first", () => {
		test("AC-1: no conflict under an auto-merge policy: no rebase prompt, the core-rebased commit is judged with its checks again, closed and merged", async () => {
			const ops = countingOps();
			const { repo, bare, base, counted, h } = autoLandHarness({ hostOps: ops.ops });
			const started = await startLandLane(h, repo, { title: "core rebase" });
			const sha = commitIn(started.cwd, "a.txt");
			// Another landing moved the base branch while this lane worked.
			const ahead = commitIn(repo, "elsewhere.txt");
			expect(await claim(h, started, "a.txt 추가")).toContain("검증 통과");

			const landed = requireLane(h, started.name);
			expect(h.steers(started.originKey)).toHaveLength(0);
			expect(counted.calls).toHaveLength(2);
			expect(ops.checks()).toBe(2);
			expect(landed.status).toBe("closed");
			expect(landed.meta.land).toMatchObject({ state: "landed", attempts: 1, pushed: `origin/${base}` });
			const rebased = landed.meta.sha ?? "";
			expect(rebased).not.toBe(sha);
			expect(counted.calls[1]?.sha).toBe(rebased);
			expect(headOf(repo, `refs/heads/${base}`)).toBe(rebased);
			expect(headOf(repo, `${rebased}~1`)).toBe(ahead);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(rebased);
			expect(existsSync(join(repo, "a.txt"))).toBe(true);
			expect(existsSync(join(repo, "elsewhere.txt"))).toBe(true);
			expect(landed.history.map((entry) => entry.event)).toEqual(
				expect.arrayContaining(["land_not_ff", "core_rebased", "claim", "closed", "landed"]),
			);
			expect(h.logs.some((line) => line.includes("event=lane_core_rebased"))).toBe(true);
		});

		test("AC-2: a conflict: the worktree is back at the claim (clean, no rebase in progress) and the lane gets the rebase prompt", async () => {
			const { repo, base, h, lane, sha } = await closedLane();
			const ahead = conflictIn(repo);

			const outcome = await ownerLand(h, lane.name);
			expectRestored(lane, sha);
			expectSteered(h, lane, base);
			expect(outcome.text).toContain("코어 rebase 안 함: 충돌");
			expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		});

		test("AC-2b: a rebase steer that never lands tells the thread, fixes the card and leaves the lane working (r41 F1)", async () => {
			const { repo, base, h, lane, sha } = await closedLane({
				routeFails: (record) => record.platformMessageId.includes(":rebase:"),
			});
			// The tick announces the Outcome card; the owner's landing then has one to fix on a failed steer.
			await tick(h);
			const cardTs = requireLane(h, lane.name).meta.land?.cardTs;
			expect(cardTs).toBeString();
			const ahead = conflictIn(repo);

			const outcome = await ownerLand(h, lane.name);
			expectRestored(lane, sha);
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(requireLane(h, lane.name).status).toBe("working");
			expect(outcome.text).toContain("코어 rebase 안 함: 충돌");
			expect(outcome.text).toContain("rebase 안내를 레인에 보내지 못했습니다");
			expect(outcome.text).toContain("이 스레드에 직접 rebase를 지시하세요");
			const warnings = h.transport
				.posts()
				.filter((post) => (post.content ?? "").includes("rebase 안내를 레인에 보내지 못했습니다"));
			expect(warnings).toHaveLength(1);
			// The card no longer asserts a rebase the lane was never told to do (the land record itself is
			// reset by the trip back to working, so the ts was captured before the landing).
			if (cardTs !== undefined) {
				expect(shownNow(h.transport, cardTs).text).toContain("rebase 안내를 레인에 보내지 못했습니다");
				expect(shownNow(h.transport, cardTs).text).not.toContain("rebase하고 있습니다");
			}
			expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
			expect(h.logs.some((line) => line.includes("lane_land_rebase_send_failed"))).toBe(true);
		});

		test("AC-3: the lane's turn started before the rebase: the core leaves the worktree alone and prompts the lane", async () => {
			let busy = false;
			const real = realLander();
			const { repo, base, h, lane, sha } = await closedLane({
				laneBusy: () => busy,
				// The landing ran idle; a message starts a lane turn right as it returns not-ff.
				land: async (request, hooks) => {
					const result = await real(request, hooks);
					busy = true;
					return result;
				},
			});
			commitIn(repo, "elsewhere.txt");

			const outcome = await ownerLand(h, lane.name);
			expectRestored(lane, sha);
			expectSteered(h, lane, base);
			expect(outcome.text).toContain("레인 턴 진행 중");
		});

		test("AC-3: a detached HEAD in the lane worktree: the core does not rebase and prompts the lane", async () => {
			const { repo, base, h, lane, sha } = await closedLane();
			const worktree = lane.meta.worktree ?? "";
			git(worktree, "checkout", "-q", "--detach");
			commitIn(repo, "elsewhere.txt");

			const outcome = await ownerLand(h, lane.name);
			expect(headOf(worktree)).toBe(sha);
			expect(headOf(repo, `refs/heads/${lane.meta.branch}`)).toBe(sha);
			expect(() => git(worktree, "symbolic-ref", "-q", "HEAD")).toThrow();
			expectSteered(h, lane, base);
			expect(outcome.text).toContain("detached HEAD");
		});

		test("AC-4: every lane commit is already in the base branch: the worktree is reset to oldSha and the lane is prompted", async () => {
			const { repo, base, h, lane, sha } = await closedLane();
			// The same patch reached the base branch as another commit: a rebase drops the lane's commit.
			commitIn(repo, "elsewhere.txt");
			git(repo, "cherry-pick", sha);
			const ahead = headOf(repo);

			const outcome = await ownerLand(h, lane.name);
			expectRestored(lane, sha);
			expectSteered(h, lane, base);
			expect(outcome.text).toContain("빈 rebase");
			expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		});

		test("AC-4: an empty rebase with a hidden edit: the reset is skipped, the edit survives, and the lane is prompted", async () => {
			let worktree = "";
			const { repo, base, h, lane, sha } = await closedLane({ rebaseGit: hidingRebaseGit(() => worktree) });
			worktree = lane.meta.worktree ?? "";
			// The same patch reached the base branch as another commit: a rebase drops the lane's commit.
			commitIn(repo, "elsewhere.txt");
			git(repo, "cherry-pick", sha);
			const ahead = headOf(repo);

			const outcome = await ownerLand(h, lane.name);
			expect(outcome.text).toContain("빈 rebase");
			expect(outcome.text).toContain("reset --hard를 건너뜀");
			expect(outcome.text).not.toContain("되돌리기 실패");
			// The branch stays at the rebased tip (the base tip), not oldSha; the hidden edit is intact.
			expect(headOf(worktree)).toBe(ahead);
			expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("hidden edit\n");
			expect(git(worktree, "ls-files", "-v", "a.txt")).toMatch(/^h /);
			expect(git(worktree, "status", "--porcelain")).toBe("");
			expectSteered(h, lane, base);
			expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		});

		test("AC-4b: the rebase call throws (git timed out): the lane is prompted and isCoreRebasing is cleared", async () => {
			const { repo, base, h, lane, sha } = await closedLane({
				rebaseGit: (args) => (isRebase(args) ? Promise.reject(new Error("git timed out")) : defaultGit(args)),
			});
			commitIn(repo, "elsewhere.txt");

			const outcome = await ownerLand(h, lane.name);
			expectRestored(lane, sha);
			expectSteered(h, lane, base);
			expect(outcome.text).toContain("git 오류");
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		});

		test("AC-4b: the rebase stops on a conflict, then throws, and the abort throws: the lane is still prompted and the card warns", async () => {
			const { repo, base, h, lane } = await closedLane({
				rebaseGit: async (args) => {
					if (args.includes("--abort")) throw new Error("git spawn failed");
					if (!args.includes("rebase")) return defaultGit(args);
					await identityGit(args);
					throw new Error("git timed out");
				},
			});
			conflictIn(repo);

			const outcome = await ownerLand(h, lane.name);
			expectSteered(h, lane, base);
			expect(outcome.text).toContain("되돌리기 실패");
			expect(h.logs.some((line) => line.includes("event=lane_core_rebase_abort_failed"))).toBe(true);
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		});

		test("AC-4b: the rebase refuses over a hidden edit and the abort has nothing to abort: no false abort warning", async () => {
			let worktree = "";
			const { repo, base, h, lane, sha } = await closedLane({ rebaseGit: hidingRebaseGit(() => worktree) });
			worktree = lane.meta.worktree ?? "";
			// The base branch touches the same file, so the rebase refuses before it starts.
			conflictIn(repo);

			const outcome = await ownerLand(h, lane.name);
			expect(outcome.text).toContain("충돌");
			expect(outcome.text).not.toContain("되돌리기 실패");
			expect(h.logs.some((line) => line.includes("event=lane_core_rebase_abort_failed"))).toBe(false);
			// The worktree is back at the claim with the hidden edit intact; nothing is mid-rebase.
			expect(headOf(worktree)).toBe(sha);
			expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("hidden edit\n");
			expect(git(worktree, "ls-files", "-v", "a.txt")).toMatch(/^h /);
			expectSteered(h, lane, base);
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		});

		test("AC-4c: while the core rebases the origin is held (a message stays pending); after it, not held and the message is dispatched", async () => {
			const { entered, gate, rebaseGit } = gatedRebase();
			const { repo, h, lane } = await closedLane({ rebaseGit });
			commitIn(repo, "elsewhere.txt");

			const landing = h.manager.requestLand(lane.name, "owner");
			await within(entered.promise, 10_000, "the core rebase");
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(true);
			const text = "rebase 중에 보낸 오너 메시지";
			await h.route({
				platformMessageId: "owner-during-rebase",
				originKey: lane.originKey,
				ownerVerified: true,
				text,
				threadRef: lane.threadRef,
			});
			const delivered = () => h.drivers.get(lane.originKey)?.calls.some((call) => call.includes(text)) ?? false;
			expect(delivered()).toBe(false);
			expect(h.store.listInbound({ originKey: lane.originKey, state: "pending" }).map((row) => row.textRef)).toContain(
				text,
			);

			gate.resolve();
			expect((await landing).text).toContain("코어가");
			await h.settle();
			expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
			expect(delivered()).toBe(true);
		});
	});

	describe("landLane: push policy, refusal, serial landings, resume (AC-4)", () => {
		test("an auto-merge in taskAutoLand.repos pushes; the same lane outside repos is not merged and not pushed", async () => {
			const inside = repoWithOrigin();
			const outside = repoWithOrigin();
			const counted = countingLand();
			const h = harness({
				land: counted.land,
				autoLandPolicy: () => ({ repos: [inside.repo], maxRisk: "L2" }),
			});
			const a = await closeLane(h, inside.repo, { title: "inside" });
			expect(requireLane(h, a.lane.name).meta.land?.state).toBe("landed");
			expect(headOf(inside.bare, `refs/heads/${inside.base}`)).toBe(a.sha);
			expect(counted.calls).toHaveLength(1);
			expect(counted.calls[0]?.push).toBe(true);

			const before = headOf(outside.bare, `refs/heads/${outside.base}`);
			const b = await closeLane(h, outside.repo, { title: "outside" });
			expect(requireLane(h, b.lane.name).meta.land?.state).toBe("pending");
			expect(counted.calls).toHaveLength(1);
			expect(headOf(outside.repo, `refs/heads/${outside.base}`)).toBe(before);
			expect(headOf(outside.bare, `refs/heads/${outside.base}`)).toBe(before);
		});

		test("an owner-requested landing outside repos pushes once and the card names origin/<baseBranch>", async () => {
			const elsewhere = makeRepo(repos);
			const rec = recordingGit();
			const { bare, base, h, lane, sha } = await closedLane({
				land: realLander(rec.git),
				autoLandPolicy: () => ({ repos: [elsewhere], maxRisk: "L2" }),
			});
			expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
			expect(rec.count("push")).toBe(0);

			await ownerLand(h, lane.name);
			const landed = requireLane(h, lane.name);
			expect(landed.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
			expect(rec.count("push")).toBe(1);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(shownNow(h.transport, landed.meta.land?.cardTs ?? "").text).toContain(`origin/${base}`);
		});

		test("a push to a live checkout origin with a permissive receive config: refused before the merge, nothing moves", async () => {
			const repo = makeRepo(repos);
			const live = makeRepo(repos);
			const base = baseOf(repo);
			// `live` is a checked-out repository, not a bare one. This VM's git wrapper strips `receive.denyCurrentBranch`
			// from a repo's config on any git run, so the permissive value is stubbed at the read instead of set for real.
			git(repo, "remote", "add", "origin", live);
			const rec = recordingGit(async (args, run) =>
				args.includes("receive.denyCurrentBranch") ? { code: 0, stdout: "ignore\n", stderr: "" } : run(),
			);
			const h = harness({
				land: realLander(rec.git),
				autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
			});
			const { lane } = await closeLane(h, repo);
			const beforeLocal = headOf(repo, `refs/heads/${base}`);
			const beforeLive = headOf(live, `refs/heads/${base}`);

			// The auto-merge at the claim is refused before anything merges.
			expect(requireLane(h, lane.name).meta.land?.state).toBe("blocked");
			expect(requireLane(h, lane.name).meta.land?.reason).toContain("비베어");
			expect(headOf(repo, `refs/heads/${base}`)).toBe(beforeLocal);
			expect(headOf(live, `refs/heads/${base}`)).toBe(beforeLive);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		});

		test("a refused push: merged locally, state merged-not-pushed with the reason, the remote unchanged", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			// Somebody else pushed to origin meanwhile: this push is not a fast-forward there.
			const { theirs } = pushTheirs(bare, base);

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("merged-not-pushed");
			expect(after.meta.land?.reason).toBeTruthy();
			expect(headOf(repo)).toBe(sha);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(theirs);
			const last = shownNow(h.transport, cardPosts(h.transport, lane).at(-1)?.id ?? "");
			expect(last.text).toContain("push");
			expect(last.components).not.toContain(mergeId(lane));
		});

		test("merged-not-pushed, then rebased and pushed by hand: the next tick records it landed and pushed", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			await mergedNotPushed(h, lane, bare, base);

			// Not pushed yet: a tick leaves it as it is.
			await tick(h);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

			git(repo, "pull", "-q", "--rebase", "origin", base);
			expect(headOf(repo)).not.toBe(sha);
			git(repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
			expect(after.meta.land?.reason).toBeUndefined();
			expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
			expect(shownNow(h.transport, after.meta.land?.cardTs ?? "").text).toContain(`origin/${base}`);
		});

		test("merged-not-pushed, then the lane's commits cherry-picked to origin one by one: landed only once the last one is there", async () => {
			const { repo, bare, base, h } = originHarness();
			// A two-commit lane: the claim's parent (a.txt) is the lane's work too.
			const started = await startLandLane(h, repo);
			const parent = commitIn(started.cwd, "a.txt");
			const sha = commitIn(started.cwd, "b.txt");
			expect(await claim(h, started, "a.txt b.txt 추가")).toContain("검증 통과");
			const lane = requireLane(h, started.name);
			// The push is refused: origin moved first.
			await mergedNotPushed(h, lane, bare, base);

			// The claim's patch reaches origin by cherry-pick, its parent (a.txt) does not yet.
			const upstream = join(tempDir("jabbu-lane-land-upstream-"), "wt");
			git(repo, "fetch", "-q", "origin");
			git(repo, "worktree", "add", "-q", upstream, `origin/${base}`);
			git(upstream, "cherry-pick", sha);
			git(upstream, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			git(repo, "fetch", "-q", "origin");
			expect(git(repo, "cherry", `origin/${base}`, sha)).toContain(`- ${sha}`);
			await tick(h);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

			git(upstream, "cherry-pick", parent);
			git(upstream, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			git(repo, "worktree", "remove", "--force", upstream);
			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
			expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		});

		test("merged-not-pushed, then a merge-commit claim cherry-picked to origin: the next tick records it landed", async () => {
			const { repo, bare, base, h } = originHarness();
			const started = await startLandLane(h, repo);
			commitIn(started.cwd, "a.txt");
			// The base moves ahead, so merging it into the branch is a real merge commit: the claim.
			const sha = mergeBaseInto(started.cwd, repo);
			expect(await claim(h, started, "a.txt c.txt")).toContain("검증 통과");
			const lane = requireLane(h, started.name);
			// The push is refused: origin moved first.
			await mergedNotPushed(h, lane, bare, base);

			// The claim's work reaches origin by cherry-pick: the branch commit, then the merge itself (-m 1).
			// `git cherry` never lists the merge commit, so only the merge probe can find it.
			const upstream = join(tempDir("jabbu-lane-land-upstream-"), "wt");
			git(repo, "fetch", "-q", "origin");
			git(repo, "worktree", "add", "-q", upstream, `origin/${base}`);
			git(upstream, "cherry-pick", git(repo, "rev-parse", `${sha}^1`));
			git(upstream, "cherry-pick", "-m", "1", sha);
			git(upstream, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			git(repo, "worktree", "remove", "--force", upstream);
			git(repo, "fetch", "-q", "origin");
			expect(git(repo, "cherry", `origin/${base}`, sha)).not.toContain(`- ${sha}`);
			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
			expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		});

		test("r57 F3: 원격이 이미 클레임보다 앞섰는데 그 tip 오브젝트가 로컬에 없어도, fetch 뒤 push 없이 landed", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			// Somebody else merges the claim to origin and lands one more commit on top; this repository never
			// fetches, so the remote tip's objects are not held locally (`merge-base` would exit 128 on them).
			const other = tempDir("jabbu-lane-land-other-");
			git(other, "clone", "-q", bare, ".");
			git(other, "fetch", "-q", repo, `refs/heads/${lane.meta.branch ?? ""}:refs/remotes/lane-branch`);
			git(other, "merge", "-q", "--ff-only", "lane-branch");
			commitIn(other, "ahead.txt");
			git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			const ahead = headOf(bare, `refs/heads/${base}`);
			expect(ahead).not.toBe(sha);
			// The remote tip's objects are not held locally: `cat-file -e` fails on them.
			expect(() => git(repo, "cat-file", "-e", `${ahead}^{commit}`)).toThrow();

			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
			expect(headOf(repo)).toBe(sha);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(ahead);
		});

		test("r57 F5: 손 push 뒤 fetch 없이도 다음 틱이 merged-not-pushed를 landed로 바꾼다", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			// The push is refused: origin moved first.
			const other = await mergedNotPushed(h, lane, bare, base);

			// The claim's patch reaches origin by cherry-pick from another clone; this repository never fetches,
			// so its tracking ref still points at the old origin tip. (The lane branch is gone — `cleanUp` removed
			// it after the merge — so the claim is fetched through the local main, which the merge moved to it.)
			git(other, "fetch", "-q", repo, "main");
			git(other, "cherry-pick", sha);
			git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			expect(headOf(repo, `refs/remotes/origin/${base}`)).not.toBe(headOf(bare, `refs/heads/${base}`));
			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
			expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		});

		test("commits made on the lane branch after the claim: nothing is merged or removed, state blocked", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			const before = headOf(repo);
			const worktree = lane.meta.worktree ?? "";
			const late = commitIn(worktree, "late.txt");

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("blocked");
			expect(after.meta.land?.reason).toContain(sha.slice(0, 12));
			expect(after.meta.land?.reason).toContain(`${base}는 바뀌지 않았습니다`);
			expect(headOf(repo)).toBe(before);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			// The later commit is still there: the cleanup never ran.
			expect(headOf(worktree)).toBe(late);
			expect(headOf(repo, `refs/heads/${lane.meta.branch}`)).toBe(late);
		});

		test("an auto-merge whose push is refused tells it on a new card; the first card points to it", async () => {
			const { repo, bare, base } = repoWithOrigin();
			const { theirs } = pushTheirs(bare, base);
			const h = harness({ autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }), ownerUserId: OWNER });
			const { lane, sha } = await closeLane(h, repo);

			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("merged-not-pushed");
			expect(headOf(repo)).toBe(sha);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(theirs);
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(2);
			expect(after.meta.land?.cardTs).toBe(cards[1]?.id);
			expect(cards[1]?.content).toContain("push");
			expect(cards[1]?.content).toContain(`<@${OWNER}>`);
			expect(shownNow(h.transport, cards[0]?.id ?? "").text).toContain("새 카드");
			expect(rootUpdates(h.transport, lane).at(-1)).toStartWith("⚠️");
		});

		test("a landing that keeps throwing is retried by the tick and blocked at the third throw", async () => {
			let calls = 0;
			const land: LandLane = () => {
				calls += 1;
				return Promise.reject(new Error("git host unavailable"));
			};
			const { h, lane } = await closedLane({ land });

			expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "owner", errors: 1 });
			await tick(h);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", errors: 2 });
			await tick(h);
			const after = requireLane(h, lane.name);
			expect(calls).toBe(3);
			expect(after.meta.land?.state).toBe("blocked");
			expect(after.meta.land?.reason).toContain("3번");
			expect(after.meta.land?.requestedBy).toBeUndefined();
			// Blocked is the owner's call again: the tick leaves it alone.
			await tick(h);
			expect(calls).toBe(3);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		});

		test("a tick that listed the lane before it was landed does not land it again", async () => {
			let busy = true;
			const { repo, counted, h } = autoLandHarness({ laneBusy: () => busy });
			const { lane } = await closeLane(h, repo);
			// What a slow tick still holds: the lane as it waited for its turn to end.
			const stale = h.store.listLanes();
			expect(stale.find((row) => row.name === lane.name)?.meta.land).toMatchObject({
				state: "pending",
				requestedBy: "auto",
			});
			busy = false;
			await tick(h);
			expect(counted.calls).toHaveLength(1);
			const posts = cardPosts(h.transport, lane).length;

			h.store.listLanes = () => stale;
			await tick(h);
			expect(counted.calls).toHaveLength(1);
			expect(cardPosts(h.transport, lane)).toHaveLength(posts);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		});

		test("two landings on one repository run one after the other", async () => {
			const { repo, base } = repoWithOrigin();
			const rec = recordingGit();
			const h = harness({ land: realLander(rec.git, rec.calls) });
			const a = await closeLane(h, repo, { title: "first", file: "a.txt" });
			const b = await closeLane(h, repo, { title: "second", acceptance: [NO_CHECK], file: "b.txt" });

			await Promise.all([h.manager.requestLand(a.lane.name, "owner"), h.manager.requestLand(b.lane.name, "owner")]);
			await h.settle();
			const mentions = (word: string) => rec.calls.flatMap((args, index) => (args.includes(word) ? [index] : []));
			const [first, second] = [mentions(a.sha), mentions(b.sha)];
			expect(first.length).toBeGreaterThan(1);
			expect(second.length).toBeGreaterThan(0);
			// The first landing was over (its worktree removal is its last step) before the second made its first call.
			const cleanup = rec.calls.findIndex((args) => args[0] === "removeWorktree" && args[1] === a.lane.meta.branch);
			expect(cleanup).toBeGreaterThan(Math.max(...first));
			expect(cleanup).toBeLessThan(Math.min(...second));
			expect(requireLane(h, a.lane.name).meta.land?.state).toBe("landed");
			// The second lane started from the same commit: after the first landed it is no longer ff-able, and the core
			// rebased it onto the first and judged it again.
			const rebased = requireLane(h, b.lane.name);
			expect(rebased.status).toBe("closed");
			expect(rebased.meta.land).toMatchObject({ state: "pending", attempts: 1 });
			expect(headOf(repo, `${rebased.meta.sha}~1`)).toBe(a.sha);
			expect(headOf(repo, `refs/heads/${base}`)).toBe(a.sha);
		});

		test("cut off right after the merge: the next tick finishes without merging or pushing twice (preSha unknown)", async () => {
			const rec = killedAfter("merge", "merge", "--ff-only");
			const { repo, bare, base, h, lane, sha } = await closedLane({ land: realLander(rec.git) });

			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "owner" });
			expect(headOf(repo)).toBe(sha);
			expect(rec.count("push")).toBe(0);

			await tick(h);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", preSha: "unknown" });
			expect(rec.count("merge", "--ff-only")).toBe(1);
			expect(rec.count("push")).toBe(1);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(shownNow(h.transport, requireLane(h, lane.name).meta.land?.cardTs ?? "").text).toContain("reflog");
		});

		test("cut off right after the push: the next tick finishes without a second merge or push", async () => {
			const rec = killedAfter("push", "push");
			const { repo, bare, base, h, lane, sha } = await closedLane({ land: realLander(rec.git) });
			const before = headOf(repo);

			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);

			await tick(h);
			expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", preSha: before });
			expect(rec.count("merge", "--ff-only")).toBe(1);
			expect(rec.count("push")).toBe(1);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		});
	});
});
