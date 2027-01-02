import {
	CODE_EXT,
	type IntegrityRefusal,
	type LaneDiffRange,
	LaneDiffUnavailable,
	laneRange,
	retiresFile,
	unquoteGitPath,
} from "./integrity";
import { type OldBlockAt, oldBlockLookup } from "./old-block-lookup";
import { cappedDiffGit, failureLine, GitOutputCapError, type GitRunner, nestedRepos } from "./verify";

/** The most a lane's per-file diffs add up to, the most change bundles read, and the longest the reading may take. */
export const LANE_DIFF_TOTAL_MAX_BYTES = 8 * 1024 * 1024;
export const LANE_DIFF_MAX_FILES = 2000;
export const LANE_DIFF_TOTAL_MS = 60_000;

export interface LaneDiffLimits {
	totalMaxBytes: number;
	maxFiles: number;
	totalMs: number;
	now: () => number;
}

const DEFAULT_LIMITS: LaneDiffLimits = {
	totalMaxBytes: LANE_DIFF_TOTAL_MAX_BYTES,
	maxFiles: LANE_DIFF_MAX_FILES,
	totalMs: LANE_DIFF_TOTAL_MS,
	now: () => Date.now(),
};

/** What was read of a lane's diff and the changed code files it could not read (named by their path). */
export interface LaneDiff {
	diff: string;
	unread: string[];
	/** Block-comment lookup of the diff's old side (`oldBlockLookup`), when a deleted guard word made it worth reading. */
	oldBlockAt?: OldBlockAt;
}

/** The paths one change touched: old and new for a rename or copy, else the one path. */
type Bundle = string[];

/** `git diff --name-status -z` output as bundles; undefined when it does not parse. */
function parseNameStatus(out: string): Bundle[] | undefined {
	const parts = out.split("\0");
	if (parts.at(-1) === "") parts.pop();
	const bundles: Bundle[] = [];
	for (let i = 0; i < parts.length; ) {
		const status = parts[i++] as string;
		const count = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
		const paths = parts.slice(i, i + count);
		if (status === "" || paths.length < count || paths.some((path) => path === "")) return undefined;
		bundles.push(paths);
		i += count;
	}
	return bundles;
}

/** A header's path text as its paths: git quotes a path holding a space, so only all-quoted text is split. */
function headerPaths(text: string): string[] {
	const paths: string[] = [];
	let i = 0;
	while (i < text.length) {
		if (text[i] !== '"') return [unquoteGitPath(text)];
		let end = i + 1;
		while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
		if (end >= text.length) return [unquoteGitPath(text)];
		paths.push(unquoteGitPath(text.slice(i, end + 1)));
		i = end + 1;
		while (text[i] === " ") i += 1;
	}
	return paths.length === 0 ? [unquoteGitPath(text)] : paths;
}

/**
 * Whether a per-file read is the bundle's own: at least one `diff --git` header, and the `diff --git`, `---` and `+++`
 * headers (before a hunk, where such a line is content) name the bundle's paths — the old and new for a rename, and
 * `/dev/null` for an added or deleted side. A `:`-leading path read as pathspec magic names another file or nothing;
 * any other header path, or a header that does not parse, leaves the read unknown.
 */
function headersMatchBundle(part: string, bundle: Bundle): boolean {
	const old = bundle[0] as string;
	const last = bundle.at(-1) as string;
	const files = new Set(bundle.map((path) => `a/${path} b/${path}`));
	files.add(`a/${old} b/${last}`);
	const oldSides = new Set([`a/${old}`, "/dev/null"]);
	const newSides = new Set([`b/${last}`, "/dev/null"]);
	let sawFile = false;
	let inHunk = false;
	let afterOld = false;
	for (const line of part.split("\n")) {
		if (line.startsWith("diff --git ")) {
			if (afterOld) return false;
			const paths = headerPaths(line.slice("diff --git ".length));
			if (!files.has(paths.join(" "))) return false;
			sawFile = true;
			inHunk = false;
		} else if (line.startsWith("@@")) {
			inHunk = true;
			afterOld = false;
		} else if (!inHunk && line.startsWith("--- ")) {
			if (!oldSides.has(headerPaths(line.slice(4)).join(" "))) return false;
			afterOld = true;
		} else if (!inHunk && line.startsWith("+++ ")) {
			if (!afterOld || !newSides.has(headerPaths(line.slice(4)).join(" "))) return false;
			afterOld = false;
		}
	}
	return sawFile && !afterOld;
}

/** Repository settings must not change what is read: renames are detected and the headers keep their `a/` `b/` form. */
const DIFF_OPTIONS = ["--no-ext-diff", "--no-textconv", "--text", "-M", "--src-prefix=a/", "--dst-prefix=b/"];

/** The old paths of the diff's renames that take a file out of what runs (`retiresFile`). */
function retiredPaths(diff: string): string[] {
	// Header lines only: a hunk line starts with a space, `+`, `-` or a backslash.
	const renames = diff.matchAll(/^rename from (.+)\nrename to (.+)$/gm);
	return [...renames].flatMap(([, from = "", to = ""]) => {
		const old = unquoteGitPath(from);
		return retiresFile(old, unquoteGitPath(to)) ? [old] : [];
	});
}

/**
 * `git diff <from>..sha` of the lane's repository (see `laneRange` for `from`; "" when the lane records no base). A
 * repository, base or diff that cannot be read, and a repository nested in the work tree (its changes are not in the
 * outer diff), throw `LaneDiffUnavailable`. A diff over the output cap is read again one changed code file at a time
 * (renames with both paths, so their deleted lines come along; a read whose headers name another file is not that
 * file's diff and stays unknown). A rename that retires a file (`retiresFile`) also gets the old path's own diff, its
 * whole deletion. A file that cannot be read this way, or one the total limits stop short of, is returned in `unread`.
 */
export async function collectLaneDiff(
	laneCwd: string,
	range: LaneDiffRange,
	sha: string,
	git: GitRunner = cappedDiffGit,
	limits: LaneDiffLimits = DEFAULT_LIMITS,
): Promise<LaneDiff> {
	// A call that does not answer (timeout, spawn failure) is unreadable; an over-cap one is read file by file.
	const run: GitRunner = (args) =>
		git(args).catch((error: unknown) => {
			if (error instanceof GitOutputCapError) throw error;
			throw new LaneDiffUnavailable(`git 실패: ${error instanceof Error ? error.message : String(error)}`);
		});
	const resolved = await laneRange(laneCwd, range, sha, run);
	if (resolved.from === undefined) return { diff: "", unread: [] };
	// A repository nested in the work tree is no part of the outer repository's diff: its changes would go unread.
	const nested = await nestedRepos(resolved.root, run);
	if ("failed" in nested) throw new LaneDiffUnavailable(nested.failed);
	if (nested.length > 0)
		throw new LaneDiffUnavailable(
			`레인 작업 트리 안에 별도 .git 저장소가 있어 diff를 읽을 수 없습니다: ${nested.slice(0, 10).join(", ")}`,
		);
	const span = `${resolved.from}..${sha}`;
	// Literal pathspecs: a file named `:x.ts` is that file, not a pathspec magic that reads another one (or nothing).
	// `diff.orderFile` naming a missing file makes every diff fail.
	const config = ["-c", "core.quotepath=false", "-c", "diff.orderFile=/dev/null"];
	const base = ["-C", resolved.root, ...config, "--literal-pathspecs"];
	// An old file that cannot be read (or is over the git output cap) is just unknown: the classifier reads line by line.
	const readOld = async (path: string): Promise<string | undefined> => {
		const shown = await run([...base, "show", `${resolved.from}:${path}`]).catch(() => undefined);
		return shown?.code === 0 ? shown.stdout : undefined;
	};
	const withLookup = async (read: LaneDiff): Promise<LaneDiff> => {
		const oldBlockAt = await oldBlockLookup(read.diff, readOld);
		return oldBlockAt === undefined ? read : { ...read, oldBlockAt };
	};
	let whole: string | undefined;
	try {
		const diff = await run([...base, "diff", ...DIFF_OPTIONS, span, "--no-color", "--unified=0"]);
		if (diff.code !== 0) throw new LaneDiffUnavailable(`git diff 실패: ${failureLine(diff)}`);
		whole = diff.stdout;
	} catch (error) {
		if (!(error instanceof GitOutputCapError)) throw error;
	}
	let bundles: Bundle[];
	if (whole !== undefined) bundles = retiredPaths(whole).map((path) => [path]);
	else {
		const listed = await run([
			...base,
			"diff",
			"--name-status",
			"-z",
			"--no-ext-diff",
			"--no-textconv",
			"-M",
			span,
		]).catch((error: unknown) => {
			throw new LaneDiffUnavailable(error instanceof Error ? error.message : String(error));
		});
		const parsed = listed.code === 0 ? parseNameStatus(listed.stdout) : undefined;
		if (parsed === undefined)
			throw new LaneDiffUnavailable(`레인의 변경 목록을 읽지 못했습니다: ${failureLine(listed)}`);
		bundles = parsed.flatMap((bundle) => {
			const [old, renamed] = bundle as [string, string?];
			return renamed !== undefined && retiresFile(old, renamed) ? [bundle, [old]] : [bundle];
		});
	}
	const started = limits.now();
	const chunks: string[] = whole === undefined ? [] : [whole];
	const unread: string[] = [];
	let total = 0;
	let reads = 0;
	let stopped = false;
	for (const bundle of bundles) {
		if (!bundle.some((path) => CODE_EXT.test(path))) continue;
		const name = bundle.at(-1) as string;
		if (!stopped && (reads >= limits.maxFiles || limits.now() - started >= limits.totalMs)) stopped = true;
		if (stopped) {
			unread.push(name);
			continue;
		}
		reads += 1;
		try {
			const part = await run([...base, "diff", ...DIFF_OPTIONS, span, "--no-color", "--unified=0", "--", ...bundle]);
			if (part.code !== 0) throw new Error(`git diff exit ${part.code}`);
			if (!headersMatchBundle(part.stdout, bundle)) throw new Error("diff headers name another file");
			if (total + part.stdout.length > limits.totalMaxBytes) {
				stopped = true;
				unread.push(name);
				continue;
			}
			total += part.stdout.length;
			chunks.push(part.stdout);
		} catch {
			unread.push(name);
		}
	}
	return withLookup({ diff: chunks.join(""), unread });
}

/** A completion claim must not carry changes to a work-coordination file: the lane system's shared ledger, not the work. */
const COORDINATION_FILE = /(?:^|\/)doc\/boulder\.json$/;

/**
 * A unified diff's tracked changes to a coordination file: its header pair (`--- a/…` before `+++ b/…`, headers only
 * before the first `@@`) with at least one hunk, so a pure rename or mode flip is not one. Either the old or the new
 * path matching refuses: a rename away is a change to the coordination file, and so is a rename onto it. Each path
 * refuses once.
 */
export function coordinationRefusals(diff: string): IntegrityRefusal[] {
	const refusals: IntegrityRefusal[] = [];
	const told = new Set<string>();
	const refuse = (path: string): void => {
		if (!COORDINATION_FILE.test(path) || told.has(path)) return;
		told.add(path);
		refusals.push({
			category: "coordination_file_change",
			excerpt: `${path}: 조정 상태 파일`,
			remedy:
				"doc/boulder.json은 작업 조정 파일입니다: 브랜치의 커밋에서 그 파일 변경을 되돌리세요(base 내용으로 복원). 조정 상태는 브랜치 밖에서 갱신됩니다.",
		});
	};
	const lines = diff.split("\n");
	let inHunk = false;
	// A header pair whose file has not shown a hunk yet: the refusal waits for one.
	let pending: { oldPath: string; newPath: string } | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		const next = lines[i + 1] as string | undefined;
		if (line.startsWith("diff ")) {
			inHunk = false;
			pending = undefined;
		} else if (line.startsWith("@@")) {
			inHunk = true;
			if (pending !== undefined) {
				refuse(pending.oldPath);
				refuse(pending.newPath);
				pending = undefined;
			}
		} else if (!inHunk && line.startsWith("--- ") && next?.startsWith("+++ ")) {
			const oldPath = unquoteGitPath(line.slice(4)).replace(/^[ab]\//, "");
			const newPath = unquoteGitPath(next.slice(4)).replace(/^[ab]\//, "");
			pending = { oldPath, newPath };
			i += 1;
		}
	}
	return refusals;
}
