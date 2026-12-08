import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import type { Logger } from "../log";
import { redact } from "../redact";
import { type Candidate, DEFAULT_CANDIDATES, dateIn, foldCandidates } from "./candidates";
import { DAY_MS, type LedgerEvent, parseLedger } from "./ledger";

/**
 * The two records of the learning loop's third stage. `appendOpsChangeExperiment` writes one line into
 * `<workspaceDir>/experiments.md` after an owner-approved skill install, so a later retro does not see the change as
 * unregistered noise (it is not an experiment: no hypothesis, metric or verdict). `maybeWriteWeeklyRepairDraft` folds
 * `candidates.jsonl` into one repair `[TASK]` draft per ISO week; the draft is text only - nothing runs it and it
 * never edits rules (D21).
 */

/** Heading of the non-experiment section in `experiments.md`; `## ` ends the entry above it, so rotation keeps it. */
export const OPS_SECTION = "## 운영 변경 기록";

export type OpsChangeKind =
	| "skill-install"
	| "skill-patch"
	| "skill-rollback"
	| "apply"
	| "omp-update"
	| "omp-superkit"
	| "config-reload";

/**
 * Routine automatic refreshes stay out of the ledger: apply receipts (`apply-*.json`), `omp`·`omp-superkit` updates
 * and a config `reload` are scheduled echoes of the install itself, so recording them would recreate the noise this
 * helper removes. Only an owner-approved skill install or patch (the approval card) or an owner-run skill rollback
 * earns a line.
 */
const ROUTINE_REFRESH: readonly OpsChangeKind[] = ["apply", "omp-update", "omp-superkit", "config-reload"];

export const isRoutineRefresh = (kind: OpsChangeKind): boolean => ROUTINE_REFRESH.includes(kind);

export interface OpsChange {
	kind: OpsChangeKind;
	/** Skill name for `skill-install`·`skill-patch`·`skill-rollback`. */
	name?: string;
	now: number;
	timeZone: string;
}

/** The one line for `change`, or undefined when the change is a routine refresh (or has no name to record). */
export function renderOpsChangeLine(change: OpsChange): string | undefined {
	if (isRoutineRefresh(change.kind) || change.name === undefined || change.name === "") return undefined;
	const verb = change.kind === "skill-install" ? "신설" : change.kind === "skill-rollback" ? "복원" : "갱신";
	const via = change.kind === "skill-rollback" ? "롤백" : "승인 카드 설치";
	return `- ${dateIn(change.now, change.timeZone)} 스킬 ${verb} \`${change.name}\` — ${via}(자동 기록, 실험 아님)`;
}

/** Appends `line` as the last line of the ops section, creating the section at the end of the file when absent. */
function withOpsLine(text: string, line: string): string {
	const heading = text.indexOf(`${OPS_SECTION}\n`);
	if (heading === -1) {
		const base = text === "" || text.endsWith("\n\n") ? text : text.endsWith("\n") ? `${text}\n` : `${text}\n\n`;
		return `${base}${OPS_SECTION}\n${line}\n`;
	}
	const from = heading + OPS_SECTION.length + 1;
	const next = text.indexOf("\n## ", from);
	const end = next === -1 ? text.length : next + 1;
	const body = text.slice(0, end).replace(/\n+$/, "");
	const tail = text.slice(end);
	return tail === "" ? `${body}\n${line}\n` : `${body}\n${line}\n\n${tail}`;
}

/**
 * Records `change` as one line in the ledger's ops section and returns that line (`undefined` when it is exempt or
 * already there). The rewrite is guarded: if the ledger moved between read and rename (an appended entry, the hourly
 * rotation) the write is abandoned instead of overwriting it.
 */
export function appendOpsChangeExperiment(path: string, change: OpsChange): string | undefined {
	const line = renderOpsChangeLine(change);
	if (line === undefined) return undefined;
	const before = existsSync(path) ? statSync(path) : undefined;
	const text = before === undefined ? "" : readFileSync(path, "utf8");
	if (text.split("\n").some((existing) => existing.trimEnd() === line)) return undefined;
	const next = withOpsLine(text, line);
	writeFileAtomic(path, next, {
		mode: before === undefined ? 0o644 : before.mode & 0o777,
		beforeRename: () => {
			const now = existsSync(path) ? statSync(path) : undefined;
			if (now?.size !== before?.size || now?.mtimeMs !== before?.mtimeMs)
				throw new Error(`experiments ledger changed under the ops record: ${path}`);
		},
	});
	return line;
}

/**
 * Records an owner-approved skill install or an owner-run skill rollback in the ledger. A failed write is logged and
 * never undoes the install or rollback, and an exempt or already-recorded change logs nothing.
 */
export function recordOpsChange(
	log: Logger,
	config: { workspaceDir: string; timezone: string },
	proposal: { name: string; action: "create" | "patch" | "rollback" },
	now: number,
): void {
	try {
		const line = appendOpsChangeExperiment(join(config.workspaceDir, "experiments.md"), {
			kind:
				proposal.action === "create"
					? "skill-install"
					: proposal.action === "rollback"
						? "skill-rollback"
						: "skill-patch",
			name: proposal.name,
			now,
			timeZone: config.timezone,
		});
		if (line !== undefined) log.info("ops_change_recorded", { name: proposal.name });
	} catch (error) {
		log.warn("ops_change_record_failed", { name: proposal.name, error: String(error) });
	}
}

/** Days of `seen` history the weekly draft folds. */
export const WEEKLY_DRAFT_WINDOW_DAYS = 14;

const REPAIR_KINDS: Record<string, true> = { rule: true, fix: true };

/** ISO-8601 week (Monday-first, week 1 holds the first Thursday) of the `timeZone` calendar day `ms` falls on. */
export function isoWeekOf(ms: number, timeZone: string): { year: number; week: number } {
	const parts = dateIn(ms, timeZone).split("-");
	const date = new Date(
		Date.UTC(
			Number.parseInt(parts[0] ?? "", 10),
			Number.parseInt(parts[1] ?? "", 10) - 1,
			Number.parseInt(parts[2] ?? "", 10),
		),
	);
	const offset = (date.getUTCDay() + 6) % 7; // Monday = 0
	date.setUTCDate(date.getUTCDate() - offset + 3); // the Thursday of this week decides the ISO year
	const year = date.getUTCFullYear();
	const jan4 = new Date(Date.UTC(year, 0, 4));
	const jan4Offset = (jan4.getUTCDay() + 6) % 7;
	jan4.setUTCDate(jan4.getUTCDate() - jan4Offset + 3);
	return { year, week: 1 + Math.round((date.getTime() - jan4.getTime()) / (7 * DAY_MS)) };
}

/** `weekly-repair-draft-YYYY-Www.md` for the ISO week of `ms`. */
export function weeklyDraftFileName(ms: number, timeZone: string): string {
	const { year, week } = isoWeekOf(ms, timeZone);
	return `weekly-repair-draft-${year}-W${String(week).padStart(2, "0")}.md`;
}

/**
 * The week's top repair candidate: repeated `rule`·`fix` problems inside the window, most distinct days first, ties by
 * key. Only keys the card system would still raise: at least `minDays` distinct days, not approved, not already
 * proposed (its card is open or snoozed), and not twice-rejected (the card system never asks about those again).
 * Once-rejected keys stay eligible, like `dueCandidates`.
 */
export function pickWeeklyRepairCandidate(events: LedgerEvent[], now: number): Candidate | undefined {
	return foldCandidates(events, now, { windowDays: WEEKLY_DRAFT_WINDOW_DAYS })
		.filter(
			(cand) =>
				REPAIR_KINDS[cand.kind] === true &&
				cand.distinctDays >= DEFAULT_CANDIDATES.minDays &&
				cand.status !== "approved" &&
				cand.status !== "proposed" &&
				!(cand.status === "rejected" && cand.rejections >= 2),
		)
		.sort((a, b) => b.distinctDays - a.distinctDays || a.key.localeCompare(b.key))[0];
}

/** The draft body: candidate evidence, a repair sketch, the checks to run, and the D21 "draft only" rule. */
export function renderWeeklyRepairDraft(
	cand: Candidate,
	meta: { now: number; timeZone: string; ledgerPath: string },
): string {
	const stamp = `${dateIn(meta.now, meta.timeZone)} (${meta.timeZone})`;
	const squashed = (text: string) => redact(text.replace(/\s+/g, " ").trim());
	const evidence = cand.evidence === "" ? "(없음)" : squashed(cand.evidence);
	return [
		`# 주간 Top-1 수선 [TASK] 초안 — ${weeklyDraftFileName(meta.now, meta.timeZone).replace(/^weekly-repair-draft-|\.md$/g, "")}`,
		"",
		`- 만든 때: ${stamp}`,
		`- 출처: \`${meta.ledgerPath}\`의 최근 ${WEEKLY_DRAFT_WINDOW_DAYS}일 \`rule\`·\`fix\` 후보 가운데 최다 반복 1건`,
		"- 자동 실행 금지(D21): 이 파일은 초안일 뿐이며, 착수는 오너 승인 뒤 별도 `[TASK]` 등록으로 한다. 규칙·페르소나 파일은 이 초안이 직접 고치지 않는다.",
		"",
		"## 후보",
		"",
		`- key: \`${cand.key}\``,
		`- 종류: \`${cand.kind}\``,
		`- 반복: ${cand.distinctDays}일 (${cand.days.join(", ")})`,
		`- 근거: ${evidence}`,
		`- 요약: ${squashed(cand.summary)}`,
		"",
		"## 수선 범위(제안)",
		"",
		"- 재발 지점을 먼저 재현하는 시험을 하나 추가하고, 원인 클래스를 닫는 최소 변경만 한다.",
		"- 같은 key의 `seen`이 남지 않도록 회고 문장·점검 항목 가운데 원인을 지목하는 곳을 함께 고친다.",
		"",
		"## 검증",
		"",
		"- 고친 파일의 시험, `bun test`, `bun run check`, `bun run knip`.",
		"",
		"## 반증",
		"",
		`- 다음 ${WEEKLY_DRAFT_WINDOW_DAYS}일 창에서 같은 key의 \`seen\`이 3일 이상 다시 나타나면 수선이 빗나간 것이다.`,
		"",
	].join("\n");
}

export interface WeeklyDraftResult {
	/** `written`: a new draft; `exists`: this ISO week already has one; `no-candidate`: nothing to draft. */
	status: "written" | "exists" | "no-candidate";
	path?: string;
	/** The candidate the new draft was written for (only when `written`). */
	key?: string;
}

/**
 * Writes at most one draft per ISO week: an existing file for the week wins, so repeated sweeps never rewrite it with
 * a different candidate. A missing or unparsable ledger is simply no candidate.
 */
export function maybeWriteWeeklyRepairDraft(deps: {
	ledgerPath: string;
	outputDir: string;
	now: number;
	timeZone: string;
}): WeeklyDraftResult {
	if (!existsSync(deps.ledgerPath)) return { status: "no-candidate" };
	const cand = pickWeeklyRepairCandidate(parseLedger(readFileSync(deps.ledgerPath, "utf8")), deps.now);
	if (cand === undefined) return { status: "no-candidate" };
	const path = join(deps.outputDir, weeklyDraftFileName(deps.now, deps.timeZone));
	if (existsSync(path)) return { status: "exists", path };
	writeFileAtomic(path, renderWeeklyRepairDraft(cand, deps), { mode: 0o644 });
	return { status: "written", path, key: cand.key };
}
