/**
 * Remote VCS write rules for `handoff-risk.ts`: default-branch pushes, `--all`/`--branches` pushes,
 * `gh pr merge`, `gh release create/delete`, and mutating `gh api` calls.
 */

export interface RemoteWriteHit {
	rule: string;
	start: number;
	end: number;
}

export const REMOTE_WRITE_HIGH_RISK_RULES = [
	"git_push_protected",
	"git_push_all_branches",
	"gh_pr_merge",
	"gh_release",
	"gh_api_write",
] as const;

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `git push … <protected branch>`: the branch as a whole ref word (`main`, `HEAD:main`, `+main`, `refs/heads/main`).
 * A hit runs from the verb to the end of the first protected ref.
 */
export function pushesProtected(line: string, branches: readonly string[], segmentPattern: string): RemoteWriteHit[] {
	if (branches.length === 0) return [];
	const names = branches.map(escapeRegExp).join("|");
	const ref = new RegExp(`(?<![\\w./-])(?:refs/heads/)?(?:${names})(?![\\w./-])`, "i");
	const hits: RemoteWriteHit[] = [];
	for (const match of line.matchAll(new RegExp(`\\bgit\\s+push\\b(${segmentPattern})`, "gi"))) {
		const segment = match[1] ?? "";
		const found = ref.exec(segment);
		if (found === null) continue;
		const segmentAt = match.index + match[0].length - segment.length;
		hits.push({ rule: "git_push_protected", start: match.index, end: segmentAt + found.index + found[0].length });
	}
	return hits;
}

const GH_REPO_OPT = "(?:(?:-R|--repo)(?:\\s+|=)[^\\s;&|`\\n]+\\s+)*";
const GH_SUB_OPTS = "(?:\\s+-[^\\s;&|`\\n]+(?:\\s+[^\\s;&|`\\n-]+)?)*?\\s+";
const GH_PR_MERGE = new RegExp(`\\bgh\\s+${GH_REPO_OPT}pr${GH_SUB_OPTS}merge\\b`, "gi");
const GH_RELEASE = new RegExp(`\\bgh\\s+${GH_REPO_OPT}release${GH_SUB_OPTS}(?:create|delete)\\b`, "gi");
const GH_API_WRITE_METHOD = /(?:^|\s)(?:-X|--method)(?:\s+|=)?["']?(?:post|put|patch|delete)\b/i;
const GH_API_READ_METHOD = /(?:^|\s)(?:-X|--method)(?:\s+|=)?["']?(?:get|head)\b/i;
const GH_API_FIELD_FLAG = /(?:^|\s)(?:-[fF]|--field|--raw-field|--input)(?:[\s=]|$)/;
const PUSH_DRY_RUN = /(?:^|\s)(?:--dry-run|-n)(?=\s|$)/i;
const PUSH_ALL_BRANCHES = /(?:^|\s)(?:--all|--branches)(?![\w-])/i;

/**
 * Matches remote repository writes (`git push --all/--branches`, `gh pr merge`, `gh release create/delete`,
 * mutating `gh api`) within one line's command segments.
 */
export function remoteWriteHits(text: string, blanked: string, segmentPattern: string): RemoteWriteHit[] {
	const hits: RemoteWriteHit[] = [];
	for (const match of blanked.matchAll(new RegExp(`\\bgit\\s+push\\b(${segmentPattern})`, "gi"))) {
		const segment = match[1] ?? "";
		if (PUSH_DRY_RUN.test(segment)) continue;
		const flag = PUSH_ALL_BRANCHES.exec(segment);
		if (flag === null) continue;
		const segmentAt = match.index + match[0].length - segment.length;
		hits.push({ rule: "git_push_all_branches", start: match.index, end: segmentAt + flag.index + flag[0].length });
	}
	for (const [rule, pattern] of [
		["gh_pr_merge", GH_PR_MERGE],
		["gh_release", GH_RELEASE],
	] as const) {
		for (const match of text.matchAll(pattern)) {
			hits.push({ rule, start: match.index, end: match.index + match[0].length });
		}
	}
	for (const match of text.matchAll(new RegExp(`\\bgh\\s+${GH_REPO_OPT}api\\b(${segmentPattern})`, "gi"))) {
		const segment = match[1] ?? "";
		const segmentAt = match.index + match[0].length - segment.length;
		const methodHit = GH_API_WRITE_METHOD.exec(segment);
		const mutationHit = /\bgraphql\b/i.test(segment) ? /\bmutation\b/i.exec(segment) : null;
		const fieldHit =
			!/\bgraphql\b/i.test(segment) && !GH_API_READ_METHOD.test(segment) ? GH_API_FIELD_FLAG.exec(segment) : null;
		const hit = methodHit ?? mutationHit ?? fieldHit;
		if (hit !== null)
			hits.push({ rule: "gh_api_write", start: match.index, end: segmentAt + hit.index + hit[0].length });
	}
	return hits;
}
