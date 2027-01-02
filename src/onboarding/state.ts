import { closeSync, readSync } from "node:fs";
import { isRecord } from "../omp/type-guards";
import { INJECTED_MAX_LEADING_BLANKS, openRegularFile } from "../safety/prompt-files";

/** Ledger cursor that holds the first-run onboarding state as JSON (no schema change: like the ops panel's state). */
export const ONBOARDING_CURSOR = "onboarding";

/** Thrown to the model (and the CLI) when an onboarding operation is refused; the state is unchanged. */
export class OnboardingError extends Error {}

/** Said by the daemon's call-time guard when a posting or work-starting tool runs during onboarding. */
export const ONBOARDING_TOOL_DENIED = "첫 실행 온보딩 중에는 읽기 전용이라 쓸 수 없는 도구다";

export type OnboardingPhase = "new" | "running" | "done";

export interface OnboardingConsent {
	answer: "yes" | "no";
	/** The owner's own words that carried the answer (checked against the inbound ledger). */
	message: string;
	at: number;
}

export interface OnboardingToolEntry {
	answer: "allowed" | "declined";
	reads: string;
	message: string;
}

export interface OnboardingState {
	phase: OnboardingPhase;
	/** Set by the CLI's `--reset`: the next conversation is a first run even with an owner notes file. */
	forced?: true;
	consent?: OnboardingConsent;
	tools: Record<string, OnboardingToolEntry>;
	reopenedBy?: string;
	summary?: string;
	/** When `start` opened the run: only owner messages after it can carry a consent or a tool answer. */
	startedAt?: number;
	/**
	 * `createdAt` of the owner message (or the time of the card click) that carried the last consent or tool
	 * record: one message carries one record. Legacy single-origin form of `evidenceAtByOrigin` (states written
	 * before it existed); new writes drop it, keeping only the per-origin map.
	 */
	lastEvidenceAt?: number;
	/** The same, per origin: two origins onboarding at once must not block each other's evidence. */
	evidenceAtByOrigin?: Record<string, number>;
}

/** The part of the ledger the onboarding state lives in (`Store` has it). */
export interface CursorStore {
	getCursor(key: string): string | undefined;
	setCursor(key: string, value: string): void;
}

/** Why the stored state is unusable: the state then counts as running and no operation may change it. */
export type StateRead = { ok: true; state: OnboardingState } | { ok: false };

const FRESH: OnboardingState = { phase: "new", tools: {} };

function isConsent(value: unknown): value is OnboardingConsent {
	return (
		isRecord(value) &&
		(value.answer === "yes" || value.answer === "no") &&
		typeof value.message === "string" &&
		typeof value.at === "number"
	);
}

function isToolEntry(value: unknown): value is OnboardingToolEntry {
	return (
		isRecord(value) &&
		(value.answer === "allowed" || value.answer === "declined") &&
		typeof value.reads === "string" &&
		typeof value.message === "string"
	);
}

function parseState(raw: string): OnboardingState | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || (value.phase !== "new" && value.phase !== "running" && value.phase !== "done")) {
		return undefined;
	}
	if (!isRecord(value.tools)) return undefined;
	const tools: Record<string, OnboardingToolEntry> = {};
	for (const [k, v] of Object.entries(value.tools)) {
		if (!isToolEntry(v)) return undefined;
		tools[k] = v;
	}
	if (value.consent !== undefined && !isConsent(value.consent)) return undefined;
	if (value.forced !== undefined && value.forced !== true) return undefined;
	if (value.reopenedBy !== undefined && typeof value.reopenedBy !== "string") return undefined;
	if (value.summary !== undefined && typeof value.summary !== "string") return undefined;
	if (value.startedAt !== undefined && typeof value.startedAt !== "number") return undefined;
	if (value.lastEvidenceAt !== undefined && typeof value.lastEvidenceAt !== "number") return undefined;
	let evidenceAtByOrigin: Record<string, number> | undefined;
	if (value.evidenceAtByOrigin !== undefined) {
		if (!isRecord(value.evidenceAtByOrigin)) return undefined;
		evidenceAtByOrigin = {};
		for (const [k, v] of Object.entries(value.evidenceAtByOrigin)) {
			if (typeof v !== "number") return undefined;
			evidenceAtByOrigin[k] = v;
		}
	}
	return {
		phase: value.phase,
		tools,
		...(value.forced === true ? { forced: true as const } : {}),
		...(value.consent === undefined ? {} : { consent: value.consent }),
		...(value.reopenedBy === undefined ? {} : { reopenedBy: value.reopenedBy }),
		...(value.summary === undefined ? {} : { summary: value.summary }),
		...(value.startedAt === undefined ? {} : { startedAt: value.startedAt }),
		...(value.lastEvidenceAt === undefined ? {} : { lastEvidenceAt: value.lastEvidenceAt }),
		...(evidenceAtByOrigin === undefined ? {} : { evidenceAtByOrigin }),
	};
}

/**
 * The stored state; none stored is a fresh `new`. A value that does not parse is `{ ok: false }` and every caller
 * treats it as running (tools refused) without overwriting it; only the CLI's `--reset` repairs it.
 */
export function readState(store: CursorStore, onUnreadable?: () => void): StateRead {
	const raw = store.getCursor(ONBOARDING_CURSOR);
	if (raw === undefined) return { ok: true, state: { ...FRESH, tools: {} } };
	const state = parseState(raw);
	if (state === undefined) {
		onUnreadable?.();
		return { ok: false };
	}
	return { ok: true, state };
}

export function writeState(store: CursorStore, state: OnboardingState): void {
	store.setCursor(ONBOARDING_CURSOR, JSON.stringify(state));
}

/** What `jabbu-pocket onboarding --reset` stores. */
export const RESET_STATE: OnboardingState = { phase: "new", forced: true, tools: {} };

/**
 * Bytes of the notes file the blankness check reads: the leading blanks prompt injection skips before it gives up, so
 * a file the injection reads as blank is blank here too.
 */
const OWNER_NOTES_BLANK_HEAD_BYTES = INJECTED_MAX_LEADING_BLANKS;

/**
 * Whether the owner notes file has nothing in it: missing or whitespace only. The read goes through the bounded
 * regular-file path, so a FIFO, device or huge file never blocks or balloons the daemon (the same file's prompt
 * injection already reads this way). Any read failure other than a missing file also counts as blank, so the
 * first-run line shows and `finish` refuses loudly instead of the flow being silently skipped.
 */
export function ownerNotesBlank(path: string): boolean {
	let fd: number;
	try {
		fd = openRegularFile(path);
	} catch {
		return true;
	}
	try {
		const buffer = Buffer.alloc(OWNER_NOTES_BLANK_HEAD_BYTES);
		let read = 0;
		for (let n = 1; n > 0 && read < buffer.length; read += n) {
			n = readSync(fd, buffer, read, buffer.length - read, read);
		}
		return buffer.subarray(0, read).toString("utf8").trim() === "";
	} finally {
		closeSync(fd);
	}
}

/** A first run: nothing started yet and the owner notes are empty, or `--reset` forced one. */
export function isFirstRun(state: OnboardingState, notesPath: string): boolean {
	return state.phase === "new" && (state.forced === true || ownerNotesBlank(notesPath));
}

/** Whether the daemon refuses posting and work-starting tools: running, or a state it cannot read. */
export function onboardingRunning(read: StateRead): boolean {
	return !read.ok || read.state.phase === "running";
}

const FIRST_RUN_LINE =
	"- 첫 실행: 오너에게 먼저 인사하고 `jabbu_onboarding` start 후, 왜 읽는지 밝힌 동의 질문 하나를 `ask` 버튼(네·아니요, 추천 아니요)으로 묻는다. 오너가 직접 확정한 선택지만 consent로 기록하고, 시간 초과 자동 선택은 답이 아니니 다시 묻는다. 동의 전엔 아무것도 읽지 않는다. First run: greet the owner, call `jabbu_onboarding` start, then ask one consent question as an `ask` card with buttons 네/아니요 (recommended 아니요) saying why you want to read; record only what the owner confirmed (a deadline auto-pick is not an answer: ask again); read nothing before consent.";
const BEFORE_CONSENT_LINE =
	"- 온보딩 중: 동의 답 전, 아무것도 읽지 않는다. Onboarding in progress: read nothing before the owner's consent answer.";
const AFTER_CONSENT_LINE =
	"- 온보딩 중(읽기 전용): 도구마다 `ask` 버튼(허용·거절, 추천 거절)으로 먼저 묻고 오너가 확정한 답만 `jabbu_onboarding` tool로 기록, 시간 초과 자동 선택은 다시 묻는다. 끝나면 finish. Onboarding (read-only): ask per tool as an `ask` card with buttons 허용/거절 (recommended 거절), record only what the owner confirmed with `jabbu_onboarding` (a deadline auto-pick: ask again), then finish.";
const DECLINED_LINE =
	"- 온보딩 거절됨: 오너가 먼저 꺼내기 전엔 다시 묻지 않는다. Onboarding declined: do not ask again unless the owner brings it up.";

/** The prompt line of the stored state, or undefined when the conversation is not in onboarding. */
export function onboardingPromptLine(read: StateRead, notesPath: string): string | undefined {
	if (!read.ok) return BEFORE_CONSENT_LINE;
	const { state } = read;
	if (state.phase === "running") return state.consent?.answer === "yes" ? AFTER_CONSENT_LINE : BEFORE_CONSENT_LINE;
	if (state.phase === "new") return isFirstRun(state, notesPath) ? FIRST_RUN_LINE : undefined;
	return state.consent?.answer === "no" ? DECLINED_LINE : undefined;
}
