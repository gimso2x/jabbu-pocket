/** Worker-agnostic result shapes and bounds shared by every task runtime (headless, ssh-omp) and the sweep that reads them. */

/** A worker's `agent_status` values, plus `gone` for a name the runtime does not have. */
export type WorkerAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown" | "gone";

/** `sessionPath`: the worker's omp session jsonl (absolute, `.jsonl`), when the runtime names one. */
export type WorkerAgentStatusResult =
	| { ok: true; status: WorkerAgentStatus; sessionPath?: string }
	| { ok: false; error: string };

/** A delivered prompt; `unconfirmed`: the runtime took the text but saw no start — the text may or may not be in. */
export type WorkerPromptResult = { ok: true } | { ok: false; error: string; unconfirmed?: true };

export interface WorkerInterruptResult {
	/** True only when the re-read state after the interrupt is idle, done or blocked. */
	confirmed: boolean;
	/** The re-read state; absent when the interrupt was refused or the re-read failed. */
	status?: WorkerAgentStatus;
	/** The owner-facing line: confirmed, or what kept it from being confirmed. */
	text: string;
}

/** How long an interrupt waits for the runtime to see the worker stop after the Esc. */
export const WORKER_INTERRUPT_WAIT_MS = 15_000;

/** A start-path or lifecycle call to a worker runtime tops out here. */
export const WORKER_CALL_TIMEOUT_MS = 60_000;
