// `!council`을 데몬에 잇는다: 읽기 전용 격리 `omp -p` 호출(모델마다 새 빈 cwd), 전달 장부 게시, 동결·쿼터·비용 관문.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { isThreadOrigin, parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import { isLaneOrigin } from "../core/origin-prefixes";
import type { CouncilContext } from "../dispatch/council";
import { NO_TOOL_SYSTEM_PROMPT, runNoToolCall } from "../dispatch/council-notool";
import { CouncilService } from "../dispatch/council-run";
import { runOmpPrintJson } from "../dispatch/omp-json";
import { REVIEW_OVERLAY_YAML, REVIEW_TOOLS } from "../lanes/review";
import { type GitResult, type GitRunner, localReadGit } from "../lanes/verify";
import type { ProcessRunner } from "../omp/process-runner-types";
import { frozenMessage } from "../ops/freeze";
import { redact } from "../redact";
import { headlessFloorsPrompt } from "../safety/prompt";
import type { LaneRow } from "../store/lane-rows";
import { ledgerDay } from "../turn/cost-cap";
import { type DaemonContext, startedStore } from "./daemon-context";
import { dailyCostRefusal } from "./daemon-cost";
import { settleThreads } from "./daemon-notify";

/** 협의 대기 행의 만료: 협의 하나(모델 호출 몇 번)보다 넉넉히 길다. */
const COUNCIL_WAIT_TTL_MS = 2 * 60 * 60_000;

const COUNCIL_OUTPUT_MAX = 24_000;

/** Characters of the lane diff put into every prompt; the whole redacted diff is the read-only `lane.diff` file. */
export const COUNCIL_CONTEXT_INLINE_MAX = 12_000;
/** The read-only file name inside each isolated run's cwd (the run's tools are `read,grep,glob` only). */
export const COUNCIL_CONTEXT_FILE = "lane.diff";
/** A context file name that may be written into the run's cwd: one plain path component. */
const CONTEXT_FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** Why a lane has no snapshot to read (the council goes on without one). */
class LaneContextSkip extends Error {}

/** A git call of the snapshot: a non-zero exit or a git that could not run ends the snapshot with a short reason. */
async function gitText(git: GitRunner, what: string, args: string[]): Promise<string> {
	let result: GitResult;
	try {
		result = await git(args);
	} catch (error) {
		throw new LaneContextSkip(`${what}: ${String(error).slice(0, 160)}`);
	}
	if (result.code !== 0)
		throw new LaneContextSkip(`${what}: ${(result.stderr.trim().split("\n")[0] ?? "").slice(0, 160)}`);
	return result.stdout;
}

/** `gitText` for the optional work-tree parts: a failure drops that part only, never the commit diff. */
async function gitOptional(git: GitRunner, args: string[]): Promise<string> {
	try {
		const result = await git(args);
		return result.code === 0 ? result.stdout : "";
	} catch {
		return "";
	}
}

/**
 * The lane's change snapshot for the council: `merge-base(base, HEAD)..HEAD` (redacted stat + unified diff) plus the
 * uncommitted work tree and untracked files (AC-2). The worktree itself is never the run's cwd: only `lane.diff` is.
 */
async function laneSnapshot(lane: LaneRow, git: GitRunner): Promise<CouncilContext> {
	const { repo, worktree, branch, baseBranch } = lane.meta;
	if (repo === undefined || baseBranch === undefined || (worktree === undefined && branch === undefined)) {
		throw new LaneContextSkip("레인에 로컬 worktree나 기준 브랜치가 없음(정리된 레인)");
	}
	let sha = "";
	// The work tree is used while it answers; a deleted or broken one falls back to the lane branch in the repository.
	let tree = worktree;
	if (tree !== undefined) {
		try {
			sha = (await gitText(git, "rev-parse 실패", ["-C", tree, "rev-parse", "HEAD"])).trim();
			if (sha === "") throw new LaneContextSkip("worktree HEAD 없음");
		} catch (error) {
			if (!(error instanceof LaneContextSkip) || branch === undefined) throw error;
			tree = undefined;
		}
	}
	if (tree === undefined) {
		sha = (await gitText(git, "rev-parse 실패", ["-C", repo, "rev-parse", `refs/heads/${branch}`])).trim();
		if (sha === "") throw new LaneContextSkip("브랜치 커밋 없음");
	}
	const base = (
		await gitText(git, "merge-base 실패", ["-C", repo, "merge-base", `refs/heads/${baseBranch}`, sha])
	).trim();
	if (base === "") throw new LaneContextSkip("merge-base 없음");
	const range = `${base}..${sha}`;
	const diffArgs = ["-C", repo, "-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color"];
	const stat = await gitText(git, "diff --stat 실패", [...diffArgs, "--stat", range]);
	const full = await gitText(git, "diff 실패", [...diffArgs, "--unified=3", range]);
	// 작업트리(미커밋): HEAD 대비 추적 파일 변경과 추적 안 된 파일 목록. 실패해도 커밋 diff는 남긴다.
	const worktreeArgs = [
		"-C",
		tree ?? repo,
		"-c",
		"core.quotepath=false",
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
	];
	const worktreeStat =
		tree === undefined ? "" : (await gitOptional(git, [...worktreeArgs, "--stat", "HEAD"])).trimEnd();
	const worktreeDiff =
		tree === undefined ? "" : (await gitOptional(git, [...worktreeArgs, "--unified=3", "HEAD"])).trimEnd();
	const untracked = tree === undefined ? "" : (await gitOptional(git, ["-C", tree, "status", "--porcelain"])).trimEnd();

	const name = lane.meta.laneId ?? lane.name;
	const lines = [
		`# 레인 ${name} · 브랜치 ${branch ?? "(없음)"} · 커밋 ${sha}`,
		`# 기준: merge-base refs/heads/${baseBranch} ${sha.slice(0, 12)} = ${base.slice(0, 12)}`,
		...(tree === undefined ? ["# worktree 없음: 미커밋 변경은 확인하지 못함(브랜치 커밋만 비교)"] : []),
		"",
		stat.trimEnd(),
		"",
		full.trimEnd(),
	];
	if (worktreeStat !== "" || worktreeDiff !== "" || untracked !== "") {
		lines.push("", `# 작업트리 변경(미커밋, HEAD 대비, ${tree})`, worktreeStat, worktreeDiff);
	}
	if (untracked !== "") lines.push("", "# 추적 안 된 파일(git status --porcelain)", untracked);
	const diff = redact(lines.join("\n"));
	const shown = cutCodePointSafe(diff, COUNCIL_CONTEXT_INLINE_MAX);
	const cut =
		shown.length < diff.length
			? `\n\n(diff가 길어 여기서 잘랐다. 전체는 작업 디렉터리의 \`${COUNCIL_CONTEXT_FILE}\`을 read로 읽어라)`
			: "";
	const diffIncluded = full.trim() !== "" || worktreeDiff !== "";
	return {
		text: `${shown}${cut}`,
		files: { [COUNCIL_CONTEXT_FILE]: diff },
		lane: name,
		...(branch === undefined ? {} : { branch }),
		sha,
		diffIncluded,
	};
}

/**
 * The `!council` request's lane snapshot collector: the origin's lane, else the thread's lane; no lane, no worktree
 * or a git failure logs a warning and leaves the council as a plain one (AC-3).
 */
function laneContextCollector(
	ctx: DaemonContext,
	git: GitRunner,
): (input: { originKey: string; threadRef: string }) => Promise<CouncilContext | undefined> {
	return async ({ originKey, threadRef }) => {
		const store = ctx.store;
		if (store === undefined) return undefined;
		try {
			const byOrigin = store.getLaneByOrigin(originKey);
			const lane = byOrigin ?? store.getLaneByThread(threadRef);
			if (lane === undefined) return undefined;
			const land = lane.meta.land?.state;
			if (byOrigin === undefined && lane.status === "closed" && (land === "landed" || land === "discarded"))
				return undefined;
			return await laneSnapshot(lane, git);
		} catch (error) {
			ctx.log.warn("council_lane_context_skipped", {
				origin: originKey,
				reason: error instanceof LaneContextSkip ? error.message : `수집 실패: ${String(error).slice(0, 200)}`,
			});
			return undefined;
		}
	};
}

/** `!council`의 서비스: 설정은 호출 때마다 `ctx`에서 읽으므로 reload가 바로 반영된다. */
export function createCouncilService(
	ctx: DaemonContext,
	run?: ProcessRunner,
	git: GitRunner = localReadGit,
): CouncilService {
	const home = (): string => ctx.options.config.homeDir;
	const dir = (): string => join(home(), "council");
	/** `usage_daily` 쓰기가 실패한 협의 호출 비용(r71 F6): 다음 charge 때 다시 시도한다. 일시적인 DB
	 * 실패가 그 호출의 비용을 장부에서 영원히 빠뜨리지 않게 한다. charge 호출마다 대기분을 한 번씩만
	 * 시도하고 남은 것은 계속 대기하므로 무한 재시도가 없고, 쓴 기록은 목록에서 빠져 이중 기록도 없다. */
	const pendingCharges: Array<{ day: string; originKey: string; cost: number; calls: number }> = [];
	const charge = (originKey: string, cost: number, calls: number): void => {
		pendingCharges.push({ day: ledgerDay(ctx.clock.now(), ctx.options.config.timezone), originKey, cost, calls });
		for (const pending of pendingCharges.splice(0)) {
			try {
				startedStore(ctx).addDailyUsage(pending);
			} catch (error) {
				pendingCharges.push(pending);
				ctx.log.warn("usage_daily_failed", {
					origin: pending.originKey,
					cost: pending.cost,
					calls: pending.calls,
					error: String(error),
				});
			}
		}
	};
	// 협의가 도는 동안 스레드는 대기 행 하나를 열어 둔다: 질문 턴이 끝나도 제목이 `✅` 대신 `⏳`로
	// 남고, 협의가 끝나면 행을 닫아 `✅`로 넘어간다. 프로세스가 죽어도 행은 만료 알림으로 정리된다.
	const councilWait = {
		rows: new Map<string, number>(),
		mark(threadRef: string, running: boolean): void {
			const store = ctx.store;
			const parsed = parseThreadRef(threadRef);
			if (store === undefined || parsed === undefined || parsed.threadTs === TOP_LEVEL_TS) return;
			if (running) {
				if (this.rows.has(threadRef)) return;
				const id = store.followups.arm({
					origin: `discord/ch/${parsed.channel}`,
					threadRef,
					label: "협의",
					now: ctx.clock.now(),
					ttlMs: COUNCIL_WAIT_TTL_MS,
				});
				this.rows.set(threadRef, id);
				return;
			}
			const id = this.rows.get(threadRef);
			this.rows.delete(threadRef);
			if (id !== undefined && store.followups.close(id, "fired", ctx.clock.now()) !== undefined)
				void settleThreads(ctx, [threadRef]);
		},
	};
	return new CouncilService({
		config: () => ctx.options.config.council,
		call: async ({ model, stage, task, timeoutMs, signal, context }) => {
			const config = ctx.options.config;
			// 호출마다 새 0700 작업 디렉터리와 격리 overlay: 작업 트리·사용자 규칙·확장이 협의 문맥이 되지 않는다.
			mkdirSync(dir(), { recursive: true, mode: 0o700 });
			const work = mkdtempSync(join(dir(), "run-"));
			try {
				chmodSync(work, 0o700);
				writeFileSync(join(work, "overlay.yml"), REVIEW_OVERLAY_YAML, { mode: 0o600 });
				mkdirSync(join(work, "cwd"), { mode: 0o700 });
				// 레인 스냅샷 파일(예: lane.diff)은 이 호출만의 빈 cwd에 읽기 전용 자료로 놓는다. 경로가 될 수 있는
				// 이름은 버리고, 실행 도구는 read·grep·glob뿐이라 모델이 고칠 수 없다.
				for (const [name, content] of Object.entries(context?.files ?? {})) {
					if (!CONTEXT_FILE_NAME.test(name)) continue;
					writeFileSync(join(work, "cwd", name), content, { mode: 0o600 });
				}
				const noTool = config.council?.noToolModels?.includes(model) === true;
				const secretsDir = join(home(), "secrets");
				const runOnce = (prompt: string, ms: number) =>
					runOmpPrintJson({
						task: prompt,
						cwd: join(work, "cwd"),
						isolation: { configPath: join(work, "overlay.yml") },
						...(noTool ? { systemPrompt: NO_TOOL_SYSTEM_PROMPT } : {}),
						systemPromptAppendix: headlessFloorsPrompt(secretsDir, undefined, config.promptLanguage),
						ompBin: config.ompExecutable,
						timeoutMs: ms,
						maxChars: COUNCIL_OUTPUT_MAX,
						model,
						tools: noTool ? "" : REVIEW_TOOLS,
						inheritedEnv: process.env,
						...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
						...(signal === undefined ? {} : { signal }),
						...(run === undefined ? {} : { run }),
					});
				if (!noTool) return await runOnce(task, timeoutMs);
				return await runNoToolCall({
					stage,
					task,
					timeoutMs,
					secretsDir,
					...(context === undefined ? {} : { context }),
					runOnce,
				});
			} finally {
				rmSync(work, { force: true, recursive: true });
			}
		},
		post: ({ originKey, threadRef, opRef, text }) =>
			void startedStore(ctx).recordAnswer({ originKey, opRef, threadRef, parts: [text] }),
		charge,
		frozenReason: () => {
			const state = ctx.frozen();
			return state === undefined ? undefined : frozenMessage(state);
		},
		quotaRefusal: (model, originKey) => ctx.quotaRefusal?.(model, originKey),
		noteQuotaError: (info) => ctx.onQuotaError?.(info),

		// 아직 장부에 안 오른 오늘 대기분도 더한다: 재시도 전에 들어온 판정이 하루 합계를 과소평가하지 않게 한다.
		costRefusal: () => {
			const day = ledgerDay(ctx.clock.now(), ctx.options.config.timezone);
			return dailyCostRefusal(
				ctx,
				pendingCharges.filter((p) => p.day === day).reduce((sum, p) => sum + p.cost, 0),
			);
		},
		saveReport: (stamp, report) => {
			try {
				mkdirSync(dir(), { recursive: true, mode: 0o700 });
				writeFileSync(join(dir(), `${stamp}.md`), report, { mode: 0o600 });
				return `council/${stamp}.md`;
			} catch (error) {
				ctx.log.warn("council_report_failed", { error: String(error) });
				return undefined;
			}
		},
		context: laneContextCollector(ctx, git),
		// A channel-body command has no thread title to hold, and a row there would make the ledger take the
		// command's message for a thread: its answers would be dropped as a deleted thread's.
		onRunning: (input, running) => {
			if (isThreadOrigin(input.originKey) || isLaneOrigin(input.originKey)) councilWait.mark(input.threadRef, running);
		},
		now: () => ctx.clock.now(),
		// 데몬은 로거를 이 서비스를 만든 뒤에 넣으므로 쓸 때 읽는다(만들 때 읽으면 undefined).
		get log() {
			return ctx.log;
		},
	});
}
