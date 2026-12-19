// The planned-restart cut record (`<home>/restart-cut.json`) and its resume prompt: the turns an `apply` past its
// drain cut limit cut off, read back at the next boot so a cut turn resumes instead of being interrupted. Split out
// of `recovery.ts` (LOC ratchet): the record is a self-contained file format, the resume only reads it.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { CUT_CALL_CHECK } from "../core/restart-check";
import { isTurnPromptFor } from "../core/types";
import type { Logger } from "../log";
import { entryText, type OmpEntry } from "../omp/driver";
import { isRecord } from "../omp/type-guards";
import { redact } from "../redact";

/** `<home>/restart-cut.json`: the turns a planned restart (`apply` past its drain cut limit) cut off. */
export const RESTART_CUT_FILE = "restart-cut.json";
/** A cut record older than this belongs to an apply that died long ago: recovery ignores it. */
export const RESTART_CUT_MAX_AGE_MS = 3 * 60 * 60 * 1000;
/** The one line the thread of a resumed turn gets instead of the interrupted notice. */
export const CONTINUE_NOTICE = "⏳ 재시작으로 끊긴 턴을 이어서 진행합니다.";
export const CONTINUE_PROMPT = `[자동 이어가기] jabbu 재시작으로 직전 턴이 중간에 끊겼습니다. 같은 요청을 이어서 끝내세요. ${CUT_CALL_CHECK} 승인 카드를 기다리던 중이었다면 다시 요청하세요.`;

/** One cut turn: its origin and op_ref, and the summary of the approval card it was waiting on (cancelled by the cut). */
export interface RestartCutEntry {
	originKey: string;
	opRef: string;
	approval?: string;
}

export interface RestartCut {
	at: number; // when the daemon wrote it (ms)
	applyStamp: string;
	opRefs: RestartCutEntry[];
}

/**
 * Writes the cut record whole: temp file (0600) → fsync → rename → fsync of the home directory. Throws on any
 * failure (the temp file is removed); the daemon answers `drain_cut` ok only after this returned.
 */
export function writeRestartCut(homeDir: string, cut: RestartCut): void {
	const target = join(homeDir, RESTART_CUT_FILE);
	const tmp = `${target}.tmp-${crypto.randomUUID()}`;
	try {
		const fd = openSync(tmp, "wx", 0o600);
		try {
			writeSync(fd, `${JSON.stringify(cut)}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, target); // atomic-ok: 쓰기 뒤 홈 디렉터리까지 fsync하는 순서를 지켜야 해 writeFileAtomic을 쓰지 않는다
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	const dir = openSync(homeDir, "r");
	try {
		fsyncSync(dir);
	} finally {
		closeSync(dir);
	}
}

function parseRestartCut(text: string): RestartCut | undefined {
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const { at, applyStamp, opRefs } = parsed as Record<string, unknown>;
	if (typeof at !== "number" || !Number.isFinite(at) || typeof applyStamp !== "string" || !Array.isArray(opRefs))
		return undefined;
	const entries: RestartCutEntry[] = [];
	for (const item of opRefs) {
		if (typeof item !== "object" || item === null) return undefined;
		const { originKey, opRef, approval } = item as Record<string, unknown>;
		if (typeof originKey !== "string" || typeof opRef !== "string") return undefined;
		if (approval !== undefined && typeof approval !== "string") return undefined;
		entries.push({ originKey, opRef, ...(approval === undefined ? {} : { approval }) });
	}
	return { at, applyStamp, opRefs: entries };
}

/**
 * The cut turns by op_ref; empty without a file (crash, OOM, manual restart), for a file past
 * {@link RESTART_CUT_MAX_AGE_MS}, and for one that cannot be parsed (`restart_cut_unreadable`). Never deletes it: the
 * apply that wrote it does, so a rollback restart judges its cut turns by the same record.
 */
export function readRestartCut(homeDir: string, now: number, log: Logger): Map<string, RestartCutEntry> {
	const byOpRef = new Map<string, RestartCutEntry>();
	const path = join(homeDir, RESTART_CUT_FILE);
	let cut: RestartCut | undefined;
	try {
		cut = parseRestartCut(readFileSync(path, "utf8"));
	} catch (error) {
		const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
		if (!missing) log.warn("restart_cut_unreadable", { path, error: String(error) });
		return byOpRef;
	}
	if (cut === undefined) {
		log.warn("restart_cut_unreadable", { path, error: "unexpected shape" });
		return byOpRef;
	}
	if (now - cut.at > RESTART_CUT_MAX_AGE_MS) {
		log.info("restart_cut_stale", { path, age_ms: now - cut.at, apply: cut.applyStamp });
		return byOpRef;
	}
	for (const entry of cut.opRefs) byOpRef.set(entry.opRef, entry);
	return byOpRef;
}

const MAX_UNANSWERED_CALLS = 8;
const UNANSWERED_ARGS_CHARS = 240;

interface UnansweredToolCall {
	name: string;
	args?: string;
}

interface UnansweredToolCalls {
	calls: UnansweredToolCall[];
	overflow: number;
}

function formatCallArgs(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	let serialized: string;
	if (typeof raw === "string") {
		serialized = raw;
	} else {
		try {
			serialized = JSON.stringify(raw);
		} catch {
			// catch-ok: entries are JSON-parsed records; unserializable test payloads omit args
			return undefined;
		}
		if (serialized === "{}" || serialized === "[]") return undefined;
	}
	const clean = redact(serialized).replace(/\s+/g, " ").trim();
	if (clean === "") return undefined;
	const clipped = cutCodePointSafe(clean, UNANSWERED_ARGS_CHARS);
	return clipped.length < clean.length ? `${clipped}…` : clipped;
}

/**
 * Extracts unanswered assistant tool calls (`toolCall` / `tool_use`) after `promptText` in FIFO id order, matching
 * `toolResult.toolCallId` and user `tool_result.tool_use_id` blocks. Caps the list at `MAX_UNANSWERED_CALLS` and
 * redacts/clips arguments before returning.
 */
export function unansweredToolCalls(entries: readonly OmpEntry[], promptText: string): UnansweredToolCalls {
	const promptAt = entries.findIndex(
		(entry) =>
			entry.type === "message" && entry.message?.role === "user" && isTurnPromptFor(entryText(entry), promptText),
	);
	if (promptAt === -1) return { calls: [], overflow: 0 };
	const open: Array<{ id?: string; name: string; args?: string }> = [];
	const consume = (id: string): void => {
		const idx = open.findIndex((item) => item.id === id);
		if (idx !== -1) open.splice(idx, 1);
	};
	for (const entry of entries.slice(promptAt + 1)) {
		if (entry.type !== "message" || !isRecord(entry.message)) continue;
		const msg: Record<string, unknown> = entry.message;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (!isRecord(block)) continue;
				if ((block.type === "toolCall" || block.type === "tool_use") && typeof block.name === "string") {
					const name = block.name.replace(/\s+/g, " ").trim();
					if (name === "") continue;
					const id = typeof block.id === "string" && block.id !== "" ? block.id : undefined;
					const args = formatCallArgs(block.arguments ?? block.input);
					open.push({ ...(id === undefined ? {} : { id }), name, ...(args === undefined ? {} : { args }) });
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId !== "") {
			consume(msg.toolCallId);
		} else if (msg.role === "user" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (
					isRecord(block) &&
					block.type === "tool_result" &&
					typeof block.tool_use_id === "string" &&
					block.tool_use_id !== ""
				) {
					consume(block.tool_use_id);
				}
			}
		}
	}
	const calls = open
		.slice(0, MAX_UNANSWERED_CALLS)
		.map(({ name, args }) => (args === undefined ? { name } : { name, args }));
	return { calls, overflow: Math.max(0, open.length - calls.length) };
}

/** The resume prompt: the fixed text, the cancelled approval card, git index locks, then unanswered tool calls. */
export function continuePrompt(
	approval: string | undefined,
	lockFiles: readonly string[],
	unanswered?: UnansweredToolCalls,
): string {
	const lines = [CONTINUE_PROMPT];
	if (approval !== undefined)
		lines.push(`직전 승인 카드(${cutCodePointSafe(approval.replace(/\s+/g, " ").trim(), 120)})는 취소됐습니다`);
	for (const lock of lockFiles) lines.push(`잠금 파일 있음: ${lock} — 다른 git 프로세스가 없는지 확인한 뒤 처리하세요`);
	if (unanswered !== undefined && unanswered.calls.length > 0) {
		lines.push("직전 턴의 미응답 도구 호출(완료 여부 불명 — 다시 실행하기 전에 상태를 먼저 확인하세요):");
		for (const call of unanswered.calls) {
			lines.push(call.args === undefined ? `- ${call.name}` : `- ${call.name} ${call.args}`);
		}
		if (unanswered.overflow > 0) lines.push(`- 외 ${unanswered.overflow}건`);
	}
	return lines.join("\n");
}
