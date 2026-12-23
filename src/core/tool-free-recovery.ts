// 세션 저널(.jsonl)을 역추적해 도구 호출이 전혀 없었던 실패 턴만 증명하고 재전송 없이 안전 종료한다.
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import type { Logger } from "../log";
import { untagCursor } from "../omp/agy-fallback-parts";
import type { OmpEntry } from "../omp/driver";
import { isRecord } from "../omp/type-guards";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";
import { readSessionTailLinesSync } from "../turn/session-tail";
import { classifyFailure, type FailureKind } from "./failure-kind";
import { toolFreeFailureTail } from "./failure-notice";
import { isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { isRequestNotice, isTurnEntryFor, isUserInput } from "./turn-entry";
import { promptTextOf } from "./types";

export const TOOL_FREE_OP_PREFIX = "failed:toolfree:";

export interface ToolFreeFailureProof {
	reason: string;
	failureKind: FailureKind;
	assistantEntryId: string;
}

export type ToolFreeStore = Pick<
	Store,
	"getInbound" | "markDispatched" | "recordTurnFailure" | "discard" | "recordAnswer"
>;

export type ToolFreeStage = "send_timeout" | "boot_sending" | "boot_uncertain" | "post_turn";

const SAFE_NON_MESSAGE_TYPES = new Set(["session", "model_change", "thinking_level_change", "session_info", "label"]);
const TOOL_CONTENT_BLOCK_TYPES = new Set(["toolCall", "tool_use", "server_tool_use", "toolResult", "tool_result"]);

function parseEntryLine(line: string): OmpEntry | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		if (!isRecord(parsed)) return undefined;
		if (typeof parsed.id !== "string" || typeof parsed.type !== "string") return undefined;
		return parsed as OmpEntry;
	} catch {
		return undefined;
	}
}

/** 커서 없이 세션 파일 전체를 읽을 때의 상한: 넘으면 그 행은 증명하지 않고 오너 경로로 남긴다 (r57 F-3). */
const FULL_READ_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 세션 `.jsonl` 파일에서 `since` 이후 엔트리만 읽는다.
 * 파일이 없거나 `since` 커서를 못 찾거나 tail에 손상·잘린 줄이 하나라도 있으면 `undefined`(fail-closed)를 반환한다.
 * 커서가 있으면 꼬리부터 읽는다: 커서 앞의 손상된 줄은 잘려 나가므로 결과에 영향을 주지 않고, 꼬리 창의
 * 첫 줄이 경계에서 잘렸을 수 있어 버린다. 커서가 없으면(`since`가 비어 있으면) 전체를 읽는다 — 단 수 MB를
 * 넘는 파일은 건너뛰고 `undefined`를 반환해 그 행을 오너 경로로 남긴다.
 */
export function readSessionEntriesSince(sessionFile: string, since?: string | null): OmpEntry[] | undefined {
	const stat = statSync(sessionFile, { throwIfNoEntry: false });
	if (stat?.isFile() !== true) return undefined;
	let lines: string[];
	if (typeof since === "string" && since !== "") {
		// The fallback wrapper tags the cursor with its side (`fallback:<id>`); the file holds the bare id.
		const tail = readSessionTailLinesSync(sessionFile, untagCursor(since)?.id ?? since);
		if (!tail.found) return undefined;
		lines = tail.lines.slice(1); // 커서 줄 자체는 제외한다
	} else if (stat.size > FULL_READ_MAX_BYTES) {
		return undefined;
	} else {
		lines = readFileSync(sessionFile, "utf8").split(/\r?\n/);
		// omp keeps a title slot without an id above the session header; it is no entry and no sign of damage.
		if (lines[0]?.startsWith('{"type":"title",')) lines = lines.slice(1);
	}
	const parsed = lines.filter((line) => line.trim() !== "").map(parseEntryLine);
	if (parsed.some((entry) => entry === undefined)) return undefined;
	return parsed as OmpEntry[];
}

/** 캐시 기준선을 심을 때 세션 `.jsonl`에서 읽는 꼬리 크기(전체 히스토리를 다시 읽지 않기 위함). */
const SEED_TAIL_BYTES = 64 * 1024;

/**
 * 세션 `.jsonl`의 꼬리에서 usage를 가진 마지막 어시스턴트 메시지 엔트리를 읽는다. 파일이 없거나 읽을 수
 * 없거나 꼬리에 해당 엔트리가 없으면 `undefined`를 반환한다(호출자는 드라이버의 `entriesSince`로 되돌아간다).
 * 꼬리 경계에서 잘린 줄은 파싱에 실패해 건너뛴다.
 */
export function readLastAssistantEntry(sessionFile: string): OmpEntry | undefined {
	let fd: number;
	try {
		fd = openSync(sessionFile, "r");
	} catch {
		return undefined;
	}
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - SEED_TAIL_BYTES);
		const buffer = Buffer.alloc(size - start);
		readSync(fd, buffer, 0, buffer.length, start);
		const lines = buffer.toString("utf8").split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i--) {
			const entry = parseEntryLine(lines[i] ?? "");
			if (entry?.type !== "message") continue;
			const message = entry.message;
			if (message?.role !== "assistant" || typeof message.usage !== "object" || message.usage === null) continue;
			return entry;
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

function isAssistantErrorMessage(message: Record<string, unknown>): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted") return true;
	return typeof message.errorMessage === "string" && message.errorMessage.trim() !== "";
}

export function hasToolBlock(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some(
		(block) => isRecord(block) && typeof block.type === "string" && TOOL_CONTENT_BLOCK_TYPES.has(block.type),
	);
}

/**
 * `entries` 안에서 `promptText`에 대응하는 턴이 도구 실행 없이 오류/중단으로 끝났는지 검증한다.
 * 그 턴의 첫 사용자 메시지부터 다음 사용자 메시지 전까지가 한 런이다: 뒤에 다른 런이 있어도 이 런의 오류는 그대로
 * 증명되지만, 이 창 안에 도구 호출 흔적·정상 `stop`·알 수 없는 엔트리 타입이 하나라도 있으면 `undefined`다.
 * omp가 요청에 붙인 안내(`isRequestNotice`)는 건너뛴다. 그 밖의 `custom_message`는 알 수 없는 엔트리다.
 */
export function proveToolFreeFailure(
	entries: readonly OmpEntry[],
	promptText: string,
): ToolFreeFailureProof | undefined {
	const promptAt = entries.findIndex((entry) => isTurnEntryFor(entry, promptText));
	if (promptAt === -1) return undefined;
	const after = entries.slice(promptAt + 1);
	if (after.length === 0) return undefined;
	const nextUserAt = after.findIndex(isUserInput);
	const turn = nextUserAt === -1 ? after : after.slice(0, nextUserAt);
	if (turn.length === 0) return undefined;

	let lastAssistant: { id: string; message: Record<string, unknown> } | undefined;
	for (const entry of turn) {
		if (entry.type !== "message") {
			if (!SAFE_NON_MESSAGE_TYPES.has(entry.type) && !isRequestNotice(entry)) return undefined;
			continue;
		}
		if (!isRecord(entry.message)) return undefined;
		const msg = entry.message;
		if (msg.role === "developer") continue;
		if (msg.role !== "assistant") return undefined;
		if (msg.stopReason === "toolUse" || msg.stopReason === "stop") return undefined;
		if (hasToolBlock(msg.content)) return undefined;
		if (!isAssistantErrorMessage(msg)) return undefined;
		lastAssistant = { id: entry.id, message: msg };
	}

	if (lastAssistant === undefined) return undefined;
	const rawError =
		typeof lastAssistant.message.errorMessage === "string" && lastAssistant.message.errorMessage.trim() !== ""
			? lastAssistant.message.errorMessage.trim()
			: String(lastAssistant.message.stopReason);
	return {
		reason: rawError,
		failureKind: classifyFailure(rawError).kind,
		assistantEntryId: lastAssistant.id,
	};
}

function collapseMasked(text: string, maxChars: number): string {
	const clean = redact(text).replace(/\s+/g, " ").trim();
	return [...clean].slice(0, maxChars).join("");
}

/** 도구 미호출 실패로 자동 정리된 행에 남기는 스레드 안내 문구를 만든다. */
export function toolFreeClosureNotice(row: InboundRow, proof: ToolFreeFailureProof): string {
	const preview = collapseMasked(row.textRef, 80);
	const shortReason = collapseMasked(proof.reason, 160);
	return `⚠️ 도구 실행 전 실패로 안전 종료(${shortReason}) — "${preview}"은(는) 도구 호출 없이 실패한 것을 세션 저널로 확인해 재전송 없이 닫았습니다.${toolFreeFailureTail(proof.reason)}`;
}

/**
 * 증명된 도구 미호출 실패 행을 `failed_notified`(`sending`) 또는 `discarded`(`uncertain`)로 안전 종료한다.
 */
export function closeToolFreeRow(
	store: ToolFreeStore,
	log: Logger,
	row: InboundRow,
	proof: ToolFreeFailureProof,
	stage: ToolFreeStage,
): boolean {
	const current = store.getInbound(row.platformMessageId);
	const opRef = `${TOOL_FREE_OP_PREFIX}${row.platformMessageId}`;
	const notice = toolFreeClosureNotice(row, proof);
	if (current?.state === "sending") {
		store.markDispatched(row.platformMessageId, { opRef, entryCursor: row.entryCursor });
		store.recordTurnFailure({ originKey: row.originKey, opRef, threadRef: row.threadRef, notice }, "tool_free_closed");
	} else if (current?.state === "uncertain") {
		store.discard(row.platformMessageId, opRef);
		if (!row.originKey.startsWith(MONITOR_ORIGIN_PREFIX) && !isTaskOrigin(row.originKey)) {
			store.recordAnswer({ originKey: row.originKey, opRef, threadRef: row.threadRef, parts: [notice] });
		}
	} else {
		return false;
	}
	log.info("tool_free_failure_closed", {
		stage,
		origin: row.originKey,
		id: row.platformMessageId,
		kind: proof.failureKind,
		entry: proof.assistantEntryId,
	});
	return true;
}

/**
 * 세션 저널 파일에서 `row`의 도구 미호출 실패를 증명할 수 있으면 안전 종료하고 그 증명 결과를 반환한다.
 */
export function tryCloseToolFreeFromFile(
	store: ToolFreeStore,
	log: Logger,
	row: InboundRow,
	sessionFile: string | undefined,
	stage: ToolFreeStage,
): ToolFreeFailureProof | undefined {
	if (sessionFile === undefined) return undefined;
	try {
		const entries = readSessionEntriesSince(sessionFile, row.entryCursor);
		if (entries === undefined) return undefined;
		const proof = proveToolFreeFailure(entries, promptTextOf(row.textRef));
		if (proof === undefined) return undefined;
		return closeToolFreeRow(store, log, row, proof, stage) ? proof : undefined;
	} catch (error) {
		log.warn("tool_free_probe_failed", {
			stage,
			origin: row.originKey,
			id: row.platformMessageId,
			error: String(error),
		});
		return undefined;
	}
}
