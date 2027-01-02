import { existsSync } from "node:fs";
import { redactThenClip } from "../redact";
import type { LandHooks } from "./land";

/**
 * Which ignored files a lane's cleanup must not delete unseen when its worktree is removed after a merge: everything
 * git ignores except rebuilt output (dependency, build and cache directories) and harness state.
 */

const LINE_MAX = 200;

/** `git ls-files` listing every path git ignores in a worktree; a wholly ignored directory is one `dir/` line. */
const FILE_LIST_ARGS = ["ls-files", "--others", "--ignored", "--exclude-standard"];
const IGNORED_LIST_ARGS = [...FILE_LIST_ARGS, "--directory"];
/** Ignored paths a cleanup may delete: dependency, build and cache output that is made again from the sources. */
const REBUILT_DIRS = new Set([
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".cache",
	".turbo",
	".next",
	"dist",
	"build",
	"target",
	"coverage",
]);
const REBUILT_FILE = /(?:\.pyc|\.pyo|\.tsbuildinfo|(?:^|\/)(?:\.DS_Store|next-env\.d\.ts))$/;
const KEPT_SHOWN = 5;

const HARNESS_STATE = ["doc/boulder.json", "doc/ulw-execute", "doc/super-run", "pr-body.md"];
const isHarnessState = (path: string): boolean =>
	HARNESS_STATE.some((state) => path.replace(/\/$/, "") === state || path.startsWith(`${state}/`));
const isRebuilt = (path: string): boolean =>
	REBUILT_FILE.test(path) || path.split("/").some((p) => REBUILT_DIRS.has(p));
const pathsOf = (listing: string): string[] =>
	listing
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !isHarnessState(line) && !isRebuilt(line));

/**
 * The paths of an `IGNORED_LIST_ARGS` listing a cleanup must not delete unseen (a `.env`, local data, a worker's
 * notes): every ignored path but rebuilt output and harness state. A directory line that holds harness state
 * (`doc/`) is replaced by its files (`relist` lists it without `--directory`); one that cannot be listed stays kept.
 */
async function keptIgnoredOf(listing: string, relist: (dir: string) => Promise<string | undefined>): Promise<string[]> {
	const kept: string[] = [];
	for (const path of pathsOf(listing)) {
		const inner =
			path.endsWith("/") && HARNESS_STATE.some((state) => state.startsWith(path)) ? await relist(path) : undefined;
		kept.push(...(inner === undefined ? [path] : pathsOf(inner)));
	}
	return kept;
}

/** Why the worktree stays: the kept ignored paths (count and the first few). */
export function keptReason(kept: string[], where: string): string {
	return `git이 무시하는 파일 ${kept.length}건(${redactThenClip(kept.slice(0, KEPT_SHOWN).join("; "), LINE_MAX)}${kept.length > KEPT_SHOWN ? "; …" : ""})이 있어 worktree를 지우지 않았습니다: ${where} — 옮길 것을 옮긴 뒤 손으로 지우세요`;
}

/**
 * The ignored paths of `dir` a cleanup must not delete unseen, or why git could not list them. No worktree at `dir` is
 * an empty list; a failed `git ls-files` is an error (never an empty list a caller would delete on).
 */
export async function keptIgnoredPaths(
	git: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
	dir: string,
): Promise<{ ok: true; paths: string[] } | { ok: false; reason: string }> {
	if (!existsSync(dir)) return { ok: true, paths: [] };
	const listed = await git(["-C", dir, ...IGNORED_LIST_ARGS]);
	if (listed.code !== 0)
		return {
			ok: false,
			reason: `git ls-files 실패(${dir}): ${redactThenClip(listed.stderr.trim().split("\n")[0] ?? "", LINE_MAX)} — worktree를 지우지 않았습니다. 확인 뒤 손으로 지우세요`,
		};
	const kept = await keptIgnoredOf(listed.stdout, async (sub) => {
		const inner = await git(["-C", dir, ...FILE_LIST_ARGS, "--", sub]);
		return inner.code === 0 ? inner.stdout : undefined;
	});
	return { ok: true, paths: kept };
}

/**
 * Why a cleanup must leave `worktree` for the ignored files in it; `undefined` = nothing of them is lost with it (none
 * are kept, or a lone root `PROGRESS.md` that `archiveProgress` kept). A refusal preserves the lane's evidence first.
 */
export async function keptIgnoredRefusal(
	git: Parameters<typeof keptIgnoredPaths>[0],
	worktree: string,
	hooks: Pick<LandHooks, "preserveEvidence" | "archiveProgress">,
): Promise<string | undefined> {
	const ignored = await keptIgnoredPaths(git, worktree);
	if (!ignored.ok) {
		await hooks.preserveEvidence?.();
		return ignored.reason;
	}
	const kept = ignored.paths;
	if (kept.length === 0) return undefined;
	const archive = kept.length === 1 && kept[0] === "PROGRESS.md" ? hooks.archiveProgress : undefined;
	const archived = await archive?.();
	if (archived?.ok) return undefined;
	await hooks.preserveEvidence?.();
	return `${keptReason(kept, worktree)}${archived === undefined ? "" : ` (보관 실패: ${archived.reason})`}`;
}
