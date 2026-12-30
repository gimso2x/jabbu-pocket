import type { Logger } from "../log";
import { OmpDriverError, type OmpFinal } from "./driver";
import { errorText } from "./rpc-frames";
import { stripToolCallMarkup } from "./tool-markup";

/** Delays (ms) between retries of a completed turn's final assistant-text read while the child stays alive. */
export const DEFAULT_SETTLEMENT_RETRY_DELAYS_MS: readonly number[] = [100, 250];
/** Longest wait for one get_last_assistant_text answer. */
const REQUEST_TIMEOUT_MS = 5_000;
/** Longest total time one settlement read may take across attempts and waits. */
const TOTAL_TIMEOUT_MS = 15_000;

type SettlementReadResult =
	| { ok: true; text: string; attempts: number }
	| { ok: false; exited: boolean; error: string; attempts: number; fatal?: true; protocol?: true };

export interface SettlementReadOptions {
	/** Reads the final assistant text without re-submitting prompts or dialog responses. */
	readText: (timeoutMs?: number) => Promise<string | null>;
	/** True once the child process has exited. */
	isExited: () => boolean;
	/** True once the driver is stopping or detached from the active client. */
	isStopped: () => boolean;
	/** The message of a broken RPC stream, once the stream broke: the read then fails at once and fatally. */
	protocolError?: () => string | undefined;
	retryDelaysMs?: readonly number[];
	wait?: (ms: number) => Promise<void>;
	onRetry?: (attempt: number, error: string) => void;
	requestTimeoutMs?: number;
	totalTimeoutMs?: number;
	now?: () => number;
}

function sleepMs(ms: number): Promise<void> {
	const slept = Promise.withResolvers<void>();
	setTimeout(slept.resolve, ms);
	return slept.promise;
}

/** One read bounded by `ms`; a late rejection of the read itself is swallowed once the timer won. */
async function readWithin(ms: number, readText: SettlementReadOptions["readText"]): Promise<string | null> {
	const late = Promise.withResolvers<never>();
	const message = `no response to get_last_assistant_text within ${ms / 1000}s`;
	const timer = setTimeout(() => late.reject(new OmpDriverError("request_timeout", message)), ms);
	try {
		return await Promise.race([Promise.resolve(ms).then(readText), late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Retries reading a completed turn's final assistant text after transient RPC failures without replaying prompts or
 * dialogs. Stops immediately when the child exits, the driver stops or the stream breaks; each attempt and the whole
 * read are time-bounded, and a timeout, a broken stream or an invalid answer is `fatal`.
 */
export async function readSettlementText(options: SettlementReadOptions): Promise<SettlementReadResult> {
	const { isExited, isStopped, now = Date.now, totalTimeoutMs = TOTAL_TIMEOUT_MS } = options;
	const delays = options.retryDelaysMs ?? DEFAULT_SETTLEMENT_RETRY_DELAYS_MS;
	const deadline = now() + totalTimeoutMs;
	for (let attempts = 1; ; attempts++) {
		const broken = (): SettlementReadResult | undefined => {
			const error = options.protocolError?.();
			return error === undefined
				? undefined
				: { ok: false, exited: isExited(), error, attempts, fatal: true, protocol: true };
		};
		const before = broken();
		if (before) return before;
		let failure: unknown;
		try {
			const text = await readWithin(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, options.readText);
			return broken() ?? { ok: true, text: text ?? "", attempts };
		} catch (error) {
			failure = error;
		}
		const error = errorText(failure);
		const fatal = failure instanceof OmpDriverError && /^(request_timeout|rpc_error)$/.test(failure.code);
		const failed = { ok: false, exited: false, error, attempts } as const;
		/** Why no further attempt follows, asked before and after the wait. */
		const over = (): SettlementReadResult | undefined => {
			const stream = broken();
			if (stream) return stream;
			if (isExited()) return { ...failed, exited: true };
			if (isStopped()) return failed;
			if (now() < deadline) return undefined;
			const timedOut = `settlement read timed out after ${totalTimeoutMs}ms: ${error}`;
			return { ...failed, error: fatal ? error : timedOut, fatal: true };
		};
		const delay = delays[attempts - 1];
		const last = over();
		if (last) return last;
		if (delay === undefined) return { ...failed, ...(fatal ? { fatal } : {}) };
		options.onRetry?.(attempts, error);
		await (options.wait ?? sleepMs)(delay);
		const late = over();
		if (late) return late;
	}
}

/** Reads the final assistant text onto `final`, demoting to `error` when the child exited or the read failed fatally. Returns true when the child's RPC channel failed fatally and must be stopped. */
export async function applySettlementTextRead(
	final: OmpFinal,
	options: Omit<SettlementReadOptions, "onRetry"> & { opRef: string; log?: Logger },
): Promise<boolean> {
	const { opRef, log } = options;
	const onRetry = (attempt: number, error: string) =>
		log?.info("get_last_assistant_text_retry", { opRef, attempt, error });
	const read = await readSettlementText({ ...options, onRetry });
	if (read.ok) {
		final.text = stripToolCallMarkup(read.text);
		return false;
	}
	const { error, attempts } = read;
	if (read.exited || read.fatal) {
		final.status = "error";
		final.error = read.protocol ? error : `get_last_assistant_text failed: ${error}`;
	} else log?.warn("get_last_assistant_text_failed", { opRef, error, attempts });
	return read.fatal === true;
}
