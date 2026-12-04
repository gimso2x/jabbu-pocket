import type { Logger } from "../log";
import type { OmpFinal } from "./driver";
import { stripToolCallMarkup } from "./tool-markup";

/** Delays (ms) between retries of a completed turn's final assistant-text read while the child stays alive. */
export const DEFAULT_SETTLEMENT_RETRY_DELAYS_MS: readonly number[] = [100, 250];

export type SettlementReadResult =
	| { ok: true; text: string; attempts: number }
	| { ok: false; exited: boolean; error: string; attempts: number };

export interface SettlementReadOptions {
	/** Reads the final assistant text without re-submitting prompts or dialog responses. */
	readText: () => Promise<string | null>;
	/** True once the child process has exited. */
	isExited: () => boolean;
	/** True once the driver is stopping or detached from the active client. */
	isStopped: () => boolean;
	retryDelaysMs?: readonly number[];
	wait?: (ms: number) => Promise<void>;
	onRetry?: (attempt: number, error: string) => void;
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retries reading a completed turn's final assistant text after transient RPC failures without replaying prompts or
 * dialogs. Stops immediately when the child exits or the driver stops.
 */
export async function readSettlementText(options: SettlementReadOptions): Promise<SettlementReadResult> {
	const delays = options.retryDelaysMs ?? DEFAULT_SETTLEMENT_RETRY_DELAYS_MS;
	const wait = options.wait ?? sleepMs;
	const total = 1 + delays.length;
	for (let attempt = 1; attempt <= total; attempt++) {
		try {
			const text = await options.readText();
			return { ok: true, text: text ?? "", attempts: attempt };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			if (options.isExited()) return { ok: false, exited: true, error, attempts: attempt };
			if (options.isStopped() || attempt >= total) return { ok: false, exited: false, error, attempts: attempt };
			options.onRetry?.(attempt, error);
			await wait(delays[attempt - 1] ?? 0);
			if (options.isExited()) return { ok: false, exited: true, error, attempts: attempt };
			if (options.isStopped()) return { ok: false, exited: false, error, attempts: attempt };
		}
	}
	return { ok: false, exited: false, error: "settlement read failed", attempts: 0 };
}

/** Reads the final assistant text onto `final`, demoting to `error` only when the child exited. */
export async function applySettlementTextRead(
	final: OmpFinal,
	options: Omit<SettlementReadOptions, "onRetry"> & { opRef: string; log?: Logger },
): Promise<void> {
	const read = await readSettlementText({
		...options,
		onRetry: (attempt, error) =>
			options.log?.info("get_last_assistant_text_retry", { opRef: options.opRef, attempt, error }),
	});
	if (read.ok) {
		final.text = stripToolCallMarkup(read.text);
		return;
	}
	if (read.exited) {
		final.status = "error";
		final.error = `get_last_assistant_text failed: ${read.error}`;
		return;
	}
	options.log?.warn("get_last_assistant_text_failed", {
		opRef: options.opRef,
		error: read.error,
		attempts: read.attempts,
	});
}
