import { realpathSync } from "node:fs";
import { dirname, relative } from "node:path";
import type { AcceptanceItem } from "../lane-meta-deps";
import { LANE_RISKS, type LaneRisk } from "../lane-meta-deps";
import { SHELL_SAFE_PATH } from "../ref-safety";
import { acceptanceItems, oneLine, redactCriterion } from "./docs";
import { LaneSpecError } from "./spec-error";
import { defaultGit, type GitRunner, SHA_PATTERN } from "./verify";

/**
 * Lane ids, branches and the checks a start passes before anything is created. A lane works in its own worktree
 * `<repo>-l-yyyymmdd-nn` (`worktreePathOf`) on branch `lane/L-YYYYMMDD-NN`; the lane's display name may be Hangul,
 * so it never reaches a path or a branch.
 */

/** Without an explicit risk a lane is L3: only a risk the caller named can fall under an auto-land ceiling. */
export const DEFAULT_LANE_RISK: LaneRisk = "L3";

export const laneBranchOf = (laneId: string): string => `lane/${laneId}`;

/** A start refused for the owner to read (raised as `LaneInputError` by the manager), or the checked value. */
export type LaneCheck<T> = { ok: true; value: T } | { ok: false; problem: string };

export function parseLaneRisk(raw: unknown): LaneCheck<LaneRisk> {
	if (raw === undefined) return { ok: true, value: DEFAULT_LANE_RISK };
	if (typeof raw === "string" && (LANE_RISKS as readonly string[]).includes(raw)) {
		return { ok: true, value: raw as LaneRisk };
	}
	return { ok: false, problem: "risk는 L0~L4 중 하나여야 합니다" };
}

/** Acceptance criteria as `AC-n` items; malformed `[check: …]` or secrets inside it are refused, prose is masked. */
export function parseLaneAcceptance(raw: unknown): LaneCheck<AcceptanceItem[]> {
	if (raw === undefined) return { ok: true, value: [] };
	if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || oneLine(item) === "")) {
		return { ok: false, problem: "acceptance는 비어 있지 않은 문자열 배열이어야 합니다" };
	}
	const masked: string[] = [];
	for (const [index, text] of (raw as string[]).entries()) {
		try {
			masked.push(redactCriterion(text, index));
		} catch (error) {
			if (!(error instanceof LaneSpecError)) throw error;
			return { ok: false, problem: error.message };
		}
	}
	return { ok: true, value: acceptanceItems(masked) };
}

export interface LaneRepo {
	/** Real path of the repository top level containing the requested cwd. */
	repo: string;
	/** Branch checked out in `repo`: the lane branch starts from it. */
	baseBranch: string;
	/** The requested cwd relative to `repo` (`""` for the top level); the lane works in the same place of its worktree. */
	sub: string;
}

/**
 * The repository a lane starts from: `cwd` (a real directory path) must be inside a git work tree whose top level is
 * a shell-inert path (`SHELL_SAFE_PATH`, the worktree path is built from it), with a branch checked out and at
 * least one commit. Git that cannot run at all rejects (`VerifyUnavailableError`).
 */
export async function resolveLaneRepo(cwd: string, git: GitRunner = defaultGit): Promise<LaneCheck<LaneRepo>> {
	const plain = await plainLaneRepo(cwd, git);
	let topLine = plain?.top ?? "";
	let superproject = "";
	if (plain === undefined) {
		// One call: the top level, then — inside a submodule only — the superproject's work tree on a second line.
		const top = await git(["-C", cwd, "rev-parse", "--show-toplevel", "--show-superproject-working-tree"]);
		if (top.code !== 0) {
			return { ok: false, problem: `git 저장소가 아닙니다: ${cwd} — 레인은 git 저장소 안에서만 시작합니다.` };
		}
		[topLine = "", superproject = ""] = top.stdout.split("\n").map((line) => line.trim());
	}
	let repo: string;
	try {
		repo = realpathSync(topLine);
	} catch {
		return { ok: false, problem: `저장소 경로를 확인하지 못했습니다: ${topLine}` };
	}
	// A submodule's sibling worktree path would land inside the superproject's work tree.
	if (superproject !== "") {
		return {
			ok: false,
			problem: `서브모듈 안에서는 레인을 시작할 수 없습니다: ${repo} (상위 저장소 ${superproject}) — 상위 저장소나 따로 clone한 경로에서 시작하세요.`,
		};
	}
	// A repository nested in another work tree: its sibling worktree path lands inside the outer one and leaves it dirty
	// for good, unless the outer repository ignores that path.
	const outer = await git(["-C", dirname(repo), "rev-parse", "--show-toplevel"]);
	if (outer.code === 0 && outer.stdout.trim() !== "") {
		const ignored = await git(["-C", dirname(repo), "check-ignore", "-q", `${repo}-l-00000000-00`]);
		if (ignored.code !== 0) {
			return {
				ok: false,
				problem: `${repo}는 바깥 저장소(${outer.stdout.trim()}) 작업 트리 안에 있어 레인 worktree(${repo}-l-…)가 그 저장소를 계속 dirty로 만듭니다 — 바깥 저장소의 .gitignore에 \`${repo.split("/").pop()}-l-*\`를 추가하거나 따로 clone한 경로에서 시작하세요.`,
			};
		}
	}
	if (!SHELL_SAFE_PATH.test(repo) || repo.split("/").includes("..")) {
		return {
			ok: false,
			problem: `저장소 경로에 영숫자·_ . / - 밖의 문자가 있어 레인 worktree를 만들 수 없습니다: ${repo}`,
		};
	}
	if (plain !== undefined) return { ok: true, value: { repo, baseBranch: plain.branch, sub: relative(repo, cwd) } };
	const branch = await git(["-C", repo, "symbolic-ref", "--short", "-q", "HEAD"]);
	const baseBranch = branch.stdout.trim();
	if (branch.code !== 0 || baseBranch === "") {
		return {
			ok: false,
			problem: `HEAD가 분리돼 있습니다(체크아웃된 브랜치 없음): ${repo} — 브랜치를 체크아웃한 뒤 시작하세요.`,
		};
	}
	const head = await git(["-C", repo, "rev-parse", "--verify", "-q", "HEAD^{commit}"]);
	if (head.code !== 0) return { ok: false, problem: `커밋이 없는 저장소입니다: ${repo}` };
	return { ok: true, value: { repo, baseBranch, sub: relative(repo, cwd) } };
}

/**
 * The top level and the checked-out branch of `cwd` in one call, when the repository is the plain case: not a
 * submodule, a branch checked out, HEAD a commit. `--abbrev-ref=loose` names the branch as `symbolic-ref --short`
 * does and comes after `HEAD^{commit}`, which it would otherwise print as a name. Any other shape (`undefined`) takes
 * the one-question calls of `resolveLaneRepo`, whose answers name the problem.
 */
async function plainLaneRepo(cwd: string, git: GitRunner): Promise<{ top: string; branch: string } | undefined> {
	const result = await git([
		"-C",
		cwd,
		"rev-parse",
		"--show-toplevel",
		"--show-superproject-working-tree",
		"HEAD^{commit}",
		"--abbrev-ref=loose",
		"HEAD",
		"--",
	]);
	if (result.code !== 0) return undefined;
	// top, commit, branch, `--`: a superproject line, or no branch line (an ambiguous `HEAD`), breaks this shape.
	const [top = "", sha = "", branch = "", end, ...rest] = result.stdout.split("\n").map((line) => line.trim());
	if (end !== "--" || rest.some((line) => line !== "")) return undefined;
	// A detached HEAD prints `HEAD`.
	if (top === "" || !SHA_PATTERN.test(sha) || branch === "" || branch === "HEAD") return undefined;
	return { top, branch };
}

/** Lane ids that already have a `lane/*` branch in `repo`. */
export async function laneIdsOnBranches(repo: string, git: GitRunner = defaultGit): Promise<Set<string>> {
	const listed = await git(["-C", repo, "branch", "--list", "lane/*", "--format=%(refname:short)"]);
	if (listed.code !== 0) throw new Error(`git branch --list failed in ${repo}: ${listed.stderr.trim().slice(0, 160)}`);
	return new Set(
		listed.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.startsWith("lane/"))
			.map((line) => line.slice("lane/".length)),
	);
}

/** The smallest `L-<day>-NN` (NN from `start`, default 01) that `taken` does not claim. */
export function nextLaneId(day: string, taken: (laneId: string) => boolean, start = 1): string {
	for (let seq = start; ; seq += 1) {
		const laneId = `L-${day}-${String(seq).padStart(2, "0")}`;
		if (!taken(laneId)) return laneId;
	}
}
