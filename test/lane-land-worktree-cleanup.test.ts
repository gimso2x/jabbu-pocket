import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import { createLaneHostOps } from "../src/lanes/host";
import { cleanUp, createLaneLander, type LandHooks, type LandRequest } from "../src/lanes/land";
import { archiveLaneProgress } from "../src/lanes/lane-artifacts";
import type { LaneRemoval } from "../src/lanes/lane-tree";
import { MAX_EVIDENCE_FILE_BYTES } from "../src/lanes/manager-constants";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { createLogger, type Logger } from "../src/log";
import { redact } from "../src/redact";
import type { LaneChanges } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { cardPosts, realLander, requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";

describe("lane-land", () => {
	const {
		home,
		repos,
		tempDir,
		harness,
		ownerLand,
		tick,
		headOf,
		repoWithOrigin,
		claim,
		closeLane,
		closedLane,
		startLandLane,
		originHarness,
		killedAfter,
		shownNow,
		conflictIn,
	} = useLandWorld();

	describe("landLane: the lane worktree is checked before the merge and the cleanup is reported (qa-fixes 1·2)", () => {
		/** A lander over real git whose worktree removal is `remove` (a fake that may leave things behind). */
		const landerWith = (remove: (input: { repo: string; worktree: string; branch: string }) => Promise<void>) =>
			createLaneLander({
				git: defaultGit,
				pushGit: defaultGit,
				removeWorktree: (input) => remove(input).then(() => undefined),
			});

		test("(a) uncommitted changes in the lane worktree after the claim: blocked naming both files; base, origin and worktree untouched", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			const before = headOf(repo);
			const worktree = lane.meta.worktree ?? "";
			writeFileSync(join(worktree, "README.md"), "edited after the claim\n");
			writeFileSync(join(worktree, "late-wip.txt"), "wip\n");

			const outcome = await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("blocked");
			expect(after.meta.land?.reason).toContain("README.md");
			expect(after.meta.land?.reason).toContain("late-wip.txt");
			expect(after.meta.land?.reason).toContain(`${base}는 바뀌지 않았습니다`);
			expect(outcome.text).toContain("late-wip.txt");
			expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			expect(headOf(worktree)).toBe(sha);
			const status = git(worktree, "status", "--porcelain");
			expect(status).toContain("README.md");
			expect(status).toContain("late-wip.txt");
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		});

		test("(a2) changes git status hides (showUntrackedFiles=no, --assume-unchanged) still block the landing and survive (qa-j 112·113)", async () => {
			const { repo } = repoWithOrigin();
			git(repo, "config", "status.showUntrackedFiles", "no");
			const h = harness();
			const { lane } = await closeLane(h, repo);
			const worktree = lane.meta.worktree ?? "";
			writeFileSync(join(worktree, "late-wip.txt"), "wip\n");
			git(worktree, "update-index", "--assume-unchanged", "README.md");
			writeFileSync(join(worktree, "README.md"), "hidden edit\n");
			expect(git(worktree, "status", "--porcelain")).toBe("");

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("blocked");
			expect(after.meta.land?.reason).toContain("late-wip.txt");
			expect(after.meta.land?.reason).toContain("README.md");
			expect(existsSync(join(worktree, "late-wip.txt"))).toBe(true);
		});

		test("(b) a commit on a detached HEAD in the lane worktree: blocked; base unchanged; the worktree and the commit stay", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			const before = headOf(repo);
			const worktree = lane.meta.worktree ?? "";
			git(worktree, "checkout", "-q", "--detach");
			const late = commitIn(worktree, "late.txt");
			// The branch tip is still the claim: only the worktree's HEAD tells.
			expect(headOf(repo, `refs/heads/${lane.meta.branch}`)).toBe(sha);

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("blocked");
			expect(after.meta.land?.reason).toContain(late.slice(0, 12));
			expect(after.meta.land?.reason).toContain(sha.slice(0, 12));
			expect(after.meta.land?.reason).toContain(`${base}는 바뀌지 않았습니다`);
			expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
			expect(existsSync(worktree)).toBe(true);
			expect(headOf(worktree)).toBe(late);
		});

		test("(c) a clean worktree at the claim lands as before: no cleanup note, the card and the reply say it was cleaned up", async () => {
			const { bare, base, h, lane, sha } = await closedLane();

			const outcome = await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(after.meta.land?.cleanup).toBeUndefined();
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(outcome.text).toContain("· worktree 정리");
			expect(outcome.text).not.toContain("⚠️");
			expect(shownNow(h.transport, after.meta.land?.cardTs ?? "").text).toContain("worktree·브랜치 정리");
		});

		test("(c2) ignored files that are not rebuilt output keep the worktree and branch: landed with a ⚠️ note naming them", async () => {
			const { repo, bare, base } = repoWithOrigin();
			writeFileSync(join(repo, ".git", "info", "exclude"), ".env\nnode_modules/\n");
			const h = harness();
			const { lane, sha } = await closeLane(h, repo);
			const worktree = lane.meta.worktree ?? "";
			writeFileSync(join(worktree, ".env"), "LOCAL=1\n");
			mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
			writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "\n");

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			const cleanup = after.meta.land?.cleanup ?? "";
			expect(cleanup).toContain("git이 무시하는 파일 1건(.env)");
			expect(cleanup).not.toContain("node_modules");
			expect(existsSync(join(worktree, ".env"))).toBe(true);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		});

		test("(c3) only rebuilt ignored output (node_modules) in the worktree: removed as before", async () => {
			const { repo } = repoWithOrigin();
			writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
			const h = harness();
			const { lane } = await closeLane(h, repo);
			const worktree = lane.meta.worktree ?? "";
			mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
			writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "\n");

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(after.meta.land?.cleanup).toBeUndefined();
			expect(existsSync(worktree)).toBe(false);
		});

		test("(d) the worktree path is gone before the merge: the lane still lands and its branch is removed", async () => {
			const { repo, bare, base, h, lane, sha } = await closedLane();
			const worktree = lane.meta.worktree ?? "";
			git(repo, "worktree", "remove", "--force", worktree);

			await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(after.meta.land?.cleanup).toBeUndefined();
			expect(headOf(repo, `refs/heads/${base}`)).toBe(sha);
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
		});

		test("(e) a removal that leaves the worktree and branch: landed with a ⚠️ cleanup note on the lane, the card and the reply", async () => {
			const { bare, base, h, lane, sha } = await closedLane({ land: landerWith(() => Promise.resolve()) });
			const worktree = lane.meta.worktree ?? "";

			const outcome = await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			const cleanup = after.meta.land?.cleanup ?? "";
			expect(cleanup).toContain("정리 실패");
			expect(cleanup).toContain(worktree);
			expect(cleanup).toContain(lane.meta.branch ?? "?");
			const card = shownNow(h.transport, after.meta.land?.cardTs ?? "").text;
			expect(card).toContain(`⚠️ ${cleanup}`);
			// The "cleaned up" segment is gone; the cleanup note itself says "정리 실패".
			expect(card).not.toMatch(/· worktree·브랜치 정리(?! 실패)/);
			expect(outcome.text).toContain(`⚠️ ${cleanup}`);
			expect(outcome.text).not.toContain("· worktree 정리");
		});

		test("(e) a removal that leaves only the branch: landed with a ⚠️ cleanup note naming the branch", async () => {
			const { h, lane } = await closedLane({
				land: landerWith(async (input) => {
					git(input.repo, "worktree", "remove", "--force", input.worktree);
				}),
			});

			const outcome = await ownerLand(h, lane.name);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			const cleanup = after.meta.land?.cleanup ?? "";
			expect(cleanup).toContain(`브랜치 ${lane.meta.branch}`);
			expect(cleanup).not.toContain(`worktree ${lane.meta.worktree}`);
			const card = shownNow(h.transport, after.meta.land?.cardTs ?? "").text;
			expect(card).toContain(`⚠️ ${cleanup}`);
			// The "cleaned up" segment is gone; the cleanup note itself says "정리 실패".
			expect(card).not.toMatch(/· worktree·브랜치 정리(?! 실패)/);
			expect(outcome.text).toContain(`⚠️ ${cleanup}`);
			expect(outcome.text).not.toContain("· worktree 정리");
		});

		test("(f) already merged, then uncommitted changes in the worktree: the retry pushes, keeps the worktree and its changes, and says so", async () => {
			const rec = killedAfter("merge", "merge", "--ff-only");
			const { repo, bare, base, h, lane, sha } = await closedLane({ land: realLander(rec.git) });
			const worktree = lane.meta.worktree ?? "";
			await ownerLand(h, lane.name);
			expect(headOf(repo)).toBe(sha);
			expect(rec.count("push")).toBe(0);
			writeFileSync(join(worktree, "README.md"), "edited after the merge\n");
			writeFileSync(join(worktree, "late-wip.txt"), "wip\n");

			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(existsSync(worktree)).toBe(true);
			const status = git(worktree, "status", "--porcelain");
			expect(status).toContain("README.md");
			expect(status).toContain("late-wip.txt");
			const cleanup = after.meta.land?.cleanup ?? "";
			expect(cleanup).toContain("미커밋 변경 2건");
			expect(cleanup).toContain(worktree);
			expect(cleanup).not.toContain(`${base}는 바뀌지 않았습니다`);
			expect(shownNow(h.transport, after.meta.land?.cardTs ?? "").text).toContain(`⚠️ ${cleanup}`);
		});

		test("(g) already merged and the worktree already removed: the retry lands with no cleanup note", async () => {
			let fail = true;
			const { repo, bare, base, h, lane, sha } = await closedLane({
				land: landerWith(async (input) => {
					await createLaneHostOps().removeWorktree(input);
					if (fail) {
						fail = false;
						throw new Error("killed after the cleanup");
					}
				}),
			});
			await ownerLand(h, lane.name);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);

			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("landed");
			expect(after.meta.land?.cleanup).toBeUndefined();
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
		});
	});

	describe("cleanUp: a refused cleanup preserves the evidence first (r69 F2)", () => {
		/** A real worktree on its own branch at `main`'s HEAD; `run` cleans it up with a recording removal and recording hooks. */
		function setup() {
			const repo = makeRepo(repos);
			const worktree = join(tempDir("jabbu-cleanup-wt-"), "wt");
			const branch = "lane-x";
			git(repo, "worktree", "add", "-q", worktree, "-b", branch);
			const request: LandRequest = { repo, worktree, branch, sha: headOf(worktree), baseBranch: "main", push: false };
			const removals: string[] = [];
			const calls: string[] = [];
			/** What a late writer does at each point of a cleanup that began on a clean worktree. */
			const late: { stopping?: () => void; removing?: () => void } = {};
			const hooks: LandHooks = {
				beforeCleanup: async () => {
					calls.push("beforeCleanup");
					late.stopping?.();
				},
				preserveEvidence: async () => {
					calls.push("preserveEvidence");
				},
			};
			const removeWorktree = async (input: LaneRemoval) => {
				removals.push(input.worktree);
				late.removing?.();
				return createLaneHostOps().removeWorktree(input);
			};
			return {
				late,
				repo,
				worktree,
				branch,
				removals,
				calls,
				run: (sha = request.sha) => cleanUp(defaultGit, { ...request, sha }, { removeWorktree }, hooks),
			};
		}

		test("drift in the worktree: the evidence is preserved, the worktree and its changes stay, and the note says so", async () => {
			const s = setup();
			writeFileSync(join(s.worktree, "late-wip.txt"), "wip\n");

			const note = await s.run();

			expect(note).toContain("미커밋 변경 1건");
			expect(note).toContain("worktree를 지우지 않았습니다");
			expect(s.calls).toEqual(["preserveEvidence"]);
			expect(s.removals).toHaveLength(0);
			expect(existsSync(s.worktree)).toBe(true);
			expect(git(s.worktree, "status", "--porcelain")).toContain("late-wip.txt");
		});

		test("kept ignored files: the evidence is preserved, the worktree stays, and the note names the file", async () => {
			const s = setup();
			writeFileSync(join(s.repo, ".git", "info", "exclude"), ".env\n");
			writeFileSync(join(s.worktree, ".env"), "LOCAL=1\n");

			const note = await s.run();

			expect(note).toContain("git이 무시하는 파일 1건(.env)");
			expect(s.calls).toEqual(["preserveEvidence"]);
			expect(s.removals).toHaveLength(0);
			expect(existsSync(join(s.worktree, ".env"))).toBe(true);
			expect(git(s.repo, "branch", "--list", s.branch)).not.toBe("");
		});

		test.each([
			["an uncommitted file", "late.txt", "미커밋 변경 1건"],
			["an ignored file worth keeping", ".env", "git이 무시하는 파일 1건(.env)"],
		])("%s written while the child stops keeps the worktree and branch", async (_what, file, told) => {
			const s = setup();
			writeFileSync(join(s.repo, ".git", "info", "exclude"), ".env\n");
			s.late.stopping = () => writeFileSync(join(s.worktree, file), "late\n");

			const note = await s.run();

			expect(note).toContain(told);
			expect(s.calls).toEqual(["beforeCleanup", "preserveEvidence"]);
			expect(s.removals).toHaveLength(0);
			expect(readFileSync(join(s.worktree, file), "utf8")).toBe("late\n");
			expect(git(s.repo, "branch", "--list", s.branch)).not.toBe("");
		});

		test("a commit made while the child stops keeps the worktree and branch", async () => {
			const s = setup();
			s.late.stopping = () => void commitIn(s.worktree, "late.txt");

			expect(await s.run()).toContain("HEAD ");
			expect(s.removals).toHaveLength(0);
			expect(existsSync(join(s.worktree, "late.txt"))).toBe(true);
		});

		test("a file written after the last look stops git's own removal, whatever the repository hides from status", async () => {
			const s = setup();
			git(s.repo, "config", "status.showUntrackedFiles", "no");
			s.late.removing = () => writeFileSync(join(s.worktree, "late.txt"), "late\n");

			// The removal error ends this run; the landing's retry then finds the file.
			await expect(s.run()).rejects.toThrow("제거 실패");
			expect(readFileSync(join(s.worktree, "late.txt"), "utf8")).toBe("late\n");
			expect(git(s.repo, "branch", "--list", s.branch)).not.toBe("");
			s.late.removing = undefined;
			expect(await s.run()).toContain("미커밋 변경 1건");
		});

		test.each([
			["with a submodule", false],
			["whose submodule was taken out again", true],
		])("a clean worktree %s still goes", async (_what, takenOut) => {
			const s = setup();
			const module = makeRepo(repos);
			git(s.worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", module, "sub");
			git(s.worktree, "commit", "-q", "-m", "submodule");
			if (takenOut) {
				git(s.worktree, "rm", "-q", "-f", "sub", ".gitmodules");
				git(s.worktree, "commit", "-q", "-m", "no submodule");
				expect(existsSync(join(s.worktree, ".gitmodules"))).toBe(false);
			}

			expect(await s.run(headOf(s.worktree))).toBeUndefined();
			expect(existsSync(s.worktree)).toBe(false);
		});

		test("only harness state is ignored: cleanUp returns undefined and the worktree and branch go", async () => {
			const s = setup();
			writeFileSync(join(s.repo, ".git", "info", "exclude"), "/doc/boulder.json\n/doc/ulw-execute/\n/doc/super-run/\n");
			mkdirSync(join(s.worktree, "doc", "ulw-execute"), { recursive: true });
			mkdirSync(join(s.worktree, "doc", "super-run"), { recursive: true });
			writeFileSync(join(s.worktree, "doc", "boulder.json"), "{}\n");
			writeFileSync(join(s.worktree, "doc", "ulw-execute", "s.json"), "{}\n");
			writeFileSync(join(s.worktree, "doc", "super-run", "r.json"), "{}\n");

			const note = await s.run();

			expect(note).toBeUndefined();
			expect(existsSync(s.worktree)).toBe(false);
			expect(git(s.repo, "branch", "--list", s.branch)).toBe("");
		});

		test("a clean worktree: beforeCleanup runs, the evidence hook does not, and the worktree and branch go", async () => {
			const s = setup();

			const note = await s.run();

			expect(note).toBeUndefined();
			expect(s.calls).toEqual(["beforeCleanup"]);
			expect(s.removals).toEqual([s.worktree]);
			expect(existsSync(s.worktree)).toBe(false);
			expect(git(s.repo, "branch", "--list", s.branch)).toBe("");
		});
	});

	describe("cleanUp: lone root PROGRESS.md is archived before the worktree goes (L-20261217-104)", () => {
		const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
		const removeWorktree = (input: { repo: string; worktree: string; branch: string }) =>
			createLaneHostOps().removeWorktree(input);

		/** A lane worktree ignoring root `PROGRESS.md` and `extraIgnored`, with `content` written at its root. */
		async function progressLane(content: string | Uint8Array, extraIgnored: string[] = []) {
			const repo = makeRepo(repos);
			writeFileSync(join(repo, ".git", "info", "exclude"), `${["/PROGRESS.md", ...extraIgnored].join("\n")}\n`);
			const lanes = join(home.dir, "lanes");
			const h = harness({ lanesDir: lanes });
			const started = await startLandLane(h, repo);
			const row = requireLane(h, started.name);
			const worktree = row.meta.worktree ?? started.cwd;
			const branch = row.meta.branch ?? "";
			writeFileSync(join(worktree, "PROGRESS.md"), content);
			const request: LandRequest = { repo, worktree, branch, sha: headOf(worktree), baseBranch: "main", push: false };
			const logs: string[] = [];
			const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact });
			return { repo, h, lane: row, row, worktree, branch, request, lanes, logs, log };
		}

		/** Hooks with the real archive function and a recording log; `lanesDir` defaults to the lane's `<home>/lanes`. */
		function archiveHooks(
			t: { h: LaneHarness; lane: LaneRow; worktree: string; lanes: string; log: Logger },
			lanesDir: string | null = t.lanes,
		) {
			const calls: string[] = [];
			const hooks: LandHooks = {
				beforeCleanup: async () => {
					calls.push("beforeCleanup");
				},
				preserveEvidence: async () => {
					calls.push("preserveEvidence");
				},
				archiveProgress: () =>
					archiveLaneProgress(
						{ store: t.h.store, log: t.log, lanesDir: lanesDir ?? undefined },
						t.lane.name,
						t.worktree,
					),
			};
			return { hooks, calls };
		}

		test("AC-1: lone root PROGRESS.md is kept at artifacts/<sha256>, the worktree and branch go, evidence recorded", async () => {
			const t = await progressLane("진행 기록\n");
			const { hooks, calls } = archiveHooks(t);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			const sha = sha256("진행 기록\n");
			expect(note).toBeUndefined();
			expect(existsSync(t.worktree)).toBe(false);
			expect(git(t.repo, "branch", "--list", t.branch)).toBe("");
			expect(readFileSync(join(t.lanes, t.lane.name, "artifacts", sha), "utf8")).toBe("진행 기록\n");
			const archived = t.logs.filter((line) => line.includes("event=lane_progress_archived"));
			expect(archived).toHaveLength(1);
			expect(archived[0]).toContain(`lane=${t.lane.name}`);
			expect(archived[0]).toContain(`sha256=${sha}`);
			expect(requireLane(t.h, t.lane.name).meta.evidence).toContainEqual({
				file: "PROGRESS.md",
				sha256: sha,
				preserved: true,
			});
			expect(calls).toEqual(["beforeCleanup"]);
		});

		test("AC-2: an existing archive with the same sha is not rewritten (inode and mtime stay)", async () => {
			const t = await progressLane("그대로\n");
			const sha = sha256("그대로\n");
			const target = join(t.lanes, t.lane.name, "artifacts", sha);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, "그대로\n");
			const past = new Date(Date.now() - 60_000);
			utimesSync(target, past, past);
			const before = lstatSync(target);
			const { hooks } = archiveHooks(t);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			expect(note).toBeUndefined();
			const after = lstatSync(target);
			expect(after.ino).toBe(before.ino);
			expect(after.mtimeMs).toBe(before.mtimeMs);
			expect(existsSync(t.worktree)).toBe(false);
			expect(git(t.repo, "branch", "--list", t.branch)).toBe("");
		});

		test("AC-3: evidence sha differs from the current file: new artifact kept, old kept, evidence updated", async () => {
			const t = await progressLane("새 내용\n");
			const oldSha = sha256("옛 내용\n");
			const newSha = sha256("새 내용\n");
			const oldArtifact = join(t.lanes, t.lane.name, "artifacts", oldSha);
			mkdirSync(dirname(oldArtifact), { recursive: true });
			writeFileSync(oldArtifact, "옛 내용\n");
			t.h.store.patchLane(t.lane.name, undefined, {
				evidence: [{ file: "PROGRESS.md", sha256: oldSha, preserved: true }],
			});
			const { hooks } = archiveHooks(t);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			expect(note).toBeUndefined();
			expect(readdirSync(join(t.lanes, t.lane.name, "artifacts")).sort()).toEqual([newSha, oldSha].sort());
			expect(readFileSync(join(t.lanes, t.lane.name, "artifacts", newSha), "utf8")).toBe("새 내용\n");
			expect(readFileSync(oldArtifact, "utf8")).toBe("옛 내용\n");
			expect(requireLane(t.h, t.lane.name).meta.evidence).toEqual([
				{ file: "PROGRESS.md", sha256: newSha, preserved: true },
			]);
			expect(existsSync(t.worktree)).toBe(false);
		});

		test("AC-4: PROGRESS.md beside another ignored file refuses, names it, and never calls the archive hook", async () => {
			const t = await progressLane("진행\n", ["/.env"]);
			writeFileSync(join(t.worktree, ".env"), "LOCAL=1\n");
			let archived = 0;
			const note = await cleanUp(
				defaultGit,
				t.request,
				{ removeWorktree },
				{
					preserveEvidence: async () => {},
					archiveProgress: async () => {
						archived += 1;
						return { ok: true, sha256: "never" };
					},
				},
			);

			expect(note).toContain(".env");
			expect(note).not.toContain("보관 실패");
			expect(archived).toBe(0);
			expect(existsSync(t.worktree)).toBe(true);
			expect(git(t.repo, "branch", "--list", t.branch)).not.toBe("");
		});

		test("AC-5(a): unwritable archive directory refuses and logs lane_progress_archive_failed once", async () => {
			const t = await progressLane("진행\n");
			const blocker = join(home.dir, "lanes-blocker");
			writeFileSync(blocker, "not a directory\n");
			const { hooks } = archiveHooks(t, blocker);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			expect(note).toStartWith("git이 무시하는 파일 1건(PROGRESS.md)");
			expect(note).toContain("보관 실패:");
			expect(existsSync(t.worktree)).toBe(true);
			expect(git(t.repo, "branch", "--list", t.branch)).not.toBe("");
			expect(t.logs.filter((line) => line.includes("event=lane_progress_archive_failed"))).toHaveLength(1);
			expect(t.logs.filter((line) => line.includes("event=lane_progress_archived"))).toHaveLength(0);
		});

		test("AC-5(b): absent lanesDir refuses and logs lane_progress_archive_failed once", async () => {
			const t = await progressLane("진행\n");
			const { hooks } = archiveHooks(t, null);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			expect(note).toStartWith("git이 무시하는 파일 1건(PROGRESS.md)");
			expect(note).toContain("보관 실패:");
			expect(existsSync(t.worktree)).toBe(true);
			expect(git(t.repo, "branch", "--list", t.branch)).not.toBe("");
			expect(t.logs.filter((line) => line.includes("event=lane_progress_archive_failed"))).toHaveLength(1);
		});

		test("AC-5(c): PROGRESS.md past MAX_EVIDENCE_FILE_BYTES refuses and logs lane_progress_archive_failed once", async () => {
			const t = await progressLane(Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1, 0x61));
			const { hooks } = archiveHooks(t);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			expect(note).toStartWith("git이 무시하는 파일 1건(PROGRESS.md)");
			expect(note).toContain("보관 실패:");
			expect(existsSync(t.worktree)).toBe(true);
			expect(git(t.repo, "branch", "--list", t.branch)).not.toBe("");
			expect(t.logs.filter((line) => line.includes("event=lane_progress_archive_failed"))).toHaveLength(1);
		});

		test("AC-5(d): symbolic link PROGRESS.md refuses and logs lane_progress_archive_failed once", async () => {
			const t = await progressLane("임시\n");
			const outside = join(home.dir, "outside.md");
			writeFileSync(outside, "바깥\n");
			rmSync(join(t.worktree, "PROGRESS.md"));
			symlinkSync(outside, join(t.worktree, "PROGRESS.md"));
			const { hooks } = archiveHooks(t);

			const note = await cleanUp(defaultGit, t.request, { removeWorktree }, hooks);

			expect(note).toStartWith("git이 무시하는 파일 1건(PROGRESS.md)");
			expect(note).toContain("보관 실패:");
			expect(existsSync(t.worktree)).toBe(true);
			expect(git(t.repo, "branch", "--list", t.branch)).not.toBe("");
			expect(t.logs.filter((line) => line.includes("event=lane_progress_archive_failed"))).toHaveLength(1);
		});

		test("AC-7: sub/PROGRESS.md (tracked file in sub/) is refused by name and the archive hook is not called", async () => {
			const repo = makeRepo(repos);
			writeFileSync(join(repo, ".git", "info", "exclude"), "sub/PROGRESS.md\n");
			const worktree = join(tempDir("jabbu-sub-progress-wt-"), "wt");
			const branch = "lane-sub-progress";
			git(repo, "worktree", "add", "-q", worktree, "-b", branch);
			mkdirSync(join(worktree, "sub"), { recursive: true });
			writeFileSync(join(worktree, "sub", "keep.txt"), "keep\n");
			git(worktree, "add", "--", "sub/keep.txt");
			git(worktree, "commit", "-q", "-m", "tracked in sub");
			writeFileSync(join(worktree, "sub", "PROGRESS.md"), "sub progress\n");
			expect(git(worktree, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory")).toContain(
				"sub/PROGRESS.md",
			);
			const request: LandRequest = { repo, worktree, branch, sha: headOf(worktree), baseBranch: "main", push: false };
			let archived = 0;

			const note = await cleanUp(
				defaultGit,
				request,
				{ removeWorktree },
				{
					archiveProgress: async () => {
						archived += 1;
						return { ok: true, sha256: "never" };
					},
				},
			);

			expect(note).toContain("sub/PROGRESS.md");
			expect(note).not.toContain("보관 실패");
			expect(archived).toBe(0);
			expect(existsSync(worktree)).toBe(true);
			expect(git(repo, "branch", "--list", branch)).not.toBe("");
		});

		test("AC-8: git ls-files failure refuses as before and never calls the archive hook", async () => {
			const t = await progressLane("진행\n");
			const failingGit: GitRunner = async (args) =>
				args.includes("ls-files") && args.includes("--others") && args.includes("--ignored")
					? { code: 1, stdout: "", stderr: "ls-files blew up\n" }
					: defaultGit(args);
			let archived = 0;
			let preserved = 0;

			const note = await cleanUp(
				failingGit,
				t.request,
				{ removeWorktree },
				{
					preserveEvidence: async () => {
						preserved += 1;
					},
					archiveProgress: async () => {
						archived += 1;
						return { ok: true, sha256: "never" };
					},
				},
			);

			expect(note).toBe(
				`git ls-files 실패(${t.worktree}): ls-files blew up — worktree를 지우지 않았습니다. 확인 뒤 손으로 지우세요`,
			);
			expect(archived).toBe(0);
			expect(preserved).toBe(1);
			expect(existsSync(t.worktree)).toBe(true);
			expect(git(t.repo, "branch", "--list", t.branch)).not.toBe("");
		});

		test("AC-6 direct landing wiring: lone root PROGRESS.md is archived and the worktree and branch go", async () => {
			const { repo } = repoWithOrigin();
			writeFileSync(join(repo, ".git", "info", "exclude"), "/PROGRESS.md\n");
			const lanes = join(home.dir, "lanes");
			const h = harness({ lanesDir: lanes });
			const lane = await startLandLane(h, repo);
			commitIn(lane.cwd, "a.txt");
			writeFileSync(join(lane.cwd, "PROGRESS.md"), "진행 기록\n");
			expect(await claim(h, lane, "a.txt 추가")).toContain("검증 통과");
			await ownerLand(h, lane.name);
			const row = requireLane(h, lane.name);
			expect(row.meta.land?.state).toBe("landed");
			expect(row.meta.land?.cleanup).toBeUndefined();
			expect(existsSync(lane.cwd)).toBe(false);
			expect(git(repo, "branch", "--list", row.meta.branch ?? "")).toBe("");
			expect(existsSync(join(lanes, lane.name, "artifacts", sha256("진행 기록\n")))).toBe(true);
		});
	});

	describe("Outcome card: the claim commit's changes and overlaps", () => {
		const changesOf = (sha: string, over: Partial<LaneChanges> = {}): LaneChanges => ({
			sha,
			files: 7,
			insertions: 40,
			deletions: 3,
			top: [
				{ path: "src/a.ts", added: 30, deleted: 1 },
				{ path: "src/b.ts", added: 5, deleted: 2 },
			],
			overlaps: [],
			baseDrift: [],
			...over,
		});
		const withChanges = (lane: LaneRow, changes: LaneChanges): LaneRow => ({
			...lane,
			meta: { ...lane.meta, changes },
		});
		const bodyLines = (lane: LaneRow): string[] => (buildLaneOutcomeCard(lane, { kind: "ask" }).body ?? "").split("\n");
		const askIndex = (lines: string[]): number => lines.findIndex((line) => line.includes("머지할까요?"));

		test("AC-6b: the first ask card is posted with the 변경 field and the top line, computed at the close", async () => {
			const { h, lane, sha } = await closedLane();
			expect(lane.meta.changes).toMatchObject({
				sha,
				files: 1,
				insertions: 1,
				deletions: 0,
				overlaps: [],
				baseDrift: [],
			});
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(JSON.stringify(cards[0]?.embeds ?? [])).toContain("1개 파일 · +1 −0");
			expect(cards[0]?.content).toContain("변경: a.txt (+1 −0)");
			expect(cards[0]?.content).not.toContain("겹침");
		});

		test("the claim summary's mention syntax pings nobody on the Discord card; the title is not escaped twice (qa-l #82)", async () => {
			const { repo, h } = originHarness();
			const { lane } = await closeLane(h, repo, {
				title: "R&D 정리",
				summary: "끝 @everyone <@999999999999999999> 확인",
			});
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.allowedMentions).toEqual({ parse: [] });
			const [embed] = (cards[0]?.embeds ?? []) as Array<{ title?: string; description?: string }>;
			expect(embed?.title).toBe("🔍 머지 대기 · R&D 정리");
			expect(embed?.description).toContain("• 끝 @");
			expect(JSON.stringify([cards[0]?.content, cards[0]?.embeds])).not.toContain("&amp;");
		});

		test("AC-3: this lane's own diff failed: 변경 reads 확인 실패 and no 변경 line", async () => {
			const { repo } = repoWithOrigin();
			const failing: GitRunner = (args) =>
				args.includes("merge-base")
					? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: no base\n" })
					: defaultGit(args);
			const h = harness({ changesGit: failing });
			const { lane, sha } = await closeLane(h, repo);
			expect(lane.meta.changes).toMatchObject({ sha, files: 0, top: [] });
			expect(lane.meta.changes?.error).toContain("merge-base 실패");
			expect(h.logs.some((line) => line.includes("lane_changes_failed"))).toBe(true);
			const card = buildLaneOutcomeCard(lane, { kind: "ask" });
			expect(card.fields).toContainEqual({ label: "변경", value: "확인 실패" });
			expect(card.text).not.toContain("변경:");
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(JSON.stringify(cards[0]?.embeds ?? [])).toContain("확인 실패");
		});

		test("AC-4: without changes, or with changes of another commit, the card is exactly as before", async () => {
			const { lane } = await closedLane();
			const without: LaneRow = { ...lane, meta: { ...lane.meta, changes: undefined } };
			const stale = withChanges(lane, changesOf("0".repeat(40), { overlaps: [{ lane: "x", files: ["src/a.ts"] }] }));
			for (const view of [
				{ kind: "ask" },
				{ kind: "auto" },
				{ kind: "merging", queued: false },
				{ kind: "result" },
			] as const) {
				const before = buildLaneOutcomeCard(without, view);
				expect(buildLaneOutcomeCard(stale, view)).toEqual(before);
				expect(before.fields?.map((field) => field.label)).toEqual([
					"수락기준(봇 확인/전체)",
					"재실행 검사",
					"브랜치",
					"커밋",
				]);
				expect(before.text).not.toContain("변경");
			}
		});

		test("AC-5: the top and overlap lines come before the merge question; no overlap, no overlap line", async () => {
			const { lane, sha } = await closedLane();
			const plain = withChanges(lane, changesOf(sha));
			const plainLines = bodyLines(plain);
			const top = plainLines.findIndex((line) => line.startsWith("변경: "));
			expect(plainLines[top]).toBe("변경: src/a.ts (+30 −1), src/b.ts (+5 −2) 외 5개");
			expect(top).toBeGreaterThan(plainLines.findIndex((line) => line.startsWith("✅ check")));
			expect(top).toBeLessThan(askIndex(plainLines));
			expect(plainLines.some((line) => line.includes("겹침"))).toBe(false);
			expect(buildLaneOutcomeCard(plain, { kind: "ask" }).fields).toContainEqual({
				label: "변경",
				value: "7개 파일 · +40 −3",
			});

			const overlapping = withChanges(
				lane,
				changesOf(sha, { overlaps: [{ lane: "other", files: ["src/a.ts", "src/b.ts"] }], baseDrift: ["src/c.ts"] }),
			);
			const lines = bodyLines(overlapping);
			const overlap = lines.findIndex((line) => line.startsWith("⚠️ 겹침: "));
			expect(lines[overlap]).toBe("⚠️ 겹침: 레인 `other` — src/a.ts, src/b.ts · base가 그새 바꾼 파일 — src/c.ts");
			expect(overlap).toBeGreaterThan(top - 1);
			expect(overlap).toBeLessThan(askIndex(lines));
			expect(buildLaneOutcomeCard(overlapping, { kind: "ask" }).text).toContain(lines[overlap] ?? "?");

			const partial = withChanges(lane, changesOf(sha, { baseDrift: ["src/c.ts"], overlapError: "레인 x diff 실패" }));
			expect(bodyLines(partial)).toContain("⚠️ 겹침: base가 그새 바꾼 파일 — src/c.ts (일부 확인 실패)");
			const failedOnly = withChanges(lane, changesOf(sha, { overlapError: "base 변경 조회 실패" }));
			expect(bodyLines(failedOnly).filter((line) => line.includes("겹침"))).toEqual(["⚠️ 겹침: 일부 확인 실패"]);

			// Auto, merging and result cards gain the field only.
			for (const view of [{ kind: "auto" }, { kind: "merging", queued: true }] as const) {
				const card = buildLaneOutcomeCard(overlapping, view);
				expect(card.fields).toContainEqual({ label: "변경", value: "7개 파일 · +40 −3" });
				expect(card.text).not.toContain("겹침");
				expect(card.text).not.toContain("변경:");
			}
		});

		test("AC-6: `!reopen` and a not-ff landing sent back to work drop the changes", async () => {
			const { h, lane } = await closedLane();
			expect(requireLane(h, lane.name).meta.changes).toBeDefined();
			h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 하나만 더");
			await h.settle();
			const reopened = requireLane(h, lane.name);
			expect(reopened.status).toBe("working");
			expect(reopened.meta.changes).toBeUndefined();

			const other = repoWithOrigin();
			const closed = await closeLane(h, other.repo, { title: "notff" });
			expect(requireLane(h, closed.lane.name).meta.changes).toBeDefined();
			// A conflict: the core leaves the rebase to the lane.
			conflictIn(other.repo);
			await ownerLand(h, closed.lane.name);
			const working = requireLane(h, closed.lane.name);
			expect(working.status).toBe("working");
			expect(working.meta.changes).toBeUndefined();
		});

		test("a re-claimed lane retires its older Outcome card: pointer text, no buttons (AC-6)", async () => {
			const { h, lane } = await closedLane();
			const card1 = cardPosts(h.transport, requireLane(h, lane.name)).at(-1);
			if (card1 === undefined) throw new Error("no Outcome card after the first close");
			expect(shownNow(h.transport, card1.id).components).not.toBe("[]");

			h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 하나만 더");
			await h.settle();
			// The rework view already removed the buttons on the old card.
			expect(shownNow(h.transport, card1.id).text).toContain("다시 작업 중");
			expect(shownNow(h.transport, card1.id).components).toBe("[]");

			commitIn(lane.cwd, "b.txt");
			expect(await claim(h, lane, "b.txt 추가")).toContain("검증 통과");
			const current = requireLane(h, lane.name);
			const card2 = cardPosts(h.transport, current).find((post) => post.id !== card1.id);
			if (card2 === undefined) throw new Error("no Outcome card after the second close");
			expect(current.meta.land?.cardTs).toBe(card2.id);
			// The newest card asks; the older one stops at the pointer line without buttons.
			expect(shownNow(h.transport, card2.id).components).not.toBe("[]");
			const oldShown = shownNow(h.transport, card1.id);
			expect(oldShown.text).toContain("지난 것입니다");
			expect(oldShown.components).toBe("[]");
		});
	});
});
