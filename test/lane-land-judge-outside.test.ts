import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";

// How a lane's branch was rewritten between its claim and a merge made outside the lane, over real git: the lane is
// closed as merged only when each commit of the claim is accounted for; otherwise its branch and worktree stay.

const LINES = ["top", "a", "b", "c", "d", "e", "f", "g", "h", "i", "bottom", ""].join("\n");

/** Replaces `from` by `to` in `dir`'s `app.txt` and commits it as authored at `at` (seconds); returns the commit. */
function edit(dir: string, from: string, to: string, at: number, ...flags: string[]): string {
	const path = join(dir, "app.txt");
	writeFileSync(path, readFileSync(path, "utf8").replace(from, to));
	git(dir, "commit", "-q", "-a", "-m", to, `--date=@${at} +0000`, ...flags);
	return git(dir, "rev-parse", "HEAD");
}

interface Scene {
	repo: string;
	cwd: string;
	branch: string;
	/** The commit the lane started from, and its two commits (`top` → `top LANE-1`, `bottom` → `bottom LANE-2`). */
	start: string;
	first: string;
	second: string;
}

/** Somebody else's commit on the base branch, close enough to the lane's first edit to change that patch's context. */
const moveBase = ({ repo }: Scene) => edit(repo, "\nb\n", "\nb theirs\n", 5_000);
const mergeBranch = ({ repo, branch }: Scene) => git(repo, "merge", "-q", "--ff-only", branch);

interface Case {
	name: string;
	/** Author times of the lane's two commits. */
	at?: [number, number];
	beforeClaim?(scene: Scene): void;
	rewrite(scene: Scene): void;
	landed: boolean;
}

const CASES: Case[] = [
	{
		name: "rebase onto a moved base",
		rewrite(scene) {
			moveBase(scene);
			git(scene.cwd, "rebase", "-q", "main");
			mergeBranch(scene);
		},
		landed: true,
	},
	{
		name: "amend that added to the last commit",
		rewrite(scene) {
			writeFileSync(join(scene.cwd, "more.txt"), "more\n");
			git(scene.cwd, "add", "--", "more.txt");
			git(scene.cwd, "commit", "-q", "--amend", "--no-edit");
			mergeBranch(scene);
		},
		landed: true,
	},
	{
		name: "cherry-pick of both commits onto a moved base",
		rewrite(scene) {
			moveBase(scene);
			git(scene.cwd, "reset", "-q", "--hard", "main");
			git(scene.cwd, "cherry-pick", scene.first, scene.second);
			mergeBranch(scene);
		},
		landed: true,
	},
	{
		name: "cherry-pick of both commits straight into the base branch",
		rewrite(scene) {
			git(scene.repo, "commit", "-q", "--allow-empty", "-m", "theirs");
			git(scene.repo, "cherry-pick", scene.first, scene.second);
		},
		landed: true,
	},
	{
		name: "squash on the branch",
		rewrite(scene) {
			git(scene.cwd, "reset", "-q", "--soft", scene.start);
			git(scene.cwd, "commit", "-q", "-m", "one commit");
			mergeBranch(scene);
		},
		landed: true,
	},
	{
		name: "squash merge into a moved base",
		rewrite(scene) {
			git(scene.repo, "commit", "-q", "--allow-empty", "-m", "theirs");
			git(scene.repo, "merge", "-q", "--squash", scene.branch);
			git(scene.repo, "commit", "-q", "-m", "squashed");
		},
		landed: true,
	},
	{
		name: "Fast-forward of the base branch to the lane's branch",
		rewrite: mergeBranch,
		landed: true,
	},
	{
		name: "Fast-forward of the lane's branch away and back to its own commits",
		rewrite(scene) {
			git(scene.cwd, "branch", "keep");
			git(scene.cwd, "reset", "-q", "--hard", scene.start);
			git(scene.cwd, "merge", "--ff-only", "keep");
			mergeBranch(scene);
		},
		landed: true,
	},
	{
		name: "rebase onto a moved base, then a merge commit on the base branch",
		rewrite(scene) {
			moveBase(scene);
			git(scene.cwd, "rebase", "-q", "main");
			git(scene.repo, "merge", "-q", "--no-ff", "-m", "merge the lane", scene.branch);
		},
		landed: true,
	},
	{
		name: "a claim that had merged the base, then a rebase",
		beforeClaim(scene) {
			moveBase(scene);
			git(scene.cwd, "merge", "-q", "--no-ff", "-m", "merge the base", "main");
		},
		rewrite(scene) {
			git(scene.cwd, "rebase", "-q", "main");
			// More work on the same file: the claim's own content is no longer what the base branch has.
			edit(scene.cwd, "\nf\n", "\nf more\n", 6_000);
			mergeBranch(scene);
		},
		landed: true,
	},
	{
		name: "a claim that had merged the base, then a rebase that dropped a commit",
		beforeClaim(scene) {
			moveBase(scene);
			git(scene.cwd, "merge", "-q", "--no-ff", "-m", "merge the base", "main");
		},
		rewrite(scene) {
			git(scene.cwd, "rebase", "-q", "--onto", "main", scene.first, scene.second);
			git(scene.cwd, "checkout", "-q", "-B", scene.branch);
			git(scene.cwd, "commit", "-q", "--amend", "-m", "again");
			mergeBranch(scene);
		},
		landed: false,
	},
	{
		name: "both commits reset away, then a Fast-forward to someone else's change of the same file",
		rewrite(scene) {
			moveBase(scene);
			git(scene.cwd, "reset", "-q", "--hard", scene.start);
			git(scene.cwd, "merge", "--ff-only", "main");
		},
		landed: false,
	},
	{
		name: "both commits reset away, then a Fast-forward to somebody's copy of them that lost the second change",
		rewrite(scene) {
			moveBase(scene);
			git(scene.repo, "cherry-pick", scene.first, scene.second);
			edit(scene.repo, "bottom LANE-2", "bottom theirs", 2_000, "--amend");
			git(scene.cwd, "reset", "-q", "--hard", scene.start);
			git(scene.cwd, "merge", "--ff-only", "main");
		},
		landed: false,
	},
	{
		name: "the first commit dropped by a rebase, then merged",
		rewrite(scene) {
			git(scene.cwd, "rebase", "-q", "--onto", scene.start, scene.first);
			mergeBranch(scene);
		},
		landed: false,
	},
	{
		name: "the first of two commits made in the same second dropped, then merged",
		at: [1_000, 1_000],
		rewrite(scene) {
			git(scene.cwd, "rebase", "-q", "--onto", scene.start, scene.first);
			mergeBranch(scene);
		},
		landed: false,
	},
	{
		name: "the first of two commits made in the same second dropped, the other one amended, then merged",
		at: [1_000, 1_000],
		rewrite(scene) {
			git(scene.cwd, "rebase", "-q", "--onto", scene.start, scene.first);
			edit(scene.cwd, "LANE-2", "LANE-2 again", 1_000, "--amend");
			mergeBranch(scene);
		},
		landed: false,
	},
	{
		name: "the last commit dropped and its file changed by new work, then merged",
		rewrite(scene) {
			git(scene.cwd, "reset", "-q", "--hard", scene.first);
			edit(scene.cwd, "bottom", "bottom of another commit", 3_000);
			mergeBranch(scene);
		},
		landed: false,
	},
	{
		name: "the branch reset and only the second change made again, then merged",
		rewrite(scene) {
			git(scene.cwd, "reset", "-q", "--hard", scene.start);
			edit(scene.cwd, "bottom", "bottom LANE-2", 9_000);
			mergeBranch(scene);
		},
		landed: false,
	},
];

describe("a not-done lane whose branch was rewritten after its claim, then merged outside", () => {
	const { tick, claim, startLandLane, originHarness } = useLandWorld();

	const APART: [number, number] = [1_000, 2_000];
	for (const { name, at = APART, beforeClaim, rewrite, landed } of CASES) {
		test(`${name}: ${landed ? "landed" : "kept"}`, async () => {
			const { repo, h } = originHarness();
			writeFileSync(join(repo, "app.txt"), LINES);
			git(repo, "add", "--", "app.txt");
			git(repo, "commit", "-q", "-m", "app");
			const started = await startLandLane(h, repo, {
				acceptance: ['없는 파일 [check: command ["test","-f","never.txt"]]'],
			});
			const cwd = started.cwd;
			const start = git(cwd, "rev-parse", "HEAD");
			const first = edit(cwd, "top", "top LANE-1", at[0]);
			const second = edit(cwd, "bottom", "bottom LANE-2", at[1]);
			const branch = requireLane(h, started.name).meta.branch ?? "";
			const scene = { repo, cwd, branch, start, first, second };
			beforeClaim?.(scene);
			expect(await claim(h, started, "작업")).toContain("[not-done]");

			rewrite(scene);
			await tick(h);

			const lane = requireLane(h, started.name);
			const main = git(repo, "show", "main:app.txt");
			expect(main.includes("LANE-1") && main.includes("LANE-2")).toBe(landed);
			expect(lane.status).toBe(landed ? "closed" : "not-done");
			expect(lane.meta.land?.state).toBe(landed ? "landed" : undefined);
			expect(existsSync(cwd)).toBe(!landed);
			expect(git(repo, "branch", "--list", branch) !== "").toBe(!landed);
		});
	}
});
