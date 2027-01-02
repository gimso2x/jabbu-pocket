import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { callDaemon } from "../daemon/ipc";
import { currentBootId, holderAlive, pidAlive } from "../lock";
import {
	applyPathEnv,
	findBun,
	GIT_PUSH_TIMEOUT_MS,
	GIT_TIMEOUT_MS,
	isExecutableFile,
	readCodeRollbackJournal,
	spawnRunner,
} from "../ops/apply";
import { APPLY_LOCK_FILE, parseApplyLock } from "../ops/apply-lock";
import { sendNotifyLine } from "../ops/apply-report";
import { backupStamp } from "../ops/backup";
import { ensureDeps } from "../ops/deps";
import type { Runner } from "../ops/run-types";
import { processStartedAt } from "../proc-start";
import { redact } from "../redact";
import { JABBU_BUN_FLAGS } from "../safety/prompt";
import { SHARED_APPLY_OPTIONS } from "./apply";
import { UPDATE_USAGE } from "./usage";

/** Checkout holding this very file's `src/main.ts` (src/cli/update.ts → repo root). */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

/** A release tag `update` follows without `--tag`: `vX.Y.Z` only (no `-rc.1` and the like). */
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
const FETCH_MAX_ATTEMPTS = 3;
const FETCH_RETRY_BASE_MS = 1_000;
const DAEMON_STATUS_TIMEOUT_MS = 5_000;
const FULL_SHA1 = /^[0-9a-f]{40}$/;

/** Reads the running daemon's loaded HEAD commit from IPC `status`; undefined if unreachable or unreadable. */
async function runningDaemonHead(deps: Pick<UpdateDeps, "callDaemon">): Promise<string | undefined> {
	const reply = await deps.callDaemon({ op: "status" }, DAEMON_STATUS_TIMEOUT_MS).catch(() => undefined);
	if (typeof reply !== "object" || reply === null) return undefined;
	const record = reply as { ok?: unknown; status?: unknown };
	if (record.ok !== true || typeof record.status !== "object" || record.status === null) return undefined;
	const head = (record.status as { head?: unknown }).head;
	return typeof head === "string" && FULL_SHA1.test(head) ? head : undefined;
}

/** Flags handed on to the child `apply` unchanged, in this order (`--detach` first, as `apply` documents it). */
const APPLY_FLAGS = [
	"detach",
	"timeout",
	"cut-after",
	"merged-at",
	"stamp",
	"no-code-rollback",
	"report-origin",
	"report-thread",
	"report-plain",
] as const;

/** What `update` does outside the checkout's git state; tests replace the external effects with fakes. */
export interface UpdateDeps {
	/** The checkout to update (holds `src/main.ts`). */
	repoDir: string;
	run: Runner;
	/** `bun` the child apply runs under. */
	bun: string;
	/** Installs the checkout's dependencies for the code it holds now. */
	ensureDeps: (repoDir: string) => Promise<{ ok: boolean; detail: string }>;
	/** Runs the child apply to completion; `capture` collects its stdout instead of passing it through. */
	spawnApply: (argv: string[], capture: boolean) => Promise<{ code: number; stdout: string }>;
	isAlive: (pid: number) => boolean;
	/** The home daemon's IPC: `--report-origin` gets the outcome line from here when no apply ran to report it. */
	callDaemon: (request: unknown, timeoutMs: number) => Promise<unknown>;
	sleep: (ms: number) => Promise<void>;
	out: (text: string) => void;
	err: (text: string) => void;
}

/** The `--json` document (and the data behind the one-line summary). */
export interface UpdateResult {
	fromSha: string | null;
	toSha: string | null;
	fromTag: string | null;
	toTag: string | null;
	/** `refused`: a check kept the checkout as it was (rc 3); `failed`: git, the tag or the install failed (rc 1). */
	result: "already" | "updated" | "refused" | "failed";
	apply: "skipped" | "done" | "started";
	rc: number;
	reason?: string;
	applyOutput?: string;
}

interface UpdateValues {
	tag?: string;
	"no-restart"?: boolean;
	json?: boolean;
	help?: boolean;
	detach?: boolean;
	timeout?: string;
	"cut-after"?: string;
	"merged-at"?: string;
	stamp?: string;
	"no-code-rollback"?: boolean;
	"report-origin"?: string;
	"report-thread"?: string;
	"report-plain"?: boolean;
}

/** The real child apply: signals to this process reach it (apply's drain guard can cancel a drain). */
async function spawnApplyChild(argv: string[], capture: boolean): Promise<{ code: number; stdout: string }> {
	const proc = Bun.spawn(argv, { stdin: "ignore", stdout: capture ? "pipe" : "inherit", stderr: "inherit" });
	const onInt = () => proc.kill("SIGINT");
	const onTerm = () => proc.kill("SIGTERM");
	process.on("SIGINT", onInt);
	process.on("SIGTERM", onTerm);
	try {
		const [stdout, code] = await Promise.all([capture ? new Response(proc.stdout).text() : "", proc.exited]);
		return { code, stdout };
	} finally {
		process.off("SIGINT", onInt);
		process.off("SIGTERM", onTerm);
	}
}

function realDeps(env: Record<string, string | undefined>, homeDir: string): UpdateDeps {
	const pathEnv = applyPathEnv(env);
	const bun = findBun(pathEnv, isExecutableFile) ?? "bun";
	return {
		repoDir: REPO_DIR,
		run: spawnRunner,
		bun,
		ensureDeps: (repoDir) =>
			ensureDeps(repoDir, {
				run: spawnRunner,
				pathEnv,
				bun,
				stamp: backupStamp(new Date()),
				pid: process.pid,
				now: () => Date.now(),
				sleep: (ms) => Bun.sleep(ms),
				isAlive: pidAlive,
				log: (line) => process.stderr.write(`update: ${line}\n`),
			}),
		spawnApply: spawnApplyChild,
		isAlive: pidAlive,
		callDaemon: (request, timeoutMs) => callDaemon(join(homeDir, "jabbu.sock"), request, timeoutMs),
		sleep: (ms) => Bun.sleep(ms),
		out: (text) => void process.stdout.write(text),
		err: (text) => void process.stderr.write(text),
	};
}

function parseValues(args: string[]): UpdateValues {
	return parseArgs({
		args,
		options: {
			tag: { type: "string" },
			"no-restart": { type: "boolean" },
			...SHARED_APPLY_OPTIONS,
		},
		strict: true,
	}).values;
}

/** The holder `<home>/apply.lock` names while it still runs (the rules `apply` waits by); undefined otherwise. */
function applyLockHolder(homeDir: string, isAlive: (pid: number) => boolean): string | undefined {
	let text: string;
	try {
		text = readFileSync(join(homeDir, APPLY_LOCK_FILE), "utf8");
	} catch {
		return undefined;
	}
	const holder = parseApplyLock(text);
	if (holder === undefined) return undefined;
	const recorded = Date.parse(holder.startedAt);
	const alive = holderAlive(
		holder.pid,
		holder.bootId,
		isAlive,
		currentBootId(),
		Number.isNaN(recorded) ? undefined : recorded,
		processStartedAt,
	);
	return alive ? `apply ${holder.stamp} (pid ${holder.pid})` : undefined;
}

const short = (sha: string | null): string => sha?.slice(0, 7) ?? "(unknown)";

/** `jabbu-pocket update` (`jb update`): moves the checkout's main to a release tag, then `apply` on the new code. */
export async function updateCommand(
	args: string[],
	homeDir: string,
	env: Record<string, string | undefined> = process.env,
	deps: UpdateDeps = realDeps(env, homeDir),
): Promise<number> {
	let values: UpdateValues;
	try {
		values = parseValues(args);
	} catch (error) {
		deps.err(`update: ${error instanceof Error ? error.message : String(error)}\n${UPDATE_USAGE}`);
		return 2;
	}
	if (values.help === true) {
		deps.out(`usage:\n${UPDATE_USAGE}`);
		return 0;
	}
	const json = values.json === true;
	const { repoDir } = deps;
	const gitEnv = { PATH: applyPathEnv(env) };
	const git = (timeoutMs: number, ...gitArgs: string[]) =>
		deps.run(["git", "-C", repoDir, ...gitArgs], { env: gitEnv, timeoutMs });
	const rev = async (spec: string): Promise<string | undefined> => {
		const result = await git(GIT_TIMEOUT_MS, "rev-parse", "--verify", "--quiet", spec);
		return result.code === 0 ? result.stdout.trim() : undefined;
	};
	const info = { fromSha: null, toSha: null, fromTag: null, toTag: null } as Pick<
		UpdateResult,
		"fromSha" | "toSha" | "fromTag" | "toTag"
	>;
	const finish = async (result: Omit<UpdateResult, "fromSha" | "toSha" | "fromTag" | "toTag">): Promise<number> => {
		const origin = values["report-origin"];
		// The update button: an apply that ran reports itself; any other end is told here, or the owner hears nothing.
		if (origin !== undefined && (result.result !== "updated" || result.apply === "skipped")) {
			const to = info.toTag ?? short(info.toSha);
			const text =
				result.result === "already"
					? `✅ 업데이트할 것이 없습니다: 이미 최신 ${to}`
					: result.result === "updated"
						? `⬆️ ${info.fromTag ?? short(info.fromSha)} → ${to} 받음(재시작 안 함)`
						: `⚠️ 업데이트${result.result === "refused" ? "하지 않았습니다" : " 실패"}: ${result.reason}`;
			const sent = await sendNotifyLine(deps, {
				origin,
				thread: values["report-thread"],
				stamp: values.stamp,
				text: redact(text),
			});
			if (!sent.ok) deps.err(`update: report ${sent.detail}\n`);
		}
		if (json) deps.out(`${JSON.stringify({ ...info, ...result })}\n`);
		else if (result.result === "already") deps.out(`update: 이미 최신 ${info.toTag ?? short(info.toSha)}\n`);
		else if (result.result === "updated") {
			const applied =
				result.apply === "skipped"
					? "apply skipped (--no-restart)"
					: result.apply === "started"
						? "apply started (detached)"
						: `apply rc=${result.rc}`;
			deps.out(
				`update: ${info.fromTag ?? short(info.fromSha)} -> ${info.toTag} (${short(info.fromSha)} -> ${short(info.toSha)}), ${applied}\n`,
			);
		} else deps.err(`update: ${result.reason}\n`);
		return result.rc;
	};
	const refuse = (reason: string): Promise<number> => finish({ result: "refused", apply: "skipped", rc: 3, reason });
	const fail = (reason: string): Promise<number> => finish({ result: "failed", apply: "skipped", rc: 1, reason });
	const runApply = async (hasJournal: boolean): Promise<number> => {
		if (hasJournal && !json) deps.err("update: 다음 재시작(apply) 때 코드 롤백 기록이 정리됩니다\n");
		if (values["no-restart"] === true) return finish({ result: "updated", apply: "skipped", rc: 0 });
		const childArgs = ["apply"];
		for (const key of APPLY_FLAGS) {
			const value = values[key];
			if (value === true) childArgs.push(`--${key}`);
			else if (typeof value === "string") childArgs.push(`--${key}`, value);
		}
		const child = await deps.spawnApply(
			[deps.bun, ...JABBU_BUN_FLAGS, join(repoDir, "src", "main.ts"), ...childArgs],
			json,
		);
		return finish({
			result: "updated",
			apply: values.detach === true && child.code === 0 ? "started" : "done",
			rc: child.code,
			...(json && child.stdout !== "" ? { applyOutput: child.stdout } : {}),
		});
	};

	const held = applyLockHolder(homeDir, deps.isAlive);
	if (held !== undefined) return refuse(`${held} 진행 중`);

	let fetched = await git(GIT_PUSH_TIMEOUT_MS, "fetch", "--tags", "origin", "main");
	for (let attempt = 1; fetched.code !== 0 && attempt < FETCH_MAX_ATTEMPTS; attempt += 1) {
		await deps.sleep(FETCH_RETRY_BASE_MS * attempt);
		fetched = await git(GIT_PUSH_TIMEOUT_MS, "fetch", "--tags", "origin", "main");
	}
	if (fetched.code !== 0) return fail(`git fetch rc=${fetched.code}: ${fetched.stderr.trim()}`);

	// The target: --tag, or the newest stable release reachable from the fetched origin main.
	let toTag = values.tag;
	if (toTag === undefined) {
		const tags = await git(GIT_TIMEOUT_MS, "tag", "--merged", "FETCH_HEAD", "--list", "v*", "--sort=-v:refname");
		if (tags.code !== 0) return fail(`git tag rc=${tags.code}: ${tags.stderr.trim()}`);
		toTag = tags.stdout
			.split("\n")
			.map((tag) => tag.trim())
			.find((tag) => STABLE_TAG.test(tag));
		if (toTag === undefined) return fail("origin main에 안정 릴리즈 태그(vX.Y.Z)가 없습니다");
	}
	const toSha = await rev(`refs/tags/${toTag}^{commit}`);
	if (toSha === undefined) return fail(`태그 ${toTag}를 찾을 수 없습니다`);
	info.toTag = toTag;
	info.toSha = toSha;

	const branch = (await git(GIT_TIMEOUT_MS, "branch", "--show-current")).stdout.trim();
	const headSha = await rev("HEAD");
	const mainSha = await rev("refs/heads/main");
	if (mainSha === undefined) return refuse("로컬 main 브랜치가 없습니다");
	info.fromSha = mainSha;
	const pointing = await git(GIT_TIMEOUT_MS, "tag", "--points-at", mainSha, "--list", "v*", "--sort=-v:refname");
	info.fromTag =
		pointing.stdout
			.split("\n")
			.find((tag) => tag.trim() !== "")
			?.trim() ?? null;

	// Every check runs before the checkout changes: a refusal leaves refs, HEAD and branch as they were.
	const gitDir = await git(GIT_TIMEOUT_MS, "rev-parse", "--absolute-git-dir");
	if (gitDir.code !== 0) return fail(`git rev-parse --absolute-git-dir rc=${gitDir.code}: ${gitDir.stderr.trim()}`);
	let journal: ReturnType<typeof readCodeRollbackJournal>;
	try {
		journal = readCodeRollbackJournal(gitDir.stdout.trim());
	} catch (error) {
		return refuse(
			`코드 롤백 기록을 읽을 수 없습니다 (${error instanceof Error ? error.message : String(error)}); apply --clear-rollback`,
		);
	}
	if (journal !== undefined && toSha === journal.head)
		return refuse(`대상 ${toTag}가 코드 롤백의 원인 커밋 ${short(journal.head)}입니다; 고친 릴리즈를 기다리세요`);
	const onMain = branch === "main" && headSha === mainSha;
	if (onMain && mainSha === toSha) {
		// A previous run may have moved main and then failed the install: the checkout claims the new tag while its
		// dependencies are missing, so `already` verifies the install instead of trusting the ref (r69 F2). When the
		// install is not ok the run falls through to the normal path below, which re-installs and applies instead of
		// reporting `already` with deps missing.
		const installed = await deps.ensureDeps(repoDir);
		if (installed.ok) {
			if (values["no-restart"] !== true) {
				const daemonHead = await runningDaemonHead(deps);
				if (daemonHead !== undefined && daemonHead !== toSha) {
					const dirty = await git(GIT_TIMEOUT_MS, "status", "--porcelain", "--untracked-files=no");
					if (dirty.code !== 0) return fail(`git status rc=${dirty.code}: ${dirty.stderr.trim()}`);
					const dirtyCount = dirty.stdout.split("\n").filter((line) => line.trim() !== "").length;
					if (dirtyCount > 0) return refuse(`커밋하지 않은 tracked 변경 ${dirtyCount}개; 정리한 뒤 다시 실행하세요`);
					info.fromSha = daemonHead;
					const runningTags = await git(
						GIT_TIMEOUT_MS,
						"tag",
						"--points-at",
						daemonHead,
						"--list",
						"v*",
						"--sort=-v:refname",
					);
					info.fromTag =
						runningTags.stdout
							.split("\n")
							.find((tag) => tag.trim() !== "")
							?.trim() ?? null;
					return runApply(journal !== undefined);
				}
			}
			return finish({ result: "already", apply: "skipped", rc: 0 });
		}
	}

	const rolledBack = journal !== undefined && branch === "" && headSha === journal.lastGood;
	if (!onMain && !rolledBack)
		return refuse(
			branch === "main" ? "HEAD가 main과 다릅니다" : `체크아웃이 main이 아닌 "${branch || "(detached)"}"입니다`,
		);
	const dirty = await git(GIT_TIMEOUT_MS, "status", "--porcelain", "--untracked-files=no");
	if (dirty.code !== 0) return fail(`git status rc=${dirty.code}: ${dirty.stderr.trim()}`);
	const dirtyCount = dirty.stdout.split("\n").filter((line) => line.trim() !== "").length;
	if (dirtyCount > 0) return refuse(`커밋하지 않은 tracked 변경 ${dirtyCount}개; 정리한 뒤 다시 실행하세요`);
	const ff = await git(GIT_TIMEOUT_MS, "merge-base", "--is-ancestor", mainSha, toSha);
	if (ff.code !== 0)
		return refuse(`main ${short(mainSha)}이 ${toTag} ${short(toSha)}의 조상이 아닙니다(오래된 태그이거나 갈라짐)`);

	if (rolledBack) {
		const checkout = await git(GIT_TIMEOUT_MS, "checkout", "main");
		if (checkout.code !== 0) return fail(`git checkout main rc=${checkout.code}: ${checkout.stderr.trim()}`);
	}
	const merge = await git(GIT_TIMEOUT_MS, "merge", "--ff-only", toSha);
	if (merge.code !== 0) return fail(`git merge --ff-only rc=${merge.code}: ${merge.stderr.trim()}`);

	// New dependencies first: a release that imports a new package would fail the child apply at boot.
	const installed = await deps.ensureDeps(repoDir);
	if (!installed.ok)
		return fail(`의존성 설치 실패: ${installed.detail} (main은 이미 ${toTag}입니다); jb apply로 다시 설치하세요`);
	return runApply(journal !== undefined);
}
