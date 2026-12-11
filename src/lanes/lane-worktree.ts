// 작업 레인의 worktree 시작: 새 worktree의 HEAD(baseSha)와 레인 cwd를 host ops로 만든다.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { TaskHostOps } from "../tasks/host";
import { LaneInputError } from "./manager-constants";
import { resolveBaseSha } from "./verify";

function isWithin(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Verifies every existing path prefix of `target` under `worktree` stays within the worktree's realpath (blocking
 * symlink escapes and non-directory blockers before `mkdir -p` runs) and returns `realpathSync(worktree)`.
 */
function assertSafeSubtree(worktree: string, target: string): string {
	let root: string;
	try {
		root = realpathSync(worktree);
	} catch {
		throw new Error(`cannot resolve worktree ${worktree}`);
	}
	if (target === worktree) return root;
	if (!isWithin(worktree, target)) throw new LaneInputError(`worktree 하위 경로가 worktree 밖을 가리킵니다: ${target}`);
	let current = worktree;
	for (const part of relative(worktree, target).split(sep).filter(Boolean)) {
		current = join(current, part);
		const stat = lstatSync(current, { throwIfNoEntry: false });
		if (stat === undefined) break;
		if (stat.isSymbolicLink()) {
			let resolved: string;
			try {
				resolved = realpathSync(current);
			} catch {
				throw new LaneInputError(`worktree 하위 경로에 깨진 심볼릭 링크가 있습니다: ${current}`);
			}
			if (!isWithin(root, resolved)) {
				throw new LaneInputError(`worktree 하위 경로가 worktree 밖을 가리킵니다: ${current}`);
			}
			if (!statSync(resolved).isDirectory()) {
				throw new LaneInputError(`worktree 하위 경로가 디렉터리가 아닙니다: ${current}`);
			}
		} else if (!stat.isDirectory()) {
			throw new LaneInputError(`worktree 하위 경로가 디렉터리가 아닙니다: ${current}`);
		}
	}
	return root;
}

/** Creates an untracked sub directory of a fresh worktree (`mkdirSync`'s host-ops twin; a lane at the top
 * level needs nothing). Throws when it could not be made: the lane would start in a missing cwd. */
export async function ensureLaneDir(ops: TaskHostOps, worktree: string, dir: string): Promise<void> {
	if (dir === worktree) return;
	const run = await ops.runCheck({ worktree, argv: ["mkdir", "-p", dir], timeoutMs: 20_000 });
	if (run.timedOut || (run.code ?? 1) !== 0)
		throw new Error(`worktree 하위 디렉터를 만들지 못했습니다: ${dir}${run.timedOut ? " (시간 초과)" : ""}`);
}

/** Creates the lane's worktree. Throws when git refuses: the start never inserts a row for that, and the caller has
 * nothing to clean up yet. */
export async function makeLaneWorktree(
	ops: TaskHostOps,
	repo: string,
	worktree: string,
	branch: string,
): Promise<void> {
	const made = await ops.createWorktree({ repo, worktree, branch });
	if (!made.ok) throw new LaneInputError(`레인 worktree를 만들지 못했습니다: ${made.error}`);
}

/** Reads where the lane works once the worktree exists: its HEAD is the lane's `baseSha`, and an untracked sub
 * directory of the repository is made in the worktree (an empty one changes no git status). Throws when the cwd or
 * HEAD cannot be read, or when the checked-out `sub` escapes the worktree via a symlink: the caller must clean the
 * worktree up (it exists already). */
export async function laneHeadOf(
	ops: TaskHostOps,
	worktree: string,
	sub: string,
): Promise<{ baseSha: string; laneCwd: string }> {
	const baseSha = await resolveBaseSha(worktree);
	if (baseSha === undefined) throw new Error(`cannot read HEAD of the new worktree ${worktree}`);
	const laneCwd = sub === "" ? worktree : join(worktree, sub);
	const root = assertSafeSubtree(worktree, laneCwd);
	await ensureLaneDir(ops, worktree, laneCwd);
	if (laneCwd !== worktree) {
		let realCwd: string;
		try {
			realCwd = realpathSync(laneCwd);
		} catch {
			throw new LaneInputError(`worktree 하위 경로를 확인할 수 없습니다: ${laneCwd}`);
		}
		if (!isWithin(root, realCwd) || !statSync(realCwd).isDirectory()) {
			throw new LaneInputError(`worktree 하위 경로가 worktree 밖을 가리킵니다: ${laneCwd}`);
		}
	}
	return { baseSha, laneCwd };
}
