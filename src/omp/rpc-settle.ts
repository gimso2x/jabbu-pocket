import type { Logger } from "../log";
import { OmpDriverError, type OmpFinal } from "./driver";
import { stripToolCallMarkup } from "./tool-markup";

/** Delays (ms) between retries of a completed turn's final assistant-text read while the child stays alive. */
export const DEFAULT_SETTLEMENT_RETRY_DELAYS_MS: readonly number[] = [100, 250];

/** Longest wait for one get_last_assistant_text answer. */
export const DEFAULT_SETTLEMENT_REQUEST_TIMEOUT_MS = 5_000;
/** Longest total time one settlement read may take across attempts and waits. */
export const DEFAULT_SETTLEMENT_TOTAL_TIMEOUT_MS = 15_000;

export type SettlementReadResult =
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

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One read bounded by `timeoutMs`; a late rejection of the read itself is swallowed once the timer won. */
async function readWithTimeout(options: SettlementReadOptions, timeoutMs: number): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					new OmpDriverError("request_timeout", `no response to get_last_assistant_text within ${timeoutMs / 1000}s`),
				),
			timeoutMs,
		);
	});
	try {
		return await Promise.race([Promise.resolve().then(() => options.readText(timeoutMs)), timeout]);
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
	const delays = options.retryDelaysMs ?? DEFAULT_SETTLEMENT_RETRY_DELAYS_MS;
	const wait = options.wait ?? sleepMs;
	const now = options.now ?? Date.now;
	const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_SETTLEMENT_REQUEST_TIMEOUT_MS;
	const totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_SETTLEMENT_TOTAL_TIMEOUT_MS;
	const deadline = now() + totalTimeoutMs;
	const total = 1 + delays.length;
	const broken = (attempts: number): SettlementReadResult | undefined => {
		const error = options.protocolError?.();
		return error === undefined
			? undefined
			: { ok: false, exited: options.isExited(), error, attempts, fatal: true, protocol: true };
	};
	for (let attempt = 1; attempt <= total; attempt++) {
		const before = broken(attempt);
		if (before) return before;
		try {
			const text = await readWithTimeout(options, requestTimeoutMs);
			const after = broken(attempt);
			if (after) return after;
			return { ok: true, text: text ?? "", attempts: attempt };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			const after = broken(attempt);
			if (after) return after;
			if (options.isExited()) return { ok: false, exited: true, error, attempts: attempt };
			if (options.isStopped()) return { ok: false, exited: false, error, attempts: attempt };
			const fatalError = err instanceof OmpDriverError && (err.code === "request_timeout" || err.code === "rpc_error");
			if (now() >= deadline) return timedOut(error, totalTimeoutMs, attempt, fatalError);
			if (attempt >= total)
				return { ok: false, exited: false, error, attempts: attempt, ...(fatalError ? { fatal: true as const } : {}) };
			options.onRetry?.(attempt, error);
			await wait(delays[attempt - 1] ?? 0);
			const waited = broken(attempt);
			if (waited) return waited;
			if (options.isExited()) return { ok: false, exited: true, error, attempts: attempt };
			if (options.isStopped()) return { ok: false, exited: false, error, attempts: attempt };
			if (now() >= deadline) return timedOut(error, totalTimeoutMs, attempt, fatalError);
		}
	}
	return { ok: false, exited: false, error: "settlement read failed", attempts: 0 };
}

function timedOut(error: string, totalTimeoutMs: number, attempts: number, fatalError: boolean): SettlementReadResult {
	return {
		ok: false,
		exited: false,
		error: fatalError ? error : `settlement read timed out after ${totalTimeoutMs}ms: ${error}`,
		attempts,
		fatal: true,
	};
}

/** Reads the final assistant text onto `final`, demoting to `error` when the child exited or the read failed fatally. Returns true when the child's RPC channel failed fatally and must be stopped. */
export async function applySettlementTextRead(
	final: OmpFinal,
	options: Omit<SettlementReadOptions, "onRetry"> & { opRef: string; log?: Logger },
): Promise<boolean> {
	const read = await readSettlementText({
		...options,
		onRetry: (attempt, error) =>
			options.log?.info("get_last_assistant_text_retry", { opRef: options.opRef, attempt, error }),
	});
	if (read.ok) {
		final.text = stripToolCallMarkup(read.text);
		return false;
	}
	if (read.protocol) {
		final.status = "error";
		final.error = read.error;
		return true;
	}
	if (read.exited || read.fatal) {
		final.status = "error";
		final.error = `get_last_assistant_text failed: ${read.error}`;
		return read.fatal === true;
	}
	options.log?.warn("get_last_assistant_text_failed", {
		opRef: options.opRef,
		error: read.error,
		attempts: read.attempts,
	});
	return false;
}
