/**
 * The four task documents (context / spec / PROGRESS / outcome): renderers for the files the bot writes and parsers
 * for the files the agent edits. Renderer and parser live together so the format has one definition.
 */
import { cutCodePointSafe } from "../channel/text";
import type { AcceptanceItem } from "../lane-meta-deps";
import { TASK_RISKS, type TaskRisk } from "../lane-meta-deps";
import { LANE_MODEL_TIERS, type LaneModelTier } from "../model-tiers";
import { redact, redactSecrets } from "../redact";
import { TASK_PATH_PATTERN } from "../ref-safety";
import { localIso } from "../time";
import { type BaseInfo, baseFrontmatter, baseLine, parseBranchBase } from "./base-ref";
import { trailingCheckOpen } from "./signal-scan";
import { assertCheckPlacement, checkSignalsOf, parseChecks, type Signal, SignalSyntaxError } from "./signals";
import { TaskSpecError } from "./spec-error";

export const TASK_ID_PATTERN = /^T-\d{8}-\d{2,}$/;
const NEW_SPEC_KEY =
	/^(title|risk|goal|scope|exclusions|acceptance|falsePasses|repo|background|assumptions|tier|tierReason|tierConfidence|branch|base)$/;
const MAX_ORIGINAL_CHARS = 8_000;

/** What the session hands to `jabbu_dispatch taskSpec` for a new task. */
export interface NewTaskSpec {
	title: string;
	risk: TaskRisk;
	goal: string;
	scope: string[];
	exclusions: string[];
	falsePasses?: string[];
	acceptance: string[];
	repo: string;
	background?: string;
	/** The session's own reading of the owner's request (`[가정]`), shown on the accepted card. */
	assumptions?: string;
	/** The worker tier the session asked for; the default and the L3+ raise are applied after the risk floor. */
	tier?: LaneModelTier;
	tierReason?: string;
	/** The judge's confidence in `tier`, 0..1 (new registrations only). */
	tierConfidence?: number;
	/** The worker's branch name (a repository's `branchRules` demand it); absent = `task/<TASKID>`. */
	branch?: string;
	base?: string;
}

export type TaskSpecInput =
	| { kind: "new"; spec: NewTaskSpec }
	/** `tier`/`tierReason`: resume on another worker tier (the handoff path); both absent = the registered worker. */
	| { kind: "resume"; id: string; tier?: LaneModelTier; tierReason?: string };

/** A tier confidence argument: a finite number in [0, 1]; `undefined` (absent) passes. Null = not acceptable. */
export function parseTierConfidence(value: unknown): number | undefined | null {
	if (value === undefined) return undefined;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/** Reads a stored confidence (TEXT or number) back; anything that is not a finite number in [0, 1] reads null. */
export function readTierConfidence(value: unknown): number | null {
	const text = typeof value === "number" ? String(value) : value;
	return typeof text === "string" && text.trim() !== "" ? (parseTierConfidence(Number(text)) ?? null) : null;
}

/** Collapses whitespace runs (including newlines) so a field is always one line of a document. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Redacts before collapsing: a truncated PEM pattern needs its line breaks to match. */
const redactOneLine = (text: string): string => oneLine(redact(text));

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function requireText(record: Record<string, unknown>, key: string): string {
	const value = record[key];
	if (typeof value === "string") {
		const normalized = redactOneLine(value);
		if (normalized !== "") return normalized;
	}
	throw new TaskSpecError(`taskSpec.${key}는 비어 있지 않은 문자열이어야 합니다`);
}

function textList(
	record: Record<string, unknown>,
	key: string,
	min: number,
	normalize: (text: string) => string = redactOneLine,
): string[] {
	const value = record[key] ?? [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || oneLine(item) === ""))
		throw new TaskSpecError(`taskSpec.${key}는 비어 있지 않은 문자열 배열이어야 합니다`);
	const list = (value as string[]).map(normalize);
	if (list.length < min) throw new TaskSpecError(`taskSpec.${key}는 ${min}개 이상이어야 합니다`);
	return list;
}

/** An optional string field of the spec; a wrong type is refused. */
function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	if (typeof value === "string" || value === undefined) return value;
	throw new TaskSpecError(`taskSpec.${key}는 문자열이어야 합니다`);
}

/** Validates the raw tool argument: `{id}` alone resumes, anything else is a full new spec. */
export function parseTaskSpecInput(raw: unknown): TaskSpecInput {
	const record = asRecord(raw);
	if (record === undefined) throw new TaskSpecError("taskSpec은 객체여야 합니다");
	if (record.id !== undefined) {
		if (record.tierConfidence !== undefined)
			throw new TaskSpecError("재개에는 tierConfidence를 줄 수 없습니다(바꾸는 등급의 확신도는 기록하지 않습니다)");
		if (Object.keys(record).some((key) => !["id", "tier", "tierReason"].includes(key)))
			throw new TaskSpecError("재개는 taskSpec에 id(와 워커를 바꿀 때 tier·tierReason, worker)만 줍니다");
		const resumeTier = record.tier;
		if (resumeTier !== undefined && !(LANE_MODEL_TIERS as readonly unknown[]).includes(resumeTier))
			throw new TaskSpecError(`taskSpec.tier는 ${LANE_MODEL_TIERS.join("·")} 중 하나여야 합니다`);
		const resumeReason = optionalString(record, "tierReason");
		if (resumeReason !== undefined && resumeTier === undefined)
			throw new TaskSpecError("재개에서 tierReason은 tier와 함께 줍니다(등급을 바꿀 때만 쓰입니다)");
		if (typeof record.id !== "string" || !TASK_ID_PATTERN.test(record.id))
			throw new TaskSpecError(`taskSpec.id 형식이 아닙니다(T-YYYYMMDD-NN): ${String(record.id)}`);
		return {
			kind: "resume",
			id: record.id,
			...(resumeTier === undefined ? {} : { tier: resumeTier as LaneModelTier }),
			...(resumeReason === undefined || redactOneLine(resumeReason) === ""
				? {}
				: { tierReason: redactOneLine(resumeReason) }),
		};
	}
	const unknown = Object.keys(record).find((key) => !NEW_SPEC_KEY.test(key));
	if (unknown !== undefined) throw new TaskSpecError(`taskSpec에 알 수 없는 키가 있습니다: ${unknown}`);
	const risk = record.risk;
	if (typeof risk !== "string" || !(TASK_RISKS as readonly string[]).includes(risk))
		throw new TaskSpecError("taskSpec.risk는 L0~L4 중 하나여야 합니다");
	const repo = requireText(record, "repo");
	if (!TASK_PATH_PATTERN.test(repo) || repo.includes(".."))
		throw new TaskSpecError(`taskSpec.repo는 대상 호스트의 git 저장소 절대경로여야 합니다(영숫자·_ . / - 만): ${repo}`);
	if (repo.replace(/\/+$/, "") === "") throw new TaskSpecError(`taskSpec.repo는 루트(/)일 수 없습니다: ${repo}`);
	const background = optionalString(record, "background");
	const assumptions = optionalString(record, "assumptions");
	const tier = record.tier;
	if (tier !== undefined && !(LANE_MODEL_TIERS as readonly unknown[]).includes(tier))
		throw new TaskSpecError(`taskSpec.tier는 ${LANE_MODEL_TIERS.join("·")} 중 하나여야 합니다`);
	const tierReason = optionalString(record, "tierReason");
	const tierConfidence = parseTierConfidence(record.tierConfidence);
	if (tierConfidence === null) throw new TaskSpecError("taskSpec.tierConfidence는 0 이상 1 이하의 숫자여야 합니다");
	// Masked here once: the ledger row, the four documents, the accepted card and the logs all take these values.
	// Raw here: redactCriterion validates the check block as written, then collapses only the prose around it.
	const acceptance = textList(record, "acceptance", 1, (text) => text).map(redactCriterion);
	const falsePasses = textList(record, "falsePasses", 0);
	// A bare `AC-1:` would be snapshotted as "" and no claim could ever match it (qa-l #38).
	if (acceptance.some((text) => stripAcPrefix(criterionLine(text)) === ""))
		throw new TaskSpecError("taskSpec.acceptance는 비어 있지 않은 문자열 배열이어야 합니다");
	return {
		kind: "new",
		spec: {
			title: requireText(record, "title"),
			risk: risk as TaskRisk,
			goal: requireText(record, "goal"),
			scope: textList(record, "scope", 0),
			exclusions: textList(record, "exclusions", 0),
			...(falsePasses.length === 0 ? {} : { falsePasses }),
			acceptance,
			repo: repo.replace(/\/+$/, ""),
			...(background === undefined || oneLine(background) === "" ? {} : { background: redact(background.trim()) }),
			...(assumptions === undefined || oneLine(assumptions) === "" ? {} : { assumptions: redactOneLine(assumptions) }),
			...(tier === undefined ? {} : { tier: tier as LaneModelTier }),
			...(tierReason === undefined || redactOneLine(tierReason) === ""
				? {}
				: { tierReason: redactOneLine(tierReason) }),
			...(tierConfidence === undefined ? {} : { tierConfidence }),
			...parseBranchBase(record),
		},
	};
}

/** Start of the trailing `[check: …]` that `checkSignalsOf` reads in `text`; `-1` without one. */
function checkBlockStart(text: string): number {
	if (checkSignalsOf(text).length === 0) return -1;
	// One scan for the `[check:` whose own bracket closes the (trimmed) text; a quoted one inside the block never does.
	// The index is reported against the untrimmed `text`, so the leading blanks trimmed away are added back.
	const open = trailingCheckOpen(text.trim(), new Map());
	return open === -1 ? -1 : open + (text.length - text.trimStart().length);
}

/** `oneLine` for a criterion: the prose before a trailing `[check: …]` collapses; the block stays byte for byte except line breaks. */
export function criterionLine(text: string): string {
	let start = -1;
	try {
		start = checkBlockStart(text);
	} catch (error) {
		// A malformed block is refused at registration and reported by the checker; here it is just text.
		if (!(error instanceof SignalSyntaxError)) throw error;
	}
	if (start === -1) return oneLine(text);
	const prose = oneLine(text.slice(0, start));
	const block = text
		.slice(start)
		.trim()
		.replace(/[\r\n]+/g, " ");
	return prose === "" ? block : `${prose} ${block}`;
}

/**
 * One acceptance criterion at registration: a malformed `[check: …]` is refused here; the prose before the block is
 * masked; the block is never changed (the sweep re-runs it as written), so one `redact` would change is refused.
 */
export function redactCriterion(text: string, index: number): string {
	let signals: Signal[];
	try {
		assertCheckPlacement(text);
		signals = parseChecks(text);
	} catch (error) {
		if (!(error instanceof SignalSyntaxError)) throw error;
		throw new TaskSpecError(`taskSpec.acceptance[${index}]의 check 형식 오류: ${redact(error.message)}`);
	}
	let start = -1;
	try {
		start = checkBlockStart(text);
	} catch (error) {
		if (!(error instanceof SignalSyntaxError)) throw error;
	}
	if (start === -1) return oneLine(redact(text));
	const block = text
		.slice(start)
		.trim()
		.replace(/[\r\n]+/g, " ");
	// The decoded values too: a JSON `\u` escape spells the token differently in the block than in the argv run.
	const decoded = signals.flatMap((signal) =>
		signal.kind === "command"
			? [...signal.argv, signal.stdout?.source ?? ""]
			: [
					signal.path,
					...(signal.json === undefined ? [] : [...signal.json.path.map(String), JSON.stringify(signal.json.value)]),
				],
	);
	if (redactSecrets(block) !== block || decoded.some((value) => redactSecrets(value) !== value)) {
		throw new TaskSpecError(
			`taskSpec 수락기준 AC-${index + 1}의 [check:] 명령에 비밀값으로 보이는 문자열이 있습니다 — 환경변수나 파일 경로로 넘기세요`,
		);
	}
	const prose = oneLine(redact(text.slice(0, start)));
	return prose === "" ? block : `${prose} ${block}`;
}

// ---- ids, paths ----

export const formatTaskId = (day: string, seq: number): string => `T-${day}-${String(seq).padStart(2, "0")}`;

/** Worker agent name of a task (`t-yyyymmdd-nn`; passes `OWNER_NAME_PATTERN`). */
export const agentNameOf = (taskId: string): string => taskId.toLowerCase();
export const branchOf = (taskId: string): string => `task/${taskId}`;
export const worktreePathOf = (repo: string, taskId: string): string => `${repo}-${taskId.toLowerCase()}`;
export const taskDocsCommitTitle = (taskId: string): string => `docs(task): ${taskId} 4문서`;
export const docsDirUnder = (root: string, taskId: string): string => `${root}/docs/tasks/${taskId}`;
export const docsDirOf = (row: { docsDir: string }): string => row.docsDir;

// ---- renderers ----

export interface TaskDocsMeta {
	taskId: string;
	/** `<host>:<repo>`; `local:<repo>` for the bot's own machine. */
	hostLabel: string;
	repo: string;
	worktree: string;
	branch: string;
	base?: BaseInfo;
	agent: string;
	threadLink: string;
	registeredAt: number;
	/** The bot's zone (`config.timezone`): the registration time is written with its offset. */
	timezone: string;
}

/** Drops a leading `AC-<n>:` the caller already wrote, so the generated id is not shown twice. */
export const stripAcPrefix = (text: string): string => text.replace(/^AC-\d+\s*[:.)]\s*/, "");

export const acceptanceItems = (texts: readonly string[]): AcceptanceItem[] =>
	texts.map((text, index) => ({ id: `AC-${index + 1}`, text: stripAcPrefix(criterionLine(text)) }));

export function renderContext(doc: TaskDocsMeta, spec: NewTaskSpec, original: string): string {
	return [
		`# ${doc.taskId} 컨텍스트`,
		"## 요청 원문",
		cutCodePointSafe(original.trim(), MAX_ORIGINAL_CHARS),
		"## 배경",
		spec.background ?? "(없음)",
		"## 가정",
		spec.assumptions ?? "(없음)",
		"## 메타",
		`- 요청 위치: ${doc.threadLink} · 등록: ${localIso(doc.registeredAt, doc.timezone)} · 위험등급: ${spec.risk}`,
		`- 레포: ${doc.hostLabel}:${doc.repo} · 워크트리: ${doc.worktree} (branch ${doc.branch}) · 에이전트: ${doc.agent}${doc.base === undefined ? "" : ` · ${baseLine(doc.base)}`}`,
		"",
	].join("\n");
}

const bullets = (items: readonly string[]): string[] =>
	items.length === 0 ? ["- (없음)"] : items.map((item) => `- ${item}`);

export function renderSpec(doc: TaskDocsMeta, spec: NewTaskSpec, acceptance: readonly AcceptanceItem[]): string {
	return [
		"---",
		`task: ${doc.taskId}`,
		`title: ${spec.title}`,
		`risk: ${spec.risk}`,
		`repo: ${doc.hostLabel}:${doc.repo}`,
		...baseFrontmatter(doc.base),
		"---",
		"# 목표",
		spec.goal,
		"# 범위",
		...bullets(spec.scope),
		"# 제외",
		...bullets(spec.exclusions),
		...(spec.falsePasses === undefined ? [] : ["# 이렇게 통과하면 실패", ...bullets(spec.falsePasses)]),
		"# 수락기준",
		...acceptance.map((item) => `- [ ] ${item.id}: ${item.text}`),
		"",
	].join("\n");
}

export function renderProgress(taskId: string, now: number, timezone: string): string {
	return [
		"---",
		`task: ${taskId}`,
		"status: working",
		`updated: ${localIso(now, timezone)}`,
		"current: S1",
		"next: spec.md를 읽고 이 파일의 단계 목록을 채운다",
		"restated:",
		"needs_owner:",
		"fallback_ok:",
		"blocked_reason:",
		"question:",
		"recommend:",
		"impact:",
		"---",
		"# 단계",
		"- [ ] S1: spec.md를 읽고 단계 목록을 채운다 | 완료 조건: 이 목록이 실제 작업 단계로 바뀌어 있다 | 증거:",
		"",
		"# 결정",
		"",
	].join("\n");
}

/** Title, then an empty `## 요약` the agent fills with the 2~3 lines the owner reads on the Outcome card. */
export const renderOutcome = (taskId: string): string => `# ${taskId} Outcome 증거\n## 요약\n`;

// ---- parsers ----

interface Parsed {
	front: Map<string, string>;
	body: string[];
}

/** Splits `---` frontmatter (flat `key: value` lines) from the body lines; no frontmatter → empty map. */
function splitFrontmatter(text: string): Parsed {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const front = new Map<string, string>();
	if (lines[0]?.trim() !== "---") return { front, body: lines };
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (end === -1) return { front, body: lines };
	for (const line of lines.slice(1, end)) {
		const colon = line.indexOf(":");
		if (colon > 0) front.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
	}
	return { front, body: lines.slice(end + 1) };
}

/** Lines of the `# <heading>` section (up to the next top-level heading). */
/** The lines under a `# <heading>` section, up to the next `# ` heading; undefined when absent. */
export function specSection(body: readonly string[], heading: string): string[] | undefined {
	const start = body.findIndex((line) => line.trim() === `# ${heading}`);
	if (start === -1) return undefined;
	const rest = body.slice(start + 1);
	const end = rest.findIndex((line) => /^# /.test(line));
	return end === -1 ? rest : rest.slice(0, end);
}

export interface SpecAcceptance extends AcceptanceItem {
	checked: boolean;
}

export interface ParsedSpec {
	task: string | undefined;
	acceptance: SpecAcceptance[];
	/** Lines of the acceptance section that are neither blank nor a well-formed AC line. */
	malformed: string[];
	hasAcceptanceSection: boolean;
}

const AC_LINE = /^- \[( |x|X)\] (AC-\d+): (.*)$/;

export function parseSpec(text: string): ParsedSpec {
	const { front, body } = splitFrontmatter(text);
	const lines = specSection(body, "수락기준");
	const acceptance: SpecAcceptance[] = [];
	const malformed: string[] = [];
	for (const raw of lines ?? []) {
		const line = raw.trim();
		if (line === "") continue;
		const match = AC_LINE.exec(line);
		if (match === null) malformed.push(line);
		else
			acceptance.push({ id: match[2] as string, text: criterionLine(match[3] as string), checked: match[1] !== " " });
	}
	return { task: front.get("task"), acceptance, malformed, hasAcceptanceSection: lines !== undefined };
}

export interface ProgressStep {
	id: string;
	done: boolean;
	text: string;
	condition: string;
	evidence: string;
}

export interface ParsedProgress {
	task: string | undefined;
	/** The raw `status:` value, lower-cased; `review`/`done` are kept as written (the checker ignores them). */
	status: string;
	updated: string;
	current: string;
	next: string;
	/** `과제 / 첫 next / 완료 조건` the agent writes first on a resume; `""` when absent (files from before the key). */
	restated: string;
	/** `needs_owner: yes|true` (any case): the block is the owner's to decide, so the sweep skips the retry prompt. */
	needsOwner: boolean;
	/** `fallback_ok: yes|true`: the owner's question is reversible, so the core may go on with `recommend` after the silence window. */
	fallbackOk: boolean;
	blockedReason: string;
	/** Decision request written with `status: blocked` (hub `[DECISION]`): the question, a recommendation, the impact. */
	question: string;
	recommend: string;
	impact: string;
	steps: ProgressStep[];
}

const STEP_LINE = /^- \[( |x|X)\] (S\d+): (.*)$/;

export function parseProgress(text: string): ParsedProgress {
	const { front, body } = splitFrontmatter(text);
	const steps: ProgressStep[] = [];
	for (const raw of specSection(body, "단계") ?? []) {
		const match = STEP_LINE.exec(raw.trim());
		if (match === null) continue;
		const [stepText = "", ...parts] = (match[3] as string).split(" | ");
		const field = (label: string): string => {
			const part = parts.find((candidate) => candidate.trimStart().startsWith(`${label}:`));
			return part === undefined ? "" : part.slice(part.indexOf(":") + 1).trim();
		};
		steps.push({
			id: match[2] as string,
			done: match[1] !== " ",
			text: redact(stepText.trim()),
			condition: redact(field("완료 조건")),
			evidence: redact(field("증거")),
		});
	}
	// The worker's prose goes on to the ledger (notices, history) and the owner's cards: masked as it is read.
	const prose = (key: string): string => redact(front.get(key) ?? "");
	return {
		task: front.get("task"),
		status: (front.get("status") ?? "").toLowerCase(),
		updated: prose("updated"),
		current: prose("current"),
		next: prose("next"),
		restated: prose("restated"),
		needsOwner: ["yes", "true"].includes((front.get("needs_owner") ?? "").trim().toLowerCase()),
		fallbackOk: ["yes", "true"].includes((front.get("fallback_ok") ?? "").trim().toLowerCase()),
		blockedReason: prose("blocked_reason"),
		question: prose("question"),
		recommend: prose("recommend"),
		impact: prose("impact"),
		steps,
	};
}

export interface AcEvidence {
	/** Commit hash tokens (`commit: <hash> <subject>`), exactly as written. */
	commits: string[];
	/** `test: <command> → <result>` lines. */
	tests: string[];
	files: string[];
}

export interface ParsedOutcome {
	sections: Map<string, AcEvidence>;
	/** Non-blank lines of `## 요약`, list markers (`- `, `* `, `• `) stripped; `[]` without that section. */
	summary: string[];
}

export function parseOutcome(text: string): ParsedOutcome {
	const sections = new Map<string, AcEvidence>();
	const summary: string[] = [];
	let current: AcEvidence | undefined;
	let inSummary = false;
	for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
		const line = raw.trim();
		const heading = /^## (AC-\d+)\s*$/.exec(line);
		if (heading !== null) {
			current = sections.get(heading[1] as string) ?? { commits: [], tests: [], files: [] };
			sections.set(heading[1] as string, current);
			inSummary = false;
			continue;
		}
		if (/^#{1,2} /.test(line)) {
			current = undefined;
			inSummary = /^## 요약\s*$/.test(line);
			continue;
		}
		if (inSummary) {
			const entry = line.replace(/^[-*•]\s+/, "");
			if (entry !== "") summary.push(entry);
			continue;
		}
		const item = /^- (commit|test|file):\s*(.*)$/.exec(line);
		if (current === undefined || item === null) continue;
		const value = (item[2] as string).trim();
		if (item[1] === "commit") current.commits.push(value);
		else if (item[1] === "test") current.tests.push(value);
		else current.files.push(value);
	}
	// Masked as one text: a multi-line secret (PEM) is only recognizable across lines.
	return { sections, summary: summary.length === 0 ? [] : redact(summary.join("\n")).split("\n") };
}
