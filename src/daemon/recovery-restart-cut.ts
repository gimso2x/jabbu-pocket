// The planned-restart cut record (`<home>/restart-cut.json`) and its resume prompt: the turns an `apply` past its
// drain cut limit cut off, read back at the next boot so a cut turn resumes instead of being interrupted. Split out
// of `recovery.ts` (LOC ratchet): the record is a self-contained file format, the resume only reads it.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import type { Logger } from "../log";

/** `<home>/restart-cut.json`: the turns a planned restart (`apply` past its drain cut limit) cut off. */
export const RESTART_CUT_FILE = "restart-cut.json";
/** A cut record older than this belongs to an apply that died long ago: recovery ignores it. */
export const RESTART_CUT_MAX_AGE_MS = 3 * 60 * 60 * 1000;
/** The one line the thread of a resumed turn gets instead of the interrupted notice. */
export const CONTINUE_NOTICE = "⏳ 재시작으로 끊긴 턴을 이어서 진행합니다.";
export const CONTINUE_PROMPT =
	"[자동 이어가기] jabbu 재시작으로 직전 턴이 중간에 끊겼습니다. 같은 요청을 이어서 끝내세요. 끊기기 직전 도구 호출은 " +
	"결과가 없거나 반쯤 실행됐을 수 있으니, 다시 하기 전에 상태(파일·프로세스·git)를 먼저 확인하세요. 외부로 나가는 " +
	"동작(push·게시·메일·API 쓰기)은 이미 됐는지 먼저 확인하고 확인할 수 없으면 오너에게 묻습니다. 승인 카드를 기다리던 " +
	"중이었다면 다시 요청하세요.";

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
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as { code?: unknown }).code !== "ENOENT")
			log.warn("restart_cut_unreadable", { path, error: String(error) });
		return byOpRef;
	}
	let cut: RestartCut | undefined;
	try {
		cut = parseRestartCut(text);
	} catch (error) {
		log.warn("restart_cut_unreadable", { path, error: String(error) });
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

/** The resume prompt: the fixed text, the cancelled approval card, then one line per git index lock left behind. */
export function continuePrompt(approval: string | undefined, lockFiles: readonly string[]): string {
	const lines = [CONTINUE_PROMPT];
	if (approval !== undefined)
		lines.push(`직전 승인 카드(${cutCodePointSafe(approval.replace(/\s+/g, " ").trim(), 120)})는 취소됐습니다`);
	for (const lock of lockFiles) lines.push(`잠금 파일 있음: ${lock} — 다른 git 프로세스가 없는지 확인한 뒤 처리하세요`);
	return lines.join("\n");
}
