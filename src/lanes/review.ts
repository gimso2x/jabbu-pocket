import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type OmpPrintOptions, ompPrintArgs, runOmpPrint } from "../dispatch/omp";
import type { AcceptanceItem, LaneCheckResult } from "../lane-meta-deps";
import type { Logger } from "../log";
import { LANE_MODEL_TIERS, type LaneModelTier, type LaneModelTiers } from "../model-tiers";
import type { ProcessRunner } from "../omp/process-runner-types";
import { byteLength, redact } from "../redact";
import type { LaneReview, ReceiptRuntime } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { clipGateSections, diffCutNote, showDiff } from "./gate-sections";
import { forkPoint } from "./integrity";
import { argvForReceipt, overlayHash, receiptRuntime } from "./runtime";
import { type GitRunner, localReadGit } from "./verify";

/**
 * The independent review of a closed lane before its auto-merge (`taskAutoLand.review`): a fresh `omp -p` with read-only
 * tools reads the lane's spec, the claim commit's diff against the base branch and the core's re-run checks (the lane's
 * own report last), ends `VERDICT: CLEAR` or `BLOCK`, and binds its receipt to the claim commit. Failures stay receipts.
 */

/** Diff characters put into the prompt; the rest is read from the diff file. */
export const REVIEW_DIFF_PROMPT_MAX = 60_000;
/** One argv string must stay under the kernel's 128 KiB per-argument limit (`-p <prompt>`). */
const REVIEW_PROMPT_BYTES_MAX = 120_000;
const NOTES_MAX = 1_500;
const CHECK_DETAIL_MAX = 200;
/** The review run's stdout kept for the verdict (the `VERDICT` line is the last one). */
const OUTPUT_MAX = 64_000;
export const REVIEW_TOOLS = "read,grep,glob";

/**
 * omp 19.3 discovery provider ids the reviewer's overlay disables, so nothing in the lane's worktree (or the user's
 * agent configs) becomes its context, rules, MCP servers or plugins. `cursor` is also a model provider id (config check).
 */
export const REVIEW_DISABLED_DISCOVERY = [
	"native",
	"agents",
	"agents-md",
	"claude-md",
	"custom-context",
	"mcp-json",
	"ssh-json",
	"ssh-config",
	"omp-plugins",
	"agent-plugins",
	"claude",
	"claude-plugins",
	"codex",
	"gemini",
	"opencode",
	"skillshare",
	"cursor",
	"windsurf",
	"vscode",
	"cline",
	"github",
] as const;

/**
 * The isolation part of an isolated `omp -p` `--config` overlay (the lane reviewer's), built
 * from constants only (no input, so nothing to escape). Its `disabledProviders` replaces the user's list on purpose.
 */
export const ISOLATION_OVERLAY_YAML = [
	"disabledProviders:",
	...REVIEW_DISABLED_DISCOVERY.map((id) => `  - ${id}`),
	"mcp:",
	"  enableProjectConfig: false",
	"  shared: false",
	"lsp:", // no shared LSP daemon: a lane run's LSP state must not outlive it (omp defaults lsp.shared to true)
	"  shared: false",
	"autolearn:",
	"  enabled: false",
	"memory:",
	'  backend: "off"',
	"async:",
	"  printWake: false",
	"tools:", // a tool call the model only quotes in its text must not run (omp defaults tools.textToolCalls to true)
	"  textToolCalls: false",
	"",
].join("\n");

/**
 * The reviewer's `--config` overlay: the isolation part, and no model fallback — the receipt's `model` (and the
 * confidence scale it stands for) is the model that answered. omp's `retry.modelFallback` gates every switch to
 * `retry.fallbackChains`, and a `--config` overlay merges over the user's config.yml.
 */
export const REVIEW_OVERLAY_YAML = `${ISOLATION_OVERLAY_YAML}retry:\n  modelFallback: false\n`;

/** Section headers of the review prompt, in the order the reviewer reads them. */
export const REVIEW_SECTIONS = {
	spec: "## 1. 스펙",
	diff: "## 2. diff",
	checks: "## 3. 코어가 다시 돌린 [check:] 결과",
	claim: "## 4. 구현자 보고 — 마지막 대조용, 판정 근거로 쓰지 말 것",
} as const;

const VERDICT_LINE = /^VERDICT:\s*(CLEAR|BLOCK)\s*$/;
const CONFIDENCE_PREFIX = /^CONFIDENCE:/;
const CONFIDENCE_LINE = /^CONFIDENCE:\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*$/;

export interface LaneReviewDeps {
	ompBin: string;
	/** Config `ompProfile` of the reviewer's `omp -p` (the bot's own profile: login and models). */
	ompProfile?: string;
	/** The safety floors the daemon's `omp -p` children get (`--append-system-prompt`); `roleSoul` (`souls/review.md`, read per review) follows them. */
	systemPromptAppendix: string;
	roleSoul?: () => string;
	/** `<jabbu home>/reviews`: where the full diff of each review is written (0700 directory, 0600 files). */
	reviewsDir: string;
	/** HEAD of the lane's worktree (it must be the claim commit). */
	headOf(worktree: string): Promise<{ sha: string; clean: boolean }>;
	now(): number;
	run?: ProcessRunner;
	git?: GitRunner;
	inheritedEnv?: Record<string, string | undefined>;
	/** Where a failed removal of the review's overlay or cwd is logged. */
	log?: Pick<Logger, "warn">;
}

export interface LaneReviewInput {
	lane: LaneRow;
	model: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

/**
 * What the independent review reads of the change it judges: a closed lane's claim (`laneSubject`).
 */
export interface GateSubject {
	/** The key of the review file names: a lane's id (`laneId ?? name`). */
	id: string;
	title: string;
	brief: string | undefined;
	acceptance: readonly AcceptanceItem[];
	/** The commit judged (`""` when there is none); every receipt is bound to it. */
	sha: string;
	baseBranch: string | undefined;
	repo: string | undefined;
	/** The worktree at `sha`: the reviewer reads it. */
	worktree: string | undefined;
	/** The implementer's own report, shown to the reviewer last and for comparison only. */
	claim: { commit: string; summary: string } | undefined;
	/** The `[check: …]` results the core re-ran at `sha`. */
	checks: readonly LaneCheckResult[];
}

/** A lane as the review reads it: its claim commit, and the re-run checks only when they ran at that commit. */
export function laneSubject(lane: LaneRow): GateSubject {
	const { meta } = lane;
	return {
		id: meta.laneId ?? lane.name,
		title: lane.title,
		brief: meta.brief,
		acceptance: meta.acceptance ?? [],
		sha: meta.sha ?? "",
		baseBranch: meta.baseBranch,
		repo: meta.repo,
		worktree: meta.worktree,
		claim: meta.claim,
		checks: meta.checks?.head === meta.sha ? (meta.checks?.results ?? []) : [],
	};
}

/** `<dir>/<id>-<sha12>`: the stem of one review's files. */
export const gateFileStem = (dir: string, id: string, sha: string): string => join(dir, `${id}-${sha.slice(0, 12)}`);

/**
 * The isolation files of one review: the `--config` overlay `<reviewsDir>/<id>-<sha12>.omp.yml` and the empty cwd
 * `<reviewsDir>/<id>-<sha12>.cwd/` (the worktree is never the reviewer's cwd: its `.env` would apply).
 */
export const isolationPaths = (reviewsDir: string, id: string, sha: string): { configPath: string; cwd: string } => {
	const stem = gateFileStem(reviewsDir, id, sha);
	return { configPath: `${stem}.omp.yml`, cwd: `${stem}.cwd` };
};

/** The `[check:]` result lines of a review prompt. */
export const checkLines = (checks: readonly LaneCheckResult[]): string[] =>
	checks.map(
		(check) =>
			`- ${check.id}: ${check.ok ? "통과" : check.inconclusive ? "확인 불가" : "실패"} — ${redact(check.detail).slice(0, CHECK_DETAIL_MAX)}`,
	);

/** The reviewer's prompt: spec → diff → re-run checks → the subject's own report (for comparison only). */
export function reviewPrompt(input: { subject: GateSubject; diff: string; diffPath: string }): string {
	const { subject, diff, diffPath } = input;
	const sha = subject.sha === "" ? "?" : subject.sha;
	const { brief, acceptance, claim } = clipGateSections(subject);
	const checks = checkLines(subject.checks);
	const worktree = subject.worktree ?? "?";
	const head = [
		"너는 이 변경을 처음 보는 독립 리뷰어다. 파일을 고치지 말고 읽기만 한다.",
		"스펙·수락기준을 먼저 읽고, 이 diff가 그것을 실제로 충족하는지 판정한다. 아래 순서로 본다:",
		`- 스펙·수락기준을 diff가 실제로 충족하는가(필요하면 ${worktree}의 파일을 read·grep·glob으로 확인).`,
		`지금 작업 디렉터리는 빈 폴더다. grep·glob을 부를 때는 path에 반드시 위 worktree 절대경로(${worktree})를 넘겨라.`,
		"- 테스트를 빼거나 약화하지 않았는가.",
		"- 범위 밖 변경, 비밀값([REDACTED] 표시 포함), 되돌리기 어려운 부작용이 있는가.",
		"- 대상 저장소에 docs/architecture.md가 있으면 §10(하지 않는 것) 위반은 BLOCK이며, 지적 첫 줄을 `[설계 위반] §10 …`으로 쓴다.",
		"구현자 보고(4절)는 마지막에 대조만 하고 판정 근거로 쓰지 않는다.",
		"BLOCK이면 그 앞에 지적을 파일:줄과 함께 3개 이내로 쓴다.",
		"마지막 줄 바로 위에는 `CONFIDENCE: <0.00~1.00>` 한 줄을 쓴다. 이 판정이 맞을 확률이다. 스펙·수락기준을 diff에서 하나하나 확인했고 의심할 데가 없으면 0.9 이상, 일부를 확인하지 못했거나 diff가 잘려 다 못 읽었으면 0.7 이하로 쓴다. 다른 줄에는 CONFIDENCE를 쓰지 않는다.",
		"마지막 줄에는 정확히 `VERDICT: CLEAR` 또는 `VERDICT: BLOCK` 하나만 쓴다. 다른 줄에는 VERDICT를 쓰지 않는다.",
		"",
		REVIEW_SECTIONS.spec,
		`제목: ${subject.title}`,
		"",
		brief,
		"",
		"수락기준:",
		...acceptance,
		"",
		REVIEW_SECTIONS.diff,
		`기준: git merge-base ${subject.baseBranch ?? "?"} ${sha} .. ${sha}`,
	].join("\n");
	const tail = [
		"",
		REVIEW_SECTIONS.checks,
		...(checks.length === 0 ? ["(재실행 검사 없음)"] : checks),
		"",
		REVIEW_SECTIONS.claim,
		claim,
	].join("\n");
	// Multi-byte text can push 60000 characters past the argv limit: cut the diff further, never the other sections.
	const longer = diffCutNote(diffPath);
	const room = REVIEW_PROMPT_BYTES_MAX - byteLength(`${head}\n\`\`\`diff\n\n\`\`\`${longer}${tail}`);
	const { shown, note } = showDiff(diff, diffPath, room, REVIEW_DIFF_PROMPT_MAX);
	return `${head}\n\`\`\`diff\n${shown}\n\`\`\`${note}${tail}`;
}

/**
 * The verdict of a review run's output: its last non-empty line, and that line only. The confidence is set only when
 * exactly one line starts with `CONFIDENCE:`, it is the non-empty line right above the VERDICT line and it is a number
 * from 0 to 1; anything else leaves it unset without touching the verdict. Every `CONFIDENCE:` line is dropped from
 * the notes, well-formed or not.
 */
export function parseReviewVerdict(
	output: string,
): { verdict: "CLEAR" | "BLOCK"; notes: string; confidence?: number } | { reason: string } {
	const lines = output.split("\n").map((line) => line.trim());
	if (lines.filter((line) => /^VERDICT:/.test(line)).length > 1) return { reason: "VERDICT 여러 줄" };
	const last = lines.findLastIndex((line) => line !== "");
	const match = last < 0 ? null : VERDICT_LINE.exec(lines[last] ?? "");
	if (match === null) return { reason: "VERDICT 없음" };
	const confidenceLines = lines.filter((line) => CONFIDENCE_PREFIX.test(line));
	const above = lines.slice(0, last).findLast((line) => line !== "");
	const value = confidenceLines.length === 1 && above !== undefined ? CONFIDENCE_LINE.exec(above) : null;
	return {
		verdict: match[1] as "CLEAR" | "BLOCK",
		notes: output
			.split("\n")
			.slice(0, last)
			.filter((line) => !CONFIDENCE_PREFIX.test(line.trim()))
			.join("\n")
			.trim(),
		...(value === null ? {} : { confidence: Number(value[1]) }),
	};
}

/** A review confidence as cards and events show it: two decimals (`0.80`). */
export const formatConfidence = (confidence: number): string => confidence.toFixed(2);

/** What stands before the last `/` of a model name, its `:effort` dropped; behind a proxy that names the real provider. */
function providerPart(model: string): string | undefined {
	const name = model.replace(/:[^:/]*$/, "");
	const slash = name.lastIndexOf("/");
	return slash <= 0 ? undefined : name.slice(0, slash);
}

/**
 * Why the review model is a weak second opinion on the worker's: the same provider, a lower lane tier, or both;
 * `undefined` when neither is known to hold. `tierModels`: the tiers the lane was started with. A model on several
 * tiers counts as the highest of them. Shown on the receipt and the card only, never read by the auto-merge.
 */
export function reviewModelWarning(input: {
	workerModel: string | undefined;
	workerTier: LaneModelTier | undefined;
	reviewModel: string;
	tierModels: LaneModelTiers | undefined;
}): string | undefined {
	const { workerModel, workerTier, reviewModel, tierModels } = input;
	const provider = providerPart(reviewModel);
	const tier = LANE_MODEL_TIERS.find((name) => tierModels?.[name] === reviewModel);
	const warnings = [
		...(provider !== undefined && workerModel !== undefined && providerPart(workerModel) === provider
			? [`작업 모델과 같은 공급자(${provider})`]
			: []),
		...(tier !== undefined &&
		workerTier !== undefined &&
		LANE_MODEL_TIERS.indexOf(tier) > LANE_MODEL_TIERS.indexOf(workerTier)
			? [`작업 모델보다 낮은 등급(${tier} < ${workerTier})`]
			: []),
	];
	return warnings.length === 0 ? undefined : warnings.join(" · ");
}

/** Reviews the lane's claim commit once; resolves with its receipt and never throws. */
export function reviewLane(input: LaneReviewInput, deps: LaneReviewDeps): Promise<LaneReview> {
	const { lane, ...rest } = input;
	return reviewSubject({ subject: laneSubject(lane), ...rest }, deps);
}

export interface GateReviewInput {
	subject: GateSubject;
	model: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

/** Reviews the subject's commit once; resolves with its receipt and never throws. */
export async function reviewSubject(input: GateReviewInput, deps: LaneReviewDeps): Promise<LaneReview> {
	const { subject, model } = input;
	const { sha } = subject;
	let runtime: ReceiptRuntime | undefined;
	const receipt = (verdict: LaneReview["verdict"], text: string, reason?: string): LaneReview => {
		// The findings sit right above the VERDICT line: a long output keeps its end.
		const notes = redact(text.trim());
		return {
			sha,
			verdict,
			model,
			at: deps.now(),
			notes: notes.length > NOTES_MAX ? `…${notes.slice(-(NOTES_MAX - 1))}` : notes,
			...(reason === undefined ? {} : { reason }),
			...(runtime === undefined ? {} : { runtime }),
		};
	};
	const inconclusive = (reason: string, notes = ""): LaneReview => receipt("inconclusive", notes, reason);
	const { repo, worktree, baseBranch } = subject;
	if (sha === "" || repo === undefined || worktree === undefined || baseBranch === undefined) {
		return inconclusive("레인에 worktree나 클레임 커밋이 없음");
	}
	try {
		const head = await deps.headOf(worktree);
		if (head.sha !== sha) return inconclusive(`worktree HEAD ${head.sha.slice(0, 12)}가 클레임 커밋이 아님`);
		const git = deps.git ?? localReadGit;
		// Not `meta.baseSha`: `!reopen` moves it to the previous claim, and the review must see the lane's whole work.
		const base = await forkPoint(git, repo, baseBranch, sha);
		const baseSha = base.stdout.trim();
		if (base.code !== 0 || baseSha === "") return inconclusive("diff 기준점 없음");
		const range = `${baseSha}..${sha}`;
		const diffArgs = ["-C", repo, "-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color"];
		const stat = await git([...diffArgs, "--stat", range]);
		const full = await git([...diffArgs, "--unified=3", range]);
		if (stat.code !== 0 || full.code !== 0) return inconclusive("diff 수집 실패");
		const diff = redact(`${stat.stdout.trimEnd()}\n\n${full.stdout}`);
		const diffPath = `${gateFileStem(deps.reviewsDir, subject.id, sha)}.diff`;
		mkdirSync(deps.reviewsDir, { recursive: true, mode: 0o700 });
		chmodSync(deps.reviewsDir, 0o700);
		writeFileSync(diffPath, diff, { mode: 0o600 });
		chmodSync(diffPath, 0o600);
		const isolation = isolationPaths(deps.reviewsDir, subject.id, sha);
		const printOptions = reviewPrintOptions(isolation, { subject, diff, diffPath, input, deps });
		const baseTip = await git(["-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${baseBranch}^{commit}`]);
		runtime = receiptRuntime({
			head: head.sha,
			...(baseTip.code === 0 && baseTip.stdout.trim() !== "" ? { base: baseTip.stdout.trim() } : {}),
			overlay: overlayHash(REVIEW_OVERLAY_YAML),
			argv: argvForReceipt(ompPrintArgs(printOptions)),
		});
		let result: Awaited<ReturnType<typeof runOmpPrint>>;
		try {
			result = await runIsolated(isolation, printOptions);
		} finally {
			dropFiles([diffPath, isolation.configPath, isolation.cwd], deps.log);
		}
		if (input.signal?.aborted === true) return inconclusive("중단됨");
		if (result.timedOut) return inconclusive("시간 초과", result.output);
		if (result.code !== 0) return inconclusive(result.failure ?? "종료 코드 없음", result.output);
		const parsed = parseReviewVerdict(result.output);
		if ("reason" in parsed) return inconclusive(parsed.reason, result.output);
		const reviewed = receipt(parsed.verdict, parsed.notes);
		return parsed.confidence === undefined ? reviewed : { ...reviewed, confidence: parsed.confidence };
	} catch (error) {
		return inconclusive(`리뷰 실행 실패: ${String(error).slice(0, 200)}`);
	}
}

/** The reviewer's `omp -p` run: isolated in its overlay and empty cwd, read-only tools, the review prompt. */
function reviewPrintOptions(
	isolation: { configPath: string; cwd: string },
	ctx: { subject: GateSubject; diff: string; diffPath: string; input: GateReviewInput; deps: LaneReviewDeps },
): OmpPrintOptions {
	const { subject, diff, diffPath, input, deps } = ctx;
	return {
		task: reviewPrompt({ subject, diff, diffPath }),
		cwd: isolation.cwd,
		isolation: { configPath: isolation.configPath },
		systemPromptAppendix: deps.systemPromptAppendix + (deps.roleSoul?.() ?? ""),
		ompBin: deps.ompBin,
		timeoutMs: input.timeoutMs,
		maxChars: OUTPUT_MAX,
		stdoutMode: "head-tail",
		model: input.model,
		tools: REVIEW_TOOLS,
		...(input.signal === undefined ? {} : { signal: input.signal }),
		...(deps.run === undefined ? {} : { run: deps.run }),
		...(deps.inheritedEnv === undefined ? {} : { inheritedEnv: deps.inheritedEnv }),
		...(deps.ompProfile === undefined ? {} : { ompProfile: deps.ompProfile }),
	};
}

/** Writes the overlay (0600) and a fresh empty cwd (0700), then runs the reviewer isolated in them. */
async function runIsolated(
	isolation: { configPath: string; cwd: string },
	options: OmpPrintOptions,
): Promise<Awaited<ReturnType<typeof runOmpPrint>>> {
	writeFileSync(isolation.configPath, REVIEW_OVERLAY_YAML, { mode: 0o600 });
	chmodSync(isolation.configPath, 0o600);
	// A leftover of an earlier run (killed daemon) must not be the reviewer's cwd content.
	rmSync(isolation.cwd, { force: true, recursive: true });
	mkdirSync(isolation.cwd, { mode: 0o700 });
	chmodSync(isolation.cwd, 0o700);
	return runOmpPrint(options);
}

/** Removes a review's diff file, overlay and cwd whatever the run's end; a failure is logged, never thrown. */
function dropFiles(paths: readonly string[], log: LaneReviewDeps["log"]): void {
	for (const path of paths) {
		try {
			rmSync(path, { force: true, recursive: true });
		} catch (error) {
			log?.warn("lane_review_file_remove_failed", { file: path, error: String(error) });
		}
	}
}
