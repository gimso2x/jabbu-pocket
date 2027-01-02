import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";
import type { Logger } from "../log";
import { redact } from "../redact";
import type { HostToolDef } from "../safety/host-tools";
import { promptCli } from "../safety/prompt";
import { formatLocal } from "../time";
import {
	type CursorStore,
	isFirstRun,
	ONBOARDING_CURSOR,
	type OnboardingConsent,
	OnboardingError,
	type OnboardingState,
	readState,
	writeState,
} from "./state";

/** The part of the ledger the tool reads: the owner's messages of its conversation. */
export interface OnboardingLedger extends CursorStore {
	listInbound(filter: { originKey: string; after?: number; limit?: number }): ReadonlyArray<{
		textRef: string;
		createdAt: number;
		peerUserId: string | null;
	}>;
}

export interface OnboardingToolDeps {
	originKey: string;
	store: OnboardingLedger;
	/** `<home>/workspace/owner.md`, the path the daemon injects the owner notes from. */
	notesPath: string;
	timezone: string;
	now: () => number;
	log: Logger;
	/** Uses up one label the owner confirmed on an `ask` card after `after`; absent: only the owner's own words count. */
	takeOwnerClick?: (label: string, after: number | undefined) => boolean;
}

export const FINISH_TEXT_MAX_CHARS = 2000;
/** The longest `reads` text a tool record may carry (mirrors the `finish` text cap). */
export const READS_MAX_CHARS = 500;
/** The most distinct tools a run may record; re-recording an existing name stays allowed. */
export const TOOLS_MAX_ENTRIES = 64;
/** How many of the owner's latest messages can carry the words that reopen a finished or already-noted bot. */
const REOPEN_WINDOW = 20;
/** How many of the newest owner messages after `after` one evidence check may load (a bounded read). */
const OWNER_SAID_LIMIT = 100;
/** A reopen quote must be this fresh: the owner's words from longer ago do not reopen. */
const REOPEN_FRESH_MS = 24 * 60 * 60 * 1000;
const TOOL_NAME = /^[A-Za-z0-9._-]{1,64}$/;

function stringParam(params: Record<string, unknown>, key: string): string | undefined {
	const value = params[key];
	if (value !== undefined && typeof value !== "string") throw new OnboardingError(`${key} must be a string`);
	return typeof value === "string" ? value : undefined;
}

function requireString(params: Record<string, unknown>, key: string): string {
	if (params[key] === undefined) throw new OnboardingError(`${key} is required`);
	const value = stringParam(params, key);
	if (value === undefined || value.trim() === "") throw new OnboardingError(`${key} must be a non-empty string`);
	return value;
}

/** The state to change, with the cursor text it was read from — or a refusal: an unreadable state is never overwritten. */
function writable(deps: OnboardingToolDeps): { state: OnboardingState; raw: string | undefined } {
	const raw = deps.store.getCursor(ONBOARDING_CURSOR);
	const read = readState(deps.store, () => deps.log.warn("onboarding_state_unreadable", { origin: deps.originKey }));
	if (!read.ok) {
		throw new OnboardingError(
			`온보딩 상태를 읽을 수 없어 바꾸지 않는다(${ONBOARDING_CURSOR} cursor가 깨짐): \`${promptCli()} onboarding --reset\`으로만 복구한다`,
		);
	}
	return { state: read.state, raw };
}

/**
 * Refuses when the cursor moved since `writable` read it (a CLI `--reset` or another op won the race): the
 * model re-reads and retries instead of silently overwriting the newer state.
 */
function assertFresh(deps: OnboardingToolDeps, raw: string | undefined): void {
	if (deps.store.getCursor(ONBOARDING_CURSOR) !== raw) {
		throw new OnboardingError("온보딩 상태가 바뀌었으니 다시 읽고 재시도한다");
	}
}

/** `writeState` with the optimistic-concurrency check: refuses when the cursor moved since the read. */
function writeChecked(deps: OnboardingToolDeps, state: OnboardingState, raw: string | undefined): void {
	assertFresh(deps, raw);
	writeState(deps.store, state);
}

/**
 * The floor for this origin's evidence: its own last record, else the legacy single-origin stamp (states
 * written before the per-origin map), else the run's start. `start` clears the map, so an entry is always
 * from the current run.
 */
function evidenceFloor(state: OnboardingState, originKey: string): number | undefined {
	return state.evidenceAtByOrigin?.[originKey] ?? state.lastEvidenceAt ?? state.startedAt;
}

/** This origin's evidence map with `evidenceAt` recorded for it; the legacy stamp is dropped. */
function withEvidence(state: OnboardingState, originKey: string, evidenceAt: number): OnboardingState {
	const { lastEvidenceAt: _legacy, ...kept } = state;
	return { ...kept, evidenceAtByOrigin: { ...state.evidenceAtByOrigin, [originKey]: evidenceAt } };
}

/**
 * The `createdAt` of the newest owner message of this conversation carrying `message` (a peer bot's row never
 * counts, and an ask card's auto-picked answer was never an inbound row), or undefined when none does. `after`
 * keeps only messages newer than it; `last` only the latest ones. The caller records the returned stamp so one
 * message cannot carry two records. The read is bounded: only the newest `last ?? 100` owner rows after `after`
 * are loaded, so a long-lived origin does not pay a full-history scan per consent or tool record. Consent and tool
 * evidence match exactly (trimmed full equality): a short answer must not match by being a substring of an
 * unrelated message. `reopen` keeps the partial match its test pins (`test/onboarding.test.ts` "AC-2: done/no ...").
 */
function ownerSaid(
	deps: OnboardingToolDeps,
	message: string,
	after: number | undefined,
	last?: number,
	match: "exact" | "partial" = "partial",
): number | undefined {
	const words = message.trim();
	if (words === "") return undefined;
	const rows = deps.store
		.listInbound({ originKey: deps.originKey, after, limit: last ?? OWNER_SAID_LIMIT })
		.filter((row) => row.peerUserId === null && (after === undefined || row.createdAt > after));
	return rows.find((row) => (match === "exact" ? row.textRef.trim() === words : row.textRef.includes(words)))
		?.createdAt;
}

function requireOwnerWords(
	deps: OnboardingToolDeps,
	state: OnboardingState,
	params: Record<string, unknown>,
): { message: string; evidenceAt: number } {
	const message = requireString(params, "message");
	// A card's own label (a many-question card numbers them `1. 네`), exactly, and only once per record.
	const label = message.trim().replace(/^\d+\.\s+/, "");
	// Only a message newer than the last record's evidence counts: one typed answer carries one record.
	// A click counts the same way: only a confirmation after this origin's last record (consent itself has none,
	// so after the run started) — a click from before the consent cannot be spent as tool evidence.
	const floor = evidenceFloor(state, deps.originKey);
	const saidAt = ownerSaid(deps, message, floor, undefined, "exact");
	const clicked = saidAt === undefined && deps.takeOwnerClick?.(label, floor) === true;
	if (saidAt === undefined && !clicked) {
		throw new OnboardingError(
			"message는 온보딩을 연 뒤 이 대화에서 오너가 실제로 보낸 글 원문이거나, 오너가 ask 카드에서 직접 확정한 선택지 이름(한 번만 쓸 수 있음)이어야 한다. 마감 자동 선택은 답이 아니니 다시 묻는다",
		);
	}
	return { message, evidenceAt: saidAt ?? deps.now() };
}

function requireRunning(state: OnboardingState, op: string): void {
	if (state.phase !== "running") throw new OnboardingError(`${op}: 온보딩이 진행 중이 아니다(phase ${state.phase})`);
}

function requireConsent(state: OnboardingState, op: string): void {
	if (state.consent?.answer !== "yes") throw new OnboardingError(`${op}: 오너의 동의(consent yes)가 먼저 필요하다`);
}

function start(deps: OnboardingToolDeps, params: Record<string, unknown>): string {
	const { state, raw } = writable(deps);
	if (state.phase === "running") return "이미 진행 중이다";
	const reopen = params.reopen === true;
	if (!reopen && !(state.phase === "new" && isFirstRun(state, deps.notesPath))) {
		throw new OnboardingError(
			"start: 첫 실행이 아니다. 오너가 먼저 온보딩을 꺼냈을 때만 reopen: true와 그 오너 글 원문 message로 연다",
		);
	}
	let reopenedBy: string | undefined;
	if (reopen) {
		reopenedBy = requireString(params, "message");
		const reopenedAt = ownerSaid(deps, reopenedBy, undefined, REOPEN_WINDOW);
		if (reopenedAt === undefined || reopenedAt < deps.now() - REOPEN_FRESH_MS) {
			throw new OnboardingError("message는 이 대화에서 오너가 최근 24시간 안에 실제로 보낸 글 원문이어야 한다");
		}
	}
	// A new run clears every origin's evidence: entries are only ever from the current run.
	const {
		consent: _consent,
		summary: _summary,
		forced: _forced,
		lastEvidenceAt: _lastEvidenceAt,
		evidenceAtByOrigin: _evidenceAtByOrigin,
		...kept
	} = state;
	writeChecked(
		deps,
		{
			...kept,
			phase: "running",
			tools: {},
			startedAt: deps.now(),
			...(reopenedBy === undefined ? {} : { reopenedBy: redact(reopenedBy) }),
		},
		raw,
	);
	return "온보딩을 시작했다. 왜 읽는지 밝힌 동의 질문 하나를 ask 버튼(네·아니요, 추천 아니요)으로 묻고, 오너가 확정한 답을 받으면 consent로 기록한다. 시간 초과 자동 선택은 답이 아니니 다시 묻는다";
}

function consent(deps: OnboardingToolDeps, params: Record<string, unknown>): string {
	const { state, raw } = writable(deps);
	requireRunning(state, "consent");
	const reply = params.reply;
	if (reply !== "yes" && reply !== "no") throw new OnboardingError('reply must be "yes" or "no"');
	const { message, evidenceAt } = requireOwnerWords(deps, state, params);
	const { forced: _forced, ...kept } = state;
	const recorded: OnboardingConsent = { answer: reply, message: redact(message), at: deps.now() };
	const next = withEvidence(
		reply === "no" ? { ...kept, phase: "done", consent: recorded } : { ...kept, consent: recorded },
		deps.originKey,
		evidenceAt,
	);
	writeChecked(deps, next, raw);
	return reply === "no"
		? "거절을 기록했고 온보딩을 끝냈다. 오너가 먼저 꺼내기 전에는 다시 묻지 않는다"
		: "동의를 기록했다. 도구마다 ask 버튼(허용·거절, 추천 거절)으로 먼저 묻고 tool로 기록한다. 시간 초과 자동 선택은 답이 아니니 다시 묻는다";
}

function tool(deps: OnboardingToolDeps, params: Record<string, unknown>): string {
	const { state, raw } = writable(deps);
	requireRunning(state, "tool");
	requireConsent(state, "tool");
	const name = stringParam(params, "name");
	if (name === undefined || !TOOL_NAME.test(name)) throw new OnboardingError("name must match [A-Za-z0-9._-]{1,64}");
	const reply = params.reply;
	if (reply !== "allowed" && reply !== "declined") throw new OnboardingError('reply must be "allowed" or "declined"');
	const reads = stringParam(params, "reads") ?? "";
	if (reads.length > READS_MAX_CHARS) {
		throw new OnboardingError(`tool: reads는 ${READS_MAX_CHARS}자 이하여야 한다(${reads.length}자)`);
	}
	if (state.tools[name] === undefined && Object.keys(state.tools).length >= TOOLS_MAX_ENTRIES) {
		throw new OnboardingError(`tool: 도구는 ${TOOLS_MAX_ENTRIES}개까지만 기록한다`);
	}
	const { message, evidenceAt } = requireOwnerWords(deps, state, params);
	writeChecked(
		deps,
		withEvidence(
			{
				...state,
				tools: { ...state.tools, [name]: { answer: reply, reads: redact(reads), message: redact(message) } },
			},
			deps.originKey,
			evidenceAt,
		),
		raw,
	);
	return `${name}: ${reply}`;
}

/** Appends `section` to the owner notes without following a symlink; refuses what is not a regular file. */
function appendNotes(path: string, section: string): void {
	let size = 0;
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (entry !== undefined) {
		if (entry.isSymbolicLink() || !entry.isFile()) {
			throw new OnboardingError("finish: 관찰지가 일반 파일이 아니다(심링크 등)라 쓰지 않는다");
		}
		size = entry.size;
	}
	const bytes = Buffer.from(size === 0 ? section.replace(/^\n/, "") : section, "utf8");
	const flags =
		entry === undefined
			? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
			: constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
	let fd: number;
	try {
		fd = openSync(path, flags, 0o600);
	} catch (error) {
		// The workspace folder is made by `init` and nothing recreates it: a missing folder must be an onboarding
		// refusal with a usable message, not a raw ENOENT for the model to guess at.
		throw new OnboardingError(
			`finish: 관찰지를 열 수 없다(${(error as NodeJS.ErrnoException).code ?? "error"}): workspace 폴더를 확인한다`,
		);
	}
	try {
		if (!fstatSync(fd).isFile()) throw new OnboardingError("finish: 관찰지가 일반 파일이 아니다");
		writeSync(fd, bytes);
	} finally {
		closeSync(fd);
	}
}

function finish(deps: OnboardingToolDeps, params: Record<string, unknown>): string {
	const { state, raw } = writable(deps);
	requireRunning(state, "finish");
	requireConsent(state, "finish");
	const text = requireString(params, "text").trim();
	if (text.length > FINISH_TEXT_MAX_CHARS) {
		throw new OnboardingError(`finish: text는 ${FINISH_TEXT_MAX_CHARS}자 이하여야 한다(${text.length}자)`);
	}
	const day = formatLocal(deps.now(), deps.timezone).slice(0, 10);
	// Re-check before the append: a concurrent finish must not append the summary twice.
	assertFresh(deps, raw);
	// owner.md goes into later prompts: nothing secret-shaped is stored (the length limit judged the given text).
	const summary = redact(text);
	appendNotes(deps.notesPath, `\n## 온보딩 요약 (${day})\n${summary}\n`);
	const { forced: _forced, ...kept } = state;
	writeChecked(deps, { ...kept, phase: "done", summary }, raw);
	return "온보딩을 끝냈고 요약을 관찰지에 덧붙였다";
}

function view(deps: OnboardingToolDeps): string {
	const read = readState(deps.store, () => deps.log.warn("onboarding_state_unreadable", { origin: deps.originKey }));
	if (!read.ok) return JSON.stringify({ phase: "running", unreadable: true });
	const { summary: _summary, ...rest } = read.state;
	return JSON.stringify(rest);
}

/** `jabbu_onboarding`: the first-run onboarding state machine (`docs/guide.md` "첫 실행 온보딩"). */
export function buildOnboardingTool(deps: OnboardingToolDeps): HostToolDef {
	return {
		name: "jabbu_onboarding",
		label: "First-run onboarding",
		description:
			"First-run onboarding record. op=view: the state. op=start {reopen?, message?}: begin (an existing bot needs reopen:true and the owner's own words in message). op=consent {reply: yes|no, message}: the owner's answer to the consent question. op=tool {name, reply: allowed|declined, reads, message}: the owner's answer for one tool. op=finish {text}: append the summary (<=2000 chars) to the owner notes and end. message must be a verbatim quote of the owner's written message in this conversation, or the exact label the owner confirmed on an ask card (button, card reply or number; a many-question card's `1. ` prefix is dropped), used for one record only. Ask the consent as an ask card with buttons 네/아니요 (recommended 아니요) and each tool as 허용/거절 (recommended 거절); a deadline auto-pick is not an answer, ask again. While onboarding runs, dispatch, work start, board post, monitor add/remove and file upload are refused.",
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["view", "start", "consent", "tool", "finish"] },
				reopen: { type: "boolean" },
				reply: { type: "string", enum: ["yes", "no", "allowed", "declined"] },
				name: { type: "string", description: "Tool name, [A-Za-z0-9._-]{1,64}" },
				reads: { type: "string", description: "What will be read through that tool" },
				message: { type: "string", description: "The owner's message, verbatim" },
				text: { type: "string", description: "Summary for the owner notes, at most 2000 characters" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(params) {
			switch (params.op) {
				case "view":
					return view(deps);
				case "start":
					return start(deps, params);
				case "consent":
					return consent(deps, params);
				case "tool":
					return tool(deps, params);
				case "finish":
					return finish(deps, params);
				default:
					throw new OnboardingError("op must be view, start, consent, tool or finish");
			}
		},
	};
}
