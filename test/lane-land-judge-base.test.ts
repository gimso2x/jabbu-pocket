import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { computeLaneChanges, laneChangedFiles } from "../src/lanes/changes";
import { laneRange } from "../src/lanes/integrity";
import { reviewSubject } from "../src/lanes/review";
import { checkLaneScope } from "../src/lanes/scope";
import { defaultGit } from "../src/lanes/verify";
import type { LaneRow } from "../src/store/lane-rows";
import { git, makeRepo } from "./helpers/git-fixtures";

describe("the base a lane's changes are judged from", () => {
	const repos: string[] = [];
	const dirs: string[] = [];
	afterAll(() => {
		for (const dir of [...repos, ...dirs]) rmSync(dir, { recursive: true, force: true });
	});

	function commit(repo: string, ...files: string[]): string {
		for (const file of files) {
			mkdirSync(dirname(join(repo, file)), { recursive: true });
			writeFileSync(join(repo, file), `${file} ${git(repo, "rev-parse", "HEAD")}\n`);
		}
		git(repo, "add", "--", ...files);
		git(repo, "commit", "-q", "-m", files.join(" "));
		return git(repo, "rev-parse", "HEAD");
	}

	/** Someone else's commit on top of `from`, left on `refs/remotes/origin/<base>` only; the checkout ends on `base`. */
	function pushedByOthers(repo: string, base: string, from: string, ...files: string[]): string {
		git(repo, "checkout", "-q", "--detach", from);
		const sha = commit(repo, ...files);
		git(repo, "update-ref", `refs/remotes/origin/${base}`, sha);
		git(repo, "checkout", "-q", base);
		return sha;
	}

	/** A lane branch from `from` that commits `files` and then merges `merged`. */
	function laneMerging(repo: string, base: string, from: string, merged: string, ...files: string[]): string {
		git(repo, "checkout", "-q", "-b", "lane/me", from);
		commit(repo, ...files);
		git(repo, "merge", "-q", "--no-edit", merged);
		const sha = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", base);
		return sha;
	}

	function fixture(): { repo: string; base: string; fork: string } {
		const repo = makeRepo(repos, "jabbu-lane-judge-base-");
		const base = git(repo, "symbolic-ref", "--short", "HEAD");
		return { repo, base, fork: git(repo, "rev-parse", "HEAD") };
	}

	const laneRow = (repo: string, base: string, sha: string): LaneRow => ({
		name: "me",
		title: "me",
		threadRef: "D1:1.1",
		originKey: "jabbu/work/me",
		cwd: repo,
		sessionDir: "/tmp/none",
		status: "closed",
		history: [],
		meta: {
			startedAt: 0,
			lastProgressAt: 0,
			steerSeq: 0,
			repo,
			baseBranch: base,
			branch: "lane/me",
			sha,
			scope: ["a.txt"],
			risk: "L0",
		},
		createdAt: 0,
		updatedAt: 0,
	});

	/** The review's diff as the reviewer's prompt holds it. */
	async function reviewPromptOf(repo: string, base: string, sha: string): Promise<string> {
		const reviewsDir = mkdtempSync(join(tmpdir(), "jabbu-lane-judge-review-"));
		dirs.push(reviewsDir);
		let prompt = "";
		const receipt = await reviewSubject(
			{
				subject: {
					id: "me",
					title: "me",
					brief: "brief",
					acceptance: [],
					sha,
					baseBranch: base,
					repo,
					worktree: repo,
					claim: undefined,
					checks: [],
				},
				model: "test/model",
				timeoutMs: 1000,
			},
			{
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "",
				reviewsDir,
				headOf: async () => ({ sha, clean: true }),
				now: () => 1,
				run: async (cmd) => {
					prompt = cmd.at(-1) ?? "";
					return { code: 0, stdout: "VERDICT: CLEAR", timedOut: false };
				},
			},
		);
		expect(receipt).toMatchObject({ verdict: "CLEAR" });
		return prompt;
	}

	test("files others pushed to origin and the lane merged are not the lane's changes", async () => {
		const { repo, base, fork } = fixture();
		const theirs = pushedByOthers(repo, base, fork, "deploy/theirs.sh", "AGENTS.md");
		const sha = laneMerging(repo, base, fork, theirs, "a.txt");
		const lane = laneRow(repo, base, sha);

		expect(await laneChangedFiles(repo, base, sha)).toEqual(["a.txt"]);
		expect(await checkLaneScope(lane, sha)).toEqual({ scopeViolations: undefined, scopeError: undefined });
		const changes = await computeLaneChanges(lane, []);
		expect(changes).toMatchObject({ files: 1, top: [{ path: "a.txt", added: 1, deleted: 0 }], baseDrift: [] });
		expect((await laneRange(repo, { baseBranch: base }, sha, defaultGit)).from).toBe(theirs);
		const prompt = await reviewPromptOf(repo, base, sha);
		expect(prompt).toContain("a.txt");
		expect(prompt).not.toContain("theirs.sh");
		expect(prompt).not.toContain("AGENTS.md");
	});

	test("a file origin changed before the lane merged it is not drift, one it changed afterwards is", async () => {
		const { repo, base, fork } = fixture();
		const merged = pushedByOthers(repo, base, fork, "shared.txt");
		git(repo, "checkout", "-q", "-b", "lane/me", merged);
		const sha = commit(repo, "shared.txt", "later.txt");
		git(repo, "checkout", "-q", base);
		expect((await computeLaneChanges(laneRow(repo, base, sha), [])).baseDrift).toEqual([]);
		pushedByOthers(repo, base, merged, "later.txt");
		expect((await computeLaneChanges(laneRow(repo, base, sha), [])).baseDrift).toEqual(["later.txt"]);
	});

	test("another lane's overlap does not count what it merged from origin", async () => {
		const { repo, base, fork } = fixture();
		const theirs = pushedByOthers(repo, base, fork, "a.txt");
		laneMerging(repo, base, fork, theirs, "b.txt");
		git(repo, "branch", "-m", "lane/me", "lane/other");
		git(repo, "checkout", "-q", "-b", "lane/me", theirs);
		const sha = commit(repo, "a.txt", "b.txt");
		git(repo, "checkout", "-q", base);
		const other = laneRow(repo, base, sha);
		const changes = await computeLaneChanges(laneRow(repo, base, sha), [
			{ ...other, name: "other", status: "working", meta: { ...other.meta, branch: "lane/other" } },
		]);
		expect(changes.overlaps).toEqual([{ lane: "other", files: ["b.txt"] }]);
	});

	test("a lane holding unpushed local commits and merged origin keeps origin's files out", async () => {
		const { repo, base, fork } = fixture();
		const theirs = pushedByOthers(repo, base, fork, "deploy/theirs.sh");
		const local = commit(repo, "local.txt");
		const sha = laneMerging(repo, base, local, theirs, "a.txt");
		// `local` and `theirs` are both best common ancestors: a pull request into origin carries the local commit.
		expect(await laneChangedFiles(repo, base, sha)).toEqual(["a.txt", "local.txt"]);
		expect((await laneRange(repo, { baseBranch: base }, sha, defaultGit)).from).toBe(theirs);
	});

	test("without an origin ref the local base decides, as before", async () => {
		const { repo, base, fork } = fixture();
		git(repo, "checkout", "-q", "--detach", fork);
		const theirs = commit(repo, "deploy/theirs.sh");
		git(repo, "checkout", "-q", base);
		const sha = laneMerging(repo, base, fork, theirs, "a.txt");
		expect(await laneChangedFiles(repo, base, sha)).toEqual(["a.txt", "deploy/theirs.sh"]);
		expect(await checkLaneScope(laneRow(repo, base, sha), sha)).toMatchObject({
			scopeViolations: ["deploy/theirs.sh"],
		});
		expect(await reviewPromptOf(repo, base, sha)).toContain("theirs.sh");
	});

	test("a local base ahead of origin still decides", async () => {
		const { repo, base, fork } = fixture();
		git(repo, "update-ref", `refs/remotes/origin/${base}`, fork);
		const local = commit(repo, "local.txt");
		const sha = laneMerging(repo, base, fork, local, "a.txt");
		expect(await laneChangedFiles(repo, base, sha)).toEqual(["a.txt"]);
		expect((await computeLaneChanges(laneRow(repo, base, sha), [])).baseDrift).toEqual([]);
	});

	test("the lane's own protected and out-of-scope files are still caught after merging origin", async () => {
		const { repo, base, fork } = fixture();
		const theirs = pushedByOthers(repo, base, fork, "other.txt");
		const sha = laneMerging(repo, base, fork, theirs, "a.txt", "AGENTS.md");
		const result = await checkLaneScope(laneRow(repo, base, sha), sha);
		expect(result.scopeViolations).toEqual(["AGENTS.md"]);
		expect(result.riskRaisedBy).toEqual(["AGENTS.md"]);
	});

	test("a failing lookup of the origin ref is an error, not a pass", async () => {
		const { repo, base, fork } = fixture();
		const sha = laneMerging(repo, base, fork, fork, "a.txt");
		const result = await checkLaneScope(laneRow(repo, base, sha), sha, (args) =>
			args.some((arg) => arg.startsWith("refs/remotes/origin/"))
				? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: broken ref\n" })
				: defaultGit(args),
		);
		expect(result.scopeError).toContain("broken ref");
		expect(result.scopeViolations).toBeUndefined();
	});
});
