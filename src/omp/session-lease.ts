import {
	closeSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import type { PresetConfig } from "../config-presets";
import { resolveOriginPreset } from "../core/presets";
import type { Logger } from "../log";
import type { Store } from "../store/db";
import { buildChildEnv, withOmpProfile } from "./env";
import type { ProcessRunner, RunProcessResult } from "./process-runner-types";
import { parseSessionLine } from "./session-tail";

/** 읽기 전용 소유권 조회 한 번의 제한 시간. */
export const SESSION_LEASE_TIMEOUT_MS = 5_000;

/** 세션 헤더를 찾는 파일 앞부분 크기(`src/core/sessions.ts`와 같다). */
const HEAD_BYTES = 64 * 1024;

/** 구버전 omp가 `session lease`를 모를 때 내는 오류 문구. */
const UNSUPPORTED_SIGNATURE =
	/(unknown|unrecognized|unsupported|invalid)\s+(command|subcommand|option|flag)|no such (command|subcommand|option|flag)/i;

export type SessionLeaseStatus = "free" | "held" | "unknown" | "timed_out";
export interface SessionLeaseCheck {
	status: SessionLeaseStatus;
	detail?: string;
}

export type SessionHeaderRead =
	| { kind: "ok"; sessionId: string }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string };

function errorReason(error: unknown): string {
	if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return error instanceof Error ? error.message : String(error);
}

function readHead(file: string): { text: string; full: boolean } {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(HEAD_BYTES);
		const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
		return { text: buffer.subarray(0, read).toString("utf8"), full: read === HEAD_BYTES };
	} finally {
		closeSync(fd);
	}
}

/** 세션 파일 헤더(`type:"session"` 레코드)의 id. 일반 파일이 아니면 열지 않는다(FIFO 블록 방지). */
export function readSessionIdFromFile(sessionFile: string): SessionHeaderRead {
	try {
		const stat = statSync(sessionFile);
		if (!stat.isFile()) return { kind: "invalid", reason: "not_regular_file" };
	} catch (error) {
		return errorReason(error) === "ENOENT" ? { kind: "missing" } : { kind: "invalid", reason: errorReason(error) };
	}
	let head: { text: string; full: boolean };
	try {
		head = readHead(sessionFile);
	} catch (error) {
		return { kind: "invalid", reason: errorReason(error) };
	}
	const lines = head.text.split("\n");
	// 앞 64 KiB를 다 채웠으면 마지막 줄은 잘렸을 수 있어 버린다.
	if (head.full) lines.pop();
	let corrupt = false;
	for (const line of lines) {
		if (line.trim() === "") continue;
		const record = parseSessionLine(line);
		if (record === undefined) {
			corrupt = true;
			continue;
		}
		if (record.type === "session" && typeof record.id === "string" && record.id.length > 0) {
			return { kind: "ok", sessionId: record.id };
		}
	}
	return { kind: "invalid", reason: corrupt ? "corrupt_json" : "session_header_missing" };
}

/** `/proc/<pid>/fdinfo`의 `flags`(8진수)에서 접근 방식(O_WRONLY 1 · O_RDWR 2)을 가리키는 비트. */
const ACCESS_MODE = 0b11;

/**
 * 세션 파일을 쓰기로 열어 둔 프로세스의 pid. omp는 세션을 열고 있는 동안 파일을 추가 쓰기로 잡고 있어, 소유권을 기억하는 omp 데몬이
 * 죽어 `session lease`가 비어도 남는 증거다. 읽기만 하는 프로세스는 세지 않는다. `/proc`이 없거나 볼 수 없는 프로세스면 증거가 없는 것으로 본다.
 */
function sessionFileWriter(sessionFile: string): number | undefined {
	const list = (dir: string): string[] => {
		try {
			return readdirSync(dir);
		} catch {
			return []; // 그 사이 끝난 프로세스, 다른 사용자의 프로세스, /proc이 없는 OS
		}
	};
	const target = realpathSync(sessionFile);
	for (const pid of list("/proc")) {
		if (!/^\d+$/.test(pid)) continue;
		for (const fd of list(`/proc/${pid}/fd`)) {
			try {
				if (readlinkSync(`/proc/${pid}/fd/${fd}`) !== target) continue;
				const flags = /^flags:\s*([0-7]+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"))?.[1];
				if (flags !== undefined && (Number.parseInt(flags, 8) & ACCESS_MODE) !== 0) return Number(pid);
			} catch {
				// 훑는 사이 닫힌 fd
			}
		}
	}
	return undefined;
}

export interface OmpSessionLeaseOptions {
	executable: string;
	sessionFile: string;
	/** --profile=<p> (argv only; `env` is already the child env) */
	profile?: string;
	/** child env (already stripped/profiled); default process.env */
	env?: Record<string, string>;
	run: ProcessRunner;
	log: Logger;
	timeoutMs?: number;
	isStopping?: () => boolean;
	signal?: AbortSignal;
	/** process-scoped flag so the unsupported-subcommand warning is logged once */
	warnedUnsupported?: { done: boolean };
}

/** `warnedUnsupported`가 없을 때 프로세스당 한 번만 경고하기 위한 기본 플래그. */
const moduleWarned = { done: false };

function outputTail(result: RunProcessResult): string {
	return `${result.stderr ?? ""}\n${result.stdout}`.trim().slice(-200);
}

/** 종료 코드 0 응답에서 이 세션의 상태를 읽는다. 형식이 틀리면 `unknown`. */
function statusFromJson(stdout: string, sessionId: string): SessionLeaseCheck {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return { status: "unknown", detail: "bad_json" };
	}
	if (typeof parsed !== "object" || parsed === null || !("held" in parsed) || !("unknown" in parsed)) {
		return { status: "unknown", detail: "bad_json" };
	}
	const { held, unknown } = parsed;
	if (!Array.isArray(held) || !Array.isArray(unknown)) return { status: "unknown", detail: "bad_json" };
	if (held.includes(sessionId)) return { status: "held" };
	if (unknown.includes(sessionId)) return { status: "unknown", detail: "lease_unknown" };
	return { status: "free" };
}

/**
 * omp가 이 세션 파일을 다른 프로세스(터미널 등)와 잡고 있는지 읽기 전용으로 확인한다. 확신 못 하면 fail-closed.
 * omp의 `free`는 소유권을 기억하는 omp 데몬이 막 새로 떠도 나오므로, 파일을 쓰기로 연 프로세스가 없을 때만 믿는다.
 */
export async function checkOmpSessionLease(options: OmpSessionLeaseOptions): Promise<SessionLeaseCheck> {
	const header = readSessionIdFromFile(options.sessionFile);
	if (header.kind === "missing") return { status: "free", detail: "missing_session_file" };
	if (header.kind === "invalid") return { status: "unknown", detail: header.reason };
	const lease = await askOmpLease(options, header.sessionId);
	if (lease.status !== "free") return lease;
	let writer: number | undefined;
	try {
		writer = sessionFileWriter(options.sessionFile);
	} catch (error) {
		return { status: "unknown", detail: errorReason(error) };
	}
	return writer === undefined ? lease : { status: "held", detail: `open_for_write_by_pid_${writer}` };
}

/** `omp session lease --json`에 이 세션을 묻는다. */
async function askOmpLease(options: OmpSessionLeaseOptions, sessionId: string): Promise<SessionLeaseCheck> {
	const argv = [
		options.executable,
		...(options.profile ? [`--profile=${options.profile}`] : []),
		"session",
		"lease",
		"--json",
		"--",
		sessionId,
	];
	const runOnce = (): Promise<RunProcessResult> =>
		options.run(argv, {
			env: options.env ?? buildChildEnv(),
			timeoutMs: options.timeoutMs ?? SESSION_LEASE_TIMEOUT_MS,
			...(options.signal ? { signal: options.signal } : {}),
		});
	const stopping = (): boolean => options.isStopping?.() === true || options.signal?.aborted === true;
	let result: RunProcessResult;
	try {
		result = await runOnce();
		// 시간 초과만 종료 중이 아닐 때 한 번 더 확인한다(held/unknown은 권위 있는 판정).
		if (result.timedOut && !stopping()) result = await runOnce();
	} catch (error) {
		return { status: "unknown", detail: errorReason(error) };
	}
	if (result.timedOut) return { status: "timed_out", detail: "timeout" };
	if (result.code === 0) return statusFromJson(result.stdout, sessionId);
	const tail = outputTail(result);
	if (UNSUPPORTED_SIGNATURE.test(tail)) {
		const warned = options.warnedUnsupported ?? moduleWarned;
		if (!warned.done) {
			warned.done = true;
			options.log.warn("omp_session_lease_unsupported", { code: result.code, output: tail });
		}
		return { status: "free", detail: "unsupported_subcommand" };
	}
	return { status: "unknown", detail: `exit_${result.code ?? "signal"}: ${tail}`.trim() };
}

export interface DaemonSessionLeaseOptions {
	/** live config getter: each check reads the config the last reload left */
	config: () => { agent?: string; ompExecutable: string; ompProfile?: string; presets?: Record<string, PresetConfig> };
	store: Pick<Store, "getCursor">;
	log: Logger;
	run: ProcessRunner;
	/** base env getter (default: () => process.env) */
	env?: () => Record<string, string | undefined>;
	isStopping?: () => boolean;
}

/** 데몬 배선용: 최신 설정·origin 프리셋 프로필을 반영해 리스를 확인한다. agy·`.jsonl` 아닌 경로는 건너뛴다. */
export function createDaemonSessionLeaseChecker(
	options: DaemonSessionLeaseOptions,
): (originKey: string, sessionFile: string) => Promise<SessionLeaseCheck> {
	const warnedUnsupported = { done: false };
	return async (originKey, sessionFile) => {
		const config = options.config();
		if (config.agent === "agy" || !sessionFile.endsWith(".jsonl")) return { status: "free" };
		const profile =
			resolveOriginPreset(options.store, config.presets, originKey)?.preset.ompProfile ?? config.ompProfile;
		const base = options.env?.() ?? process.env;
		return checkOmpSessionLease({
			executable: config.ompExecutable,
			sessionFile,
			...(profile ? { profile } : {}),
			env: buildChildEnv({}, withOmpProfile(base, profile)),
			run: options.run,
			log: options.log,
			warnedUnsupported,
			...(options.isStopping ? { isStopping: options.isStopping } : {}),
		});
	};
}
