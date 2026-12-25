import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, sep } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { NO_REPLACE_ENV } from "../git-safe";
import { buildChildEnv } from "../omp/env";
import { branchProblem } from "../ref-safety";
import type { LaneExternalPr } from "../store/lane-meta";
import { oneLine } from "./docs";
import { runTreeProc } from "./proc-runner";
import { failureLine } from "./verify";

/**
 * Publishing a closed lane's work as a GitHub pull request: the push to the
 * gh login's fork (never `--force`, never the upstream itself) and `gh pr create`, or the open PR of that fork's
 * branch when there is one. Every call takes the caller's abort signal: a stopping core kills git and gh.
 */

export interface ProcResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs one program (`argv` without the program name) in `cwd`; rejects when it cannot run, timed out or was aborted. */
export type ProcRunner = (argv: string[], options: { cwd: string; signal: AbortSignal }) => Promise<ProcResult>;

/** git and gh as the publish runs them (test seam: a local bare remote and a fake gh). */
export interface PrTools {
	git: ProcRunner;
	gh: ProcRunner;
}

/** A push or a PR call may wait on the network far longer than a local query. */
const PR_TIMEOUT_MS = 120_000;
const REASON_MAX = 300;
const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TITLE_MAX = 200;
export const DEFAULT_PR_BODY_FILE = "pr-body.md";

/** The parent env minus any `GIT_*` that could point git (or gh's git calls) at another repository or index. */
function envWithoutGit(): Record<string, string | undefined> {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
}

/** `git`/`gh` with the bot's secrets and any inherited `GIT_*` kept out of the environment, killed on abort or after `PR_TIMEOUT_MS`. */
function spawnRunner(program: string): ProcRunner {
	return async (argv, { cwd, signal }) => {
		if (signal.aborted) throw new Error(`${program} aborted`);
		const result = await runTreeProc([program, ...argv], {
			cwd,
			env: buildChildEnv(
				{ ...NO_REPLACE_ENV, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", LC_ALL: "C" },
				envWithoutGit(),
			),
			signal,
			timeoutMs: PR_TIMEOUT_MS,
			program,
		});
		if (result.cause !== undefined) throw new Error(`${program} ${result.cause}`);
		return result;
	};
}

export const defaultPrTools: PrTools = { git: spawnRunner("git"), gh: spawnRunner("gh") };

/** `failureLine` of a failed git/gh call: gh says `failed` where git says `error`. */
const ghFailureLine = (result: ProcResult): string =>
	failureLine(result, { telling: /rejected|error|fatal|denied|failed/i });

/** A GitHub `owner/name`. */
export const isGithubRepo = (value: string): boolean => GITHUB_REPO.test(value);

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const GITHUB_REMOTE_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:"]);
const SCP_REMOTE = /^(?:[^@/\\:\s]+@)?([^/\\:\s]+):(.+)$/;

function normalizeGithubSlug(rawPath: string): string | undefined {
	const slug = rawPath
		.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "");
	if (!GITHUB_REPO.test(slug)) return undefined;
	const [, name] = slug.split("/");
	return name === "." || name === ".." ? undefined : slug;
}

/** `owner/name` of a GitHub remote URL (`https`, `http`, `ssh://`, `git://` or scp-like ssh on `github.com` / `ssh.github.com`); `undefined` for anything else. */
export function githubRepoOfUrl(url: string): string | undefined {
	const value = url.trim();
	if (value === "" || /[\s\p{Cc}]/u.test(value)) return undefined;
	if (value.includes("://")) {
		let parsed: URL;
		try {
			parsed = new URL(value);
		} catch {
			// catch-ok: malformed remote URL returns undefined
			return undefined;
		}
		if (!GITHUB_REMOTE_PROTOCOLS.has(parsed.protocol)) return undefined;
		const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
		if (host !== "github.com" && (host !== "ssh.github.com" || parsed.protocol !== "ssh:")) return undefined;
		if (parsed.search !== "" || parsed.hash !== "") return undefined;
		return normalizeGithubSlug(parsed.pathname);
	}
	if (/^file:/i.test(value) || /^[a-zA-Z]:[\\/]/.test(value)) return undefined;
	const scp = SCP_REMOTE.exec(value);
	if (scp === null) return undefined;
	const host = (scp[1] ?? "").toLowerCase().replace(/\.$/, "");
	const rawPath = scp[2] ?? "";
	if (host !== "github.com" && host !== "ssh.github.com") return undefined;
	if (/[?#]/.test(rawPath)) return undefined;
	return normalizeGithubSlug(rawPath);
}

/** `jabbu_work_start` `externalPr` (and `!pr`) as given: every field optional, each checked for shape. */
export interface ExternalPrInput {
	repo?: string;
	base?: string;
	bodyFile?: string;
	title?: string;
	pushRemote?: string;
	branch?: string;
}

const INPUT_KEYS = ["repo", "base", "bodyFile", "title", "pushRemote", "branch"] as const;

/** A repository-relative path that stays inside the repository; `undefined` when it would not. */
function relativeInside(path: string): string | undefined {
	if (path.trim() === "" || isAbsolute(path)) return undefined;
	const normalized = normalize(path);
	return normalized === ".." || normalized.startsWith("../") || normalized === "." ? undefined : normalized;
}

export function parseExternalPrInput(
	value: unknown,
): { ok: true; value: ExternalPrInput | undefined } | { ok: false; problem: string } {
	if (value === undefined) return { ok: true, value: undefined };
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { ok: false, problem: "externalPr는 객체여야 합니다." };
	const record = value as Record<string, unknown>;
	const unknown = Object.keys(record).filter((key) => !(INPUT_KEYS as readonly string[]).includes(key));
	if (unknown.length > 0) return { ok: false, problem: `externalPr에 모르는 키가 있습니다: ${unknown.join(", ")}` };
	const out: ExternalPrInput = {};
	for (const key of INPUT_KEYS) {
		const field = record[key];
		if (field === undefined) continue;
		if (typeof field !== "string" || field.trim() === "")
			return { ok: false, problem: `externalPr.${key}는 비어 있지 않은 문자열이어야 합니다.` };
		out[key] = field.trim();
	}
	if (out.repo !== undefined && !GITHUB_REPO.test(out.repo)) {
		return { ok: false, problem: `externalPr.repo는 GitHub owner/name이어야 합니다: ${out.repo}` };
	}
	for (const key of ["base", "branch"] as const) {
		const ref = out[key];
		const problem = ref === undefined ? undefined : branchProblem(ref);
		if (problem !== undefined)
			return { ok: false, problem: `externalPr.${key}가 브랜치 이름이 아닙니다: ${ref} (${problem})` };
	}
	if (out.pushRemote !== undefined && !REMOTE.test(out.pushRemote)) {
		return { ok: false, problem: `externalPr.pushRemote가 git 원격 이름이 아닙니다: ${out.pushRemote}` };
	}
	if (out.bodyFile !== undefined) {
		const inside = relativeInside(out.bodyFile);
		if (inside === undefined) {
			return { ok: false, problem: `externalPr.bodyFile은 저장소 안 상대경로여야 합니다: ${out.bodyFile}` };
		}
		out.bodyFile = inside;
	}
	if (out.title !== undefined) out.title = cutCodePointSafe(oneLine(out.title), TITLE_MAX);
	return { ok: true, value: out };
}

/**
 * The lane's `externalPr` with defaults filled in: `repo` from the repository's `origin` URL when not given (refused
 * when that is not GitHub), `base` the lane's base branch, `bodyFile` `pr-body.md`, the lane's title, `pr/<laneId>`.
 */
export async function resolveExternalPr(
	input: ExternalPrInput & { prNumber?: number },
	lane: { repoDir: string; baseBranch: string; title: string; laneId: string },
	git: ProcRunner,
	signal: AbortSignal = new AbortController().signal,
): Promise<{ ok: true; value: LaneExternalPr } | { ok: false; problem: string }> {
	let repo = input.repo;
	if (repo === undefined) {
		const origin = await git(["remote", "get-url", "origin"], { cwd: lane.repoDir, signal });
		repo = origin.code === 0 ? githubRepoOfUrl(origin.stdout) : undefined;
		if (repo === undefined) {
			return {
				ok: false,
				problem:
					"origin 원격이 GitHub 저장소가 아니라 PR을 받을 저장소를 알 수 없습니다 — repo(owner/name)를 주세요(레인 스레드면 `!pr owner/name`).",
			};
		}
	}
	return {
		ok: true,
		value: {
			repo,
			base: input.base ?? lane.baseBranch,
			bodyFile: input.bodyFile ?? DEFAULT_PR_BODY_FILE,
			title: input.title ?? lane.title.slice(0, TITLE_MAX).replace(/[\ud800-\udbff]$/u, ""),
			...(input.pushRemote === undefined ? {} : { pushRemote: input.pushRemote }),
			branch: input.branch ?? `pr/${lane.laneId}`,
			...(input.prNumber === undefined ? {} : { prNumber: input.prNumber }),
		},
	};
}

const BODY_MAX_BYTES = 64 * 1024;

/**
 * The PR body file as one snapshot: a regular file whose real path stays inside `worktree`, at most 64KiB. A link
 * out of the worktree or a FIFO is refused (a FIFO would block the event loop; a link would publish another file).
 * `text` is what gets posted, so a swap after this check changes nothing.
 */
export function readPrBody(worktree: string, bodyFile: string): { ok: true; text: string } | Failed {
	const path = join(worktree, bodyFile);
	let fd: number | undefined;
	try {
		const linked = lstatSync(path);
		if (!linked.isFile() && !linked.isSymbolicLink()) return failed(`본문 파일이 일반 파일이 아닙니다: ${bodyFile}`);
		const root = realpathSync(worktree);
		const real = realpathSync(path);
		if (real !== root && !real.startsWith(`${root}${sep}`))
			return failed(`본문 파일이 worktree 밖을 가리킵니다: ${bodyFile}`);
		if (!statSync(real).isFile()) return failed(`본문 파일이 일반 파일이 아닙니다: ${bodyFile}`);
		fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return failed(`본문 파일이 일반 파일이 아닙니다: ${bodyFile}`);
		if (stat.size > BODY_MAX_BYTES) return failed(`본문 파일이 ${BODY_MAX_BYTES / 1024}KiB를 넘습니다: ${bodyFile}`);
		return { ok: true, text: readFileSync(fd, "utf8") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return failed(`본문 파일 없음: \`${bodyFile}\`가 없거나 비어 있습니다.`);
		}
		return failed(`본문 파일을 읽지 못했습니다: ${bodyFile}`);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** The first non-empty line of a PR body text; `undefined` when blank. */
export function firstLineOf(text: string): string | undefined {
	const line = text.split("\n").find((entry) => entry.trim() !== "");
	return line === undefined ? undefined : line.trim();
}

/** Where the PR branch is pushed: the gh login's fork (an existing remote, the named one, or a fork to create). */
export interface PushTarget {
	login: string;
	/** A remote name, or the fork's URL when no remote points at it. */
	remote: string;
	url: string;
	/** No remote points at the fork: `gh repo fork` makes it (after the approval) before the push. */
	fork: boolean;
}

type Failed = { ok: false; reason: string };
const failed = (reason: string): Failed => ({ ok: false, reason: reason.slice(0, REASON_MAX) });

/** Decided before the approval card (it names the push URL); refuses a remote that is the upstream `repo` itself. */
export async function resolvePushTarget(
	tools: PrTools,
	input: { repoDir: string; externalPr: LaneExternalPr; signal: AbortSignal },
): Promise<{ ok: true; value: PushTarget } | Failed> {
	const { repoDir, externalPr, signal } = input;
	const run = { cwd: repoDir, signal };
	const user = await tools.gh(["api", "user", "-q", ".login"], run);
	const login = user.stdout.trim();
	if (user.code !== 0 || !GITHUB_LOGIN.test(login)) return failed(`gh 로그인 확인 실패: ${ghFailureLine(user)}`);
	const name = externalPr.repo.split("/")[1] ?? "";
	const urlOf = async (remote: string): Promise<string | undefined> => {
		const result = await tools.git(["remote", "get-url", remote], run);
		return result.code === 0 ? result.stdout.trim() : undefined;
	};
	let target: PushTarget | undefined;
	if (externalPr.pushRemote !== undefined) {
		const url = await urlOf(externalPr.pushRemote);
		if (url === undefined) return failed(`push 원격 ${externalPr.pushRemote}이 저장소에 없습니다.`);
		const repo = githubRepoOfUrl(url);
		if (repo !== undefined && !sameRepo(repo, `${login}/${name}`) && !sameRepo(repo, externalPr.repo))
			return failed(`push 원격 ${externalPr.pushRemote}(${repo})이(가) ${login}/${name} 포크가 아님 — push하지 않음`);
		target = { login, remote: externalPr.pushRemote, url, fork: false };
	} else {
		const remotes = await tools.git(["remote"], run);
		if (remotes.code !== 0) return failed(`git remote 실패: ${ghFailureLine(remotes)}`);
		for (const remote of remotes.stdout.split("\n").map((line) => line.trim())) {
			if (remote === "") continue;
			const url = await urlOf(remote);
			const repo = url === undefined ? undefined : githubRepoOfUrl(url);
			if (url !== undefined && repo !== undefined && sameRepo(repo, `${login}/${name}`)) {
				target = { login, remote, url, fork: false };
				break;
			}
		}
		const forkUrl = `https://github.com/${login}/${name}.git`;
		target ??= { login, remote: forkUrl, url: forkUrl, fork: true };
	}
	const pointsAt = githubRepoOfUrl(target.url);
	if (pointsAt !== undefined && sameRepo(pointsAt, externalPr.repo)) {
		return failed(`upstream에 직접 push하지 않음 (${target.remote} → ${externalPr.repo})`);
	}
	return { ok: true, value: target };
}

/** An open PR of the repository as `gh` lists it. */
export interface OpenPr {
	number: number;
	url: string;
	headRefName: string;
	headRefOid: string;
	owner: string;
	base: string;
	/** A draft PR is never adopted: it cannot be merged until undrafted. */
	draft: boolean;
}

/**
 * What the publish does (decided before the approval card, which names it): a new PR, or the update of an open PR of
 * the login's own fork — `push` false when the lane commit is in its head already (nothing goes out).
 */
export type PrPlan = { kind: "new" } | { kind: "update"; pr: OpenPr; push: boolean };

const PR_FIELDS = "number,url,state,headRefName,headRefOid,headRepositoryOwner,baseRefName,isDraft";

function openPrOf(entry: unknown): OpenPr | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const record = entry as Record<string, unknown>;
	const owner = (record.headRepositoryOwner as { login?: unknown } | undefined)?.login;
	const { number, url, headRefName, headRefOid, baseRefName } = record;
	if (
		typeof number !== "number" ||
		typeof url !== "string" ||
		typeof headRefName !== "string" ||
		typeof headRefOid !== "string" ||
		typeof owner !== "string" ||
		typeof baseRefName !== "string" ||
		branchProblem(headRefName) !== undefined
	) {
		return undefined;
	}
	return { number, url, headRefName, headRefOid, owner, base: baseRefName, draft: record.isDraft === true };
}

/** `gh` JSON output, or why it could not be read. */
async function ghJson(tools: PrTools, argv: string[], run: { cwd: string; signal: AbortSignal }) {
	const result = await tools.gh(argv, run);
	if (result.code !== 0) return failed(`gh ${argv.slice(0, 2).join(" ")} 실패: ${ghFailureLine(result)}`);
	try {
		return { ok: true as const, value: JSON.parse(result.stdout) as unknown };
	} catch {
		return failed(`gh ${argv.slice(0, 2).join(" ")} 출력을 읽지 못했습니다: ${result.stdout.slice(0, 120)}`);
	}
}

/**
 * How the lane commit `sha` stands to an open PR's head, read after fetching that head from the push remote:
 * `contains` (the head has it already), `behind` (a fast-forward reaches it), `diverged`, or `unknown` (the head
 * could not be fetched).
 */
async function relationTo(
	tools: PrTools,
	input: { worktree: string; remote: string; pr: OpenPr; sha: string; signal: AbortSignal },
): Promise<"contains" | "behind" | "diverged" | "unknown"> {
	const run = { cwd: input.worktree, signal: input.signal };
	const fetched = await tools.git(
		["fetch", "--no-tags", "--no-write-fetch-head", input.remote, `refs/heads/${input.pr.headRefName}`],
		run,
	);
	// A failed fetch leaves stale objects behind: the head's state is unknown, not "contains" — the doc comment's
	// `unknown` ("the head could not be fetched") is the safe answer, and the push itself is fast-forward-only.
	if (fetched.code !== 0) return "unknown";
	const oid = input.pr.headRefOid;
	if (!/^[0-9a-f]{40}$/.test(oid)) return "unknown";
	if ((await tools.git(["cat-file", "-e", `${oid}^{commit}`], run)).code !== 0) return "unknown";
	if ((await tools.git(["merge-base", "--is-ancestor", input.sha, oid], run)).code === 0) return "contains";
	if ((await tools.git(["merge-base", "--is-ancestor", oid, input.sha], run)).code === 0) return "behind";
	return "diverged";
}

/** `gh pr list` of open PRs: 100 rows, since gh's default 30 drops the oldest open PRs first. */
function prListArgs(repo: string, filter: string[]): string[] {
	return ["pr", "list", "--repo", repo, ...filter, "--state", "open", "--limit", "100", "--json", PR_FIELDS];
}

/**
 * Which PR the publish continues (설계 3-7): ① `externalPr.prNumber` (open, the login's own), ② the login's open PRs
 * on `base` whose head is related to the lane commit either way (two or more: none is picked, the owner names one),
 * ③ the login's open PR of `branch`. A picked PR the lane commit diverged from is refused (no force push).
 */
export async function planPr(
	tools: PrTools,
	input: {
		repoDir: string;
		worktree: string;
		externalPr: LaneExternalPr;
		target: PushTarget;
		sha: string;
		signal: AbortSignal;
	},
): Promise<{ ok: true; value: PrPlan } | Failed> {
	const { externalPr: pr, target, signal } = input;
	const run = { cwd: input.repoDir, signal };
	const relation = (open: OpenPr) =>
		relationTo(tools, { worktree: input.worktree, remote: target.remote, pr: open, sha: input.sha, signal });
	const own = (open: OpenPr | undefined): open is OpenPr => open !== undefined && sameRepo(open.owner, target.login);
	/** The login's own non-draft PR on this lane's base — the only kind the publish adopts. */
	const adoptable = (open: OpenPr | undefined): open is OpenPr => own(open) && open.base === pr.base && !open.draft;
	let picked: OpenPr | undefined;
	let known: Awaited<ReturnType<typeof relation>> | undefined;
	if (pr.prNumber !== undefined) {
		const view = await ghJson(tools, ["pr", "view", String(pr.prNumber), "--repo", pr.repo, "--json", PR_FIELDS], run);
		if (!view.ok) return view;
		const open = openPrOf(view.value);
		const state = (view.value as { state?: unknown } | null)?.state;
		if (!own(open) || state !== "OPEN")
			return failed(`PR #${pr.prNumber}은 열려 있는 ${target.login} 소유 포크의 PR이 아닙니다.`);
		if (open.base !== pr.base)
			return failed(`PR #${pr.prNumber}의 base가 ${open.base}라 ${pr.base}로 열 PR이 아닙니다.`);
		if (open.draft) return failed(`PR #${pr.prNumber}은 초안(draft)입니다 — 초안을 해제하고 다시 게시하세요.`);
		picked = open;
	} else {
		const mine = await ghJson(tools, prListArgs(pr.repo, ["--author", target.login]), run);
		if (!mine.ok) return mine;
		const candidates: OpenPr[] = [];
		for (const open of Array.isArray(mine.value) ? mine.value.map(openPrOf) : []) {
			if (!adoptable(open)) continue;
			const related = await relation(open);
			if (related === "contains" || related === "behind") {
				candidates.push(open);
				known = related;
			}
		}
		if (candidates.length > 1)
			return failed(
				`이어받을 PR 후보 ${candidates.length}개(${candidates.map((open) => `#${open.number}`).join(", ")}) — !pr <번호>로 지정`,
			);
		picked = candidates[0];
		if (picked === undefined) {
			known = undefined;
			// `--head` filters by branch name only: filter to our fork, matching base, non-draft.
			const byBranch = await ghJson(tools, prListArgs(pr.repo, ["--head", pr.branch]), run);
			if (!byBranch.ok) return byBranch;
			picked = (Array.isArray(byBranch.value) ? byBranch.value.map(openPrOf) : []).find(adoptable);
		}
	}
	if (picked === undefined) return { ok: true, value: { kind: "new" } };
	const related = known ?? (await relation(picked));
	if (related === "diverged") return failed(`PR #${picked.number} head와 갈라짐 — 강제 푸시 안 함`);
	// `unknown`: the push itself is fast-forward only, so a head it cannot reach refuses it.
	return { ok: true, value: { kind: "update", pr: picked, push: related !== "contains" } };
}

/**
 * Carries out an approved plan: fork if needed, push `sha` to the PR branch (no force: a refusal is the result),
 * then `gh pr create` for a new PR. An update records the open PR's URL and branch.
 */
export async function publishPr(
	tools: PrTools,
	input: {
		repoDir: string;
		worktree: string;
		externalPr: LaneExternalPr;
		target: PushTarget;
		plan: PrPlan;
		sha: string;
		signal: AbortSignal;
	},
): Promise<{ ok: true; url: string; branch: string; pushed: boolean } | Failed> {
	const { externalPr: pr, target, plan, signal } = input;
	const run = { cwd: input.repoDir, signal };
	const branch = plan.kind === "update" ? plan.pr.headRefName : pr.branch;
	if (plan.kind === "update" && !plan.push) return { ok: true, url: plan.pr.url, branch, pushed: false };
	if (target.fork && plan.kind === "new") {
		const fork = await tools.gh(["repo", "fork", pr.repo, "--clone=false", "--remote=false"], run);
		if (fork.code !== 0) return failed(`포크를 만들지 못했습니다: ${ghFailureLine(fork)}`);
	}
	// A body file that vanished after approval must not leave a pushed branch with no PR.
	const body = plan.kind === "update" ? undefined : readPrBody(input.worktree, pr.bodyFile);
	if (body !== undefined && !body.ok) return body;
	const push = await tools.git(["push", target.remote, `${input.sha}:refs/heads/${branch}`], {
		cwd: input.worktree,
		signal,
	});
	if (push.code !== 0) return failed(`push 거절: ${ghFailureLine(push)}`);
	if (plan.kind === "update") return { ok: true, url: plan.pr.url, branch, pushed: true };
	if (body === undefined) return failed("PR 본문을 읽지 못했습니다");
	const bodyDir = mkdtempSync(join(tmpdir(), "jabbu-pr-"));
	const bodyPath = join(bodyDir, "body.md");
	let create: ProcResult;
	try {
		writeFileSync(bodyPath, body.text, { mode: 0o600 });
		create = await tools.gh(
			[
				"pr",
				"create",
				"--repo",
				pr.repo,
				"--base",
				pr.base,
				"--head",
				`${target.login}:${branch}`,
				"--title",
				pr.title,
				"--body-file",
				bodyPath,
			],
			run,
		);
	} finally {
		rmSync(bodyDir, { recursive: true, force: true });
	}
	const url = create.stdout
		.split("\n")
		.map((line) => line.trim())
		.findLast((line) => /^https:\/\/\S+$/.test(line));
	if (create.code !== 0 || url === undefined) return failed(`gh pr create 실패: ${ghFailureLine(create)}`);
	return { ok: true, url, branch, pushed: true };
}
