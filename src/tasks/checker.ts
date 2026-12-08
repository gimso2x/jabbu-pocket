import { createHash } from "node:crypto";
import { cutCodePointSafe } from "../channel/text";
import { classifyLaneCompletion, type IntegrityRefusal } from "../lanes/integrity";
import { coordinationRefusals } from "../lanes/lane-diff";
import type { OldBlockAt } from "../lanes/old-block-lookup";
import { redactThenClip } from "../redact";
import {
	type AcceptanceItem,
	oneLine,
	type ProgressStep,
	parseOutcome,
	parseProgress,
	parseSpec,
	stripAcPrefix,
	type TaskRisk,
} from "./docs";
import { parseIsoMs } from "./iso-ms";
import { checkSignalsOf } from "./signals";

export const COMMIT_HASH = /^[0-9a-f]{7,40}$/;
const COMMIT_CHECK_POOL = 4; // `commitCheck` runs at most this many at once, so one judgement cannot stall the sweep
const TEST_EVIDENCE = /\S.*(?:→|->)\s*\S/;

export interface CheckInput {
	/** Acceptance criteria as registered; the spec file must still say exactly this. */
	snapshot: readonly AcceptanceItem[];
	/** File contents; `undefined` = the file does not exist. */
	spec: string | undefined;
	progress: string | undefined;
	outcome: string | undefined;
	/** Whether a commit is the task's own: in `baseSha..branch` (injected: `commitOnTaskBranch`). */
	commitCheck(hash: string): Promise<CommitCheck>;
	/**
	 * Runs the `[check: …]` signals of the snapshot in the task worktree (injected by the sweep only). Called once all
	 * other conditions are met; absent → checks are not run and the judgement stands on the documents alone.
	 */
	runChecks?(checks: readonly TaskCheckRequest[]): Promise<TaskChecksRun | TaskChecksPending>;
	/**
	 * The task branch's diff since its docs commit, for the lane integrity classifier (injected by the sweep only, like
	 * `runChecks`). Called once all other conditions are met, before the checks; absent → the diff is not read.
	 * `declared`: the task's context and the plan files its spec names (spec.md and outcome.md, whose `## 지운 export`
	 * lists intended removals, are added here). */
	integrity?(): Promise<{ diff: string; declared?: string; oldBlockAt?: OldBlockAt } | { error: string }>;
}

/** Integrity refusals that hold a task short of the outcome; the other categories only warn on the card. */
const BLOCKING_INTEGRITY: ReadonlySet<IntegrityRefusal["category"]> = new Set([
	"unfinished_work_marker",
	"skipped_test",
	"stub_implementation",
]);
const INTEGRITY_EXCERPT_MAX = 160;
const INTEGRITY_ERROR_MAX = 120;

/** One signal of one criterion's `[check: …]`, as registered. */
export interface TaskCheckRequest {
	id: string;
	signal: string;
}

export interface TaskCheck extends TaskCheckRequest {
	ok: boolean;
	detail: string;
	/** Timed out (`SignalCheck.inconclusive`): not ok, but no violation either. */
	inconclusive?: true;
}

/** `deferred`: the checks were not run (e.g. uncommitted changes) and this is why; otherwise every result at `head`. A
 * deferred run carries the HEAD it ran at, so the retry suppression can tell it from a run at another HEAD. */
export type TaskChecksRun = { deferred: string; head?: string } | { head: string; results: TaskCheck[] };

/**
 * The checks are queued or running outside the judgement (`TaskCheckRunner`): the judgement does not wait for them and
 * is not reached. Unlike `deferred`, this is nothing for the worker to fix, so it never becomes a problem.
 */
export interface TaskChecksPending {
	pending: string;
}

/** Every check signal of the registered criteria; a malformed block becomes one signal that fails when run. */
export function taskChecksOf(snapshot: readonly AcceptanceItem[]): TaskCheckRequest[] {
	return snapshot.flatMap((item) => {
		try {
			return checkSignalsOf(item.text).map((signal) => ({ id: item.id, signal }));
		} catch {
			return [{ id: item.id, signal: item.text.slice(item.text.lastIndexOf("[check:")) }];
		}
	});
}

/**
 * `ok`: on the task branch after its docs commit · `missing`: not in the repository · `not_on_branch`: anywhere else
 * (main, another branch, the docs commit itself) · `no_base`: the branch has no docs commit to measure from.
 */
export type CommitCheck = "ok" | "missing" | "not_on_branch" | "no_base";

export interface TaskJudgement {
	reached: boolean;
	acChecked: number;
	acTotal: number;
	stepsDone: number;
	stepsTotal: number;
	/** PROGRESS.md `status` as written (`working`, `blocked`, or something the agent should not write). */
	status: string;
	/** PROGRESS.md `updated` as written. */
	updatedAt: string;
	/** `updatedAt` as epoch ms, `undefined` when missing or unparsable. */
	updatedAtMs: number | undefined;
	specChanged: boolean;
	/** Fingerprint of the spec's acceptance section — the dedup key of the spec-change notice. */
	specKey: string;
	blocked: boolean;
	/** PROGRESS.md `needs_owner: yes` (the agent says only the owner can unblock it); `false` when absent. */
	needsOwner: boolean;
	blockedReason: string;
	/** The decision request written beside `status: blocked` (`""`/`false` when unwritten; `fallbackOk`: reversible). */
	decision: { question: string; recommend: string; impact: string; fallbackOk: boolean };
	current: string;
	/** PROGRESS.md `restated` as written (`""` when absent); posted once per value, never part of the judgement. */
	restated: string;
	/** Per-AC evidence lines (`commit …`, `test …`, `file …`) as written, for the report. */
	evidence: Record<string, string[]>;
	/** outcome.md `## 요약` lines as parsed (`[]` without the file); shown on the card, never part of the judgement. */
	summary: string[];
	/** `[check: …]` results the sweep ran for this judgement; `[]` when the task has none or they were not run. */
	checks: TaskCheck[];
	/** HEAD at which every `[check: …]` passed although PROGRESS.md says `blocked` and nothing else is unmet — the */
	/** block may have been a check-environment failure that is gone now. Absent otherwise. */
	blockedChecksPassHead?: string;
	/** `무결성 <category>: <excerpt>` lines that do not hold the outcome but go on the card; `[]` without a diff read. */
	integrityWarnings: string[];
	pathRisk?: { floor: TaskRisk; hits: string[] }; // set by `evaluateTask` from the integrity diff; not in `reachKey`
	/** Fingerprint of everything the judgement stands on — the dedup key of the "reached" notice. */
	reachKey: string;
	/** The registered acceptance items with their spec.md checkbox, for display (not part of the judgement). */
	acceptance: Array<{ id: string; text: string; checked: boolean }>;
	/** PROGRESS.md steps as written, for display (not part of the judgement). */
	steps: Array<{ id: string; text: string; done: boolean }>;
	/** Why the judgement waits on `[check: …]` that are queued or running (`check 실행 중`); absent otherwise. */
	pendingChecks?: string;
	/** Human-readable unmet conditions the worker can fix; empty when `reached` (or while `pendingChecks`). */
	problems: string[];
}

/** sha256 of the JSON form, first 12 hex characters: the dedup key of a notice. */
export const digest = (value: unknown): string =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

/**
 * The only place a task's outcome is decided: registered acceptance snapshot × spec checkboxes × outcome evidence ×
 * commit existence. PROGRESS.md contributes the blocked flag and bookkeeping only — its own `review`/`done` status
 * and any prose never count as completion.
 */
export async function checkTask(input: CheckInput): Promise<TaskJudgement> {
	const problems: string[] = [];
	const specDoc = input.spec === undefined ? undefined : parseSpec(input.spec);
	const progress = input.progress === undefined ? undefined : parseProgress(input.progress);
	const outcome = input.outcome === undefined ? undefined : parseOutcome(input.outcome);
	if (specDoc === undefined) problems.push("spec.md를 읽을 수 없습니다");
	if (progress === undefined) problems.push("PROGRESS.md를 읽을 수 없습니다");
	if (outcome === undefined) problems.push("outcome.md를 읽을 수 없습니다");

	const same =
		specDoc?.hasAcceptanceSection &&
		specDoc.malformed.length === 0 &&
		specDoc.acceptance.length === input.snapshot.length &&
		specDoc.acceptance.every((item, index) => {
			const registered = input.snapshot[index] as AcceptanceItem;
			return item.id === registered.id && oneLine(item.text) === oneLine(registered.text);
		});
	const specChanged = specDoc !== undefined && !same;
	if (specDoc !== undefined && !same) problems.push("spec.md 수락기준이 등록 스냅샷과 다릅니다(개수·ID·문구)");

	const checkedIds = new Set(specDoc?.acceptance.filter((item) => item.checked).map((item) => item.id));
	const evidence: Record<string, string[]> = {};
	const commits = new Set<string>();
	for (const item of input.snapshot) {
		if (specDoc !== undefined && !checkedIds.has(item.id))
			problems.push(`${item.id}: spec.md 체크박스가 [x]가 아닙니다`);
		if (outcome === undefined) continue;
		const section = outcome.sections.get(item.id);
		if (section === undefined) {
			problems.push(`${item.id}: outcome.md에 절이 없습니다`);
			continue;
		}
		const lines: string[] = [];
		let proofs = 0;
		for (const entry of section.commits) {
			const hash = entry.split(/\s+/, 1)[0] ?? "";
			if (!COMMIT_HASH.test(hash))
				problems.push(`${item.id}: commit 해시 형식이 아닙니다: ${redactThenClip(entry, 40)}`);
			else {
				commits.add(hash);
				proofs += 1;
			}
			lines.push(`commit ${entry}`);
		}
		for (const entry of section.tests) {
			if (TEST_EVIDENCE.test(entry)) proofs += 1;
			else problems.push(`${item.id}: test 증거는 '<명령> → <결과 줄>' 형식이어야 합니다`);
			lines.push(`test ${entry}`);
		}
		for (const entry of section.files) lines.push(`file ${entry}`);
		if (proofs === 0) problems.push(`${item.id}: commit 또는 test 증거가 없습니다`);
		evidence[item.id] = lines;
	}

	// Anything but a commit the task itself made is an unmet condition, never a pass.
	for (let at = 0, hashes = [...commits]; at < hashes.length; at += COMMIT_CHECK_POOL) {
		const batch = hashes.slice(at, at + COMMIT_CHECK_POOL);
		const found = await Promise.all(batch.map((hash) => input.commitCheck(hash)));
		batch.forEach((hash, index) => {
			if (found[index] === "missing") problems.push(`commit ${hash}가 워크트리 저장소에 없습니다`);
			else if (found[index] === "not_on_branch")
				problems.push(`commit ${hash}는 task 브랜치(기준점 base_sha 이후)의 새 커밋이 아닙니다`);
			else if (found[index] === "no_base")
				problems.push(`task 기준점(base_sha)이 없어 commit ${hash}를 확인할 수 없습니다`);
		});
	}

	const status = progress?.status ?? "";
	const blocked = status === "blocked";
	if (blocked)
		problems.push(`PROGRESS.md status가 blocked입니다${progress?.blockedReason ? `: ${progress.blockedReason}` : ""}`);

	// The diff is read for an otherwise complete task, or a blocked-only one, before any check process runs.
	const integrityWarnings: string[] = [];
	const blockedOnly = blocked && problems.length === 1;
	if ((problems.length === 0 || blockedOnly) && input.integrity !== undefined) {
		const read = await input.integrity();
		if ("error" in read) {
			problems.push(`diff를 읽지 못해 무결성 검사를 미룹니다: ${redactThenClip(read.error, INTEGRITY_ERROR_MAX)}`);
		} else {
			for (const refusal of coordinationRefusals(read.diff))
				problems.push(`무결성 ${refusal.category}: ${refusal.excerpt.slice(0, INTEGRITY_EXCERPT_MAX)}`);
			const refusals = classifyLaneCompletion({
				summary: (outcome?.summary ?? []).join("\n"),
				diff: read.diff,
				oldBlockAt: read.oldBlockAt,
				declared: `${input.spec ?? ""}\n${input.outcome ?? ""}\n${read.declared ?? ""}`,
			});
			for (const refusal of refusals)
				(BLOCKING_INTEGRITY.has(refusal.category) ? problems : integrityWarnings).push(
					`무결성 ${refusal.category}: ${refusal.excerpt.slice(0, INTEGRITY_EXCERPT_MAX)}`,
				);
		}
	}

	// The checks run last and only on an otherwise complete task: a run is a real process in the worktree.
	const requests = taskChecksOf(input.snapshot);
	let checkRun: { head: string; results: TaskCheck[] } | undefined;
	let blockedChecksPassHead: string | undefined;
	let pendingChecks: string | undefined;
	// A task blocked with nothing else unmet still gets its checks run (cached per HEAD): a block caused by the check
	// environment (a tool missing on the check PATH) clears on its own once the checks pass, instead of waiting for a
	// manual resume. The result only marks the judgement; the block itself stays the agent's to lift.
	if (requests.length > 0 && (problems.length === 0 || blockedOnly) && input.runChecks !== undefined) {
		const run = await input.runChecks(requests);
		if ("pending" in run) {
			// Not an unmet condition: the block (if any) is the only problem, and the worker is told nothing.
			if (!blockedOnly) pendingChecks = run.pending;
		} else if (blockedOnly) {
			if (!("deferred" in run) && run.results.every((result) => result.ok) && problems.length === 1)
				blockedChecksPassHead = run.head;
		} else if ("deferred" in run) problems.push(run.deferred);
		else {
			checkRun = run;
			for (const check of run.results.filter((result) => !result.ok))
				problems.push(`check ${check.id} 실패: ${cutCodePointSafe(check.detail, 120)}`);
		}
	}

	const steps: ProgressStep[] = progress?.steps ?? [];
	const updatedAt = progress?.updated ?? "";
	const reached = problems.length === 0 && pendingChecks === undefined;
	return {
		reached,
		acChecked: input.snapshot.filter((item) => checkedIds.has(item.id)).length,
		acTotal: input.snapshot.length,
		stepsDone: steps.filter((step) => step.done).length,
		stepsTotal: steps.length,
		status,
		updatedAt,
		updatedAtMs: updatedAt === "" ? undefined : parseIsoMs(updatedAt),
		specChanged,
		specKey: digest(specDoc?.acceptance ?? null),
		blocked,
		needsOwner: progress?.needsOwner ?? false,
		blockedReason: progress?.blockedReason ?? "",
		decision: {
			question: progress?.question ?? "",
			recommend: progress?.recommend ?? "",
			impact: progress?.impact ?? "",
			fallbackOk: progress?.fallbackOk ?? false,
		},
		current: progress?.current ?? "",
		restated: progress?.restated ?? "",
		evidence,
		summary: outcome?.summary ?? [],
		checks: checkRun?.results ?? [],
		...(blockedChecksPassHead === undefined ? {} : { blockedChecksPassHead }),
		integrityWarnings,
		// `head`/`checks`/`integrityWarnings` are absent (dropped by JSON) without a check run or a warning, so such a
		// task keeps its former key. `updatedAt` stays out: a clock-only rewrite is not a new reach, so the sweep
		// stays silent instead of posting a second reached card and re-running auto-land on the same tip.
		reachKey: digest({
			spec: specDoc?.acceptance,
			evidence,
			head: checkRun?.head,
			checks: checkRun?.results,
			integrityWarnings: integrityWarnings.length === 0 ? undefined : integrityWarnings,
		}),
		acceptance: input.snapshot.map((item) => ({
			id: item.id,
			text: stripAcPrefix(item.text),
			checked: checkedIds.has(item.id),
		})),
		steps: steps.map((step) => ({ id: step.id, text: step.text, done: step.done })),
		...(pendingChecks === undefined ? {} : { pendingChecks }),
		problems,
	};
}

/** `AC n/m · 단계 n/m · status · 마지막 갱신` — the one-line summary for output reads and the CLI. */
export function summarizeJudgement(judgement: TaskJudgement, taskStatus: string): string {
	return `AC ${judgement.acChecked}/${judgement.acTotal} · 단계 ${judgement.stepsDone}/${judgement.stepsTotal} · ${taskStatus} · ${judgement.updatedAt === "" ? "갱신 없음" : judgement.updatedAt}`;
}
