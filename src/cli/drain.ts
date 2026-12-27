import { join } from "node:path";
import { parseArgs } from "node:util";
import { errorMessage } from "../attempt";
import { callDaemon } from "../daemon/ipc";
import { IpcNoResponse } from "../ipc-errors";
import { rec } from "../omp/type-guards";
import type { DrainCounts, DrainWaitResult } from "../ops/drain-types";
import { command, fail, minutes, out, usageError, warn } from "./command";

/** How often `drain --wait` re-reads the daemon's counts. */
const POLL_MS = 1_000;
const DEFAULT_TIMEOUT_MIN = 60;

type DrainResponse = { ok: true; draining: boolean } & DrainCounts;

const isDrainResponse = (value: unknown): value is DrainResponse => rec(value).ok === true && "draining" in rec(value);

const countsText = (r: DrainCounts): string => `turns=${r.turns} hostTools=${r.hostTools} approvals=${r.approvals}`;

export interface DrainWaitOptions {
	/** One daemon drain op; throws when the daemon is unreachable or answers something unexpected. */
	call: (op: "drain" | "drain_status" | "drain_cancel") => Promise<DrainResponse>;
	timeoutMin: number;
	/**
	 * Cut limit (min): still busy by then, the wait ends `{ ok: true, cut: true }` with the drain kept on (the caller
	 * restarts anyway). Given, it replaces `timeoutMin`; absent, the timeout cancels the drain as before.
	 */
	cutAfterMin?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** Gap between two count reads; {@link POLL_MS} when absent. */
	pollMs?: number;
	/** Called once after the drain is requested, before the wait loop. */
	onStarted?: (counts: DrainCounts) => void;
}

/** Starts a drain and waits until nothing is unfinished; on timeout the drain is cancelled. Shared by `drain --wait` and `apply`. */
export async function waitForDrain(options: DrainWaitOptions): Promise<DrainWaitResult> {
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
	let accepted = false;
	try {
		const cut = options.cutAfterMin !== undefined;
		const deadline = now() + (options.cutAfterMin ?? options.timeoutMin) * 60_000;
		let state = await options.call("drain");
		accepted = true;
		options.onStarted?.(state);
		for (;;) {
			if (!state.draining) return { ok: false, reason: "cancelled_elsewhere", counts: state };
			if (state.turns === 0 && state.hostTools === 0 && state.approvals === 0) return { ok: true, counts: state };
			if (now() >= deadline) {
				if (cut) return { ok: true, cut: true, counts: state };
				await options.call("drain_cancel");
				return { ok: false, reason: "timeout", counts: state };
			}
			await sleep(Math.min(options.pollMs ?? POLL_MS, Math.max(0, deadline - now())));
			state = await options.call("drain_status");
		}
	} catch (error) {
		const message = errorMessage(error);
		// The daemon has no drain expiry: a drain it accepted must not outlive this wait, or new turns stay held.
		// A drain request lost to a timeout may already hold it, so an IpcNoResponse cancels too; a never-sent
		// failure (nothing listening, a bad socket path) sends no cancel.
		if (!accepted && !(error instanceof IpcNoResponse)) return { ok: false, reason: "unreachable", error: message };
		const cancel = await cancelNote(() => options.call("drain_cancel"));
		return { ok: false, reason: "unreachable", error: `${message}; ${cancel}` };
	}
}

/** Asks for the cancel and words how it went. */
async function cancelNote(cancel: () => Promise<unknown>): Promise<string> {
	try {
		await cancel();
		return "drain cancelled";
	} catch (error) {
		return `drain cancel failed: ${errorMessage(error)}`;
	}
}

const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
type GuardedSignal = keyof typeof SIGNAL_EXIT;

/**
 * Signals to a process holding a daemon drain (`drain --wait`, `apply`). The daemon has no drain expiry, so a
 * SIGINT, SIGTERM or SIGHUP cancels the drain this process asked for, then exits 128+signal; nothing held, it just
 * exits. Once the restart of that daemon was requested the drain goes with the old process, and a signal is ignored
 * instead: an apply must not stop halfway through a restart or its rollback.
 */
export class DrainSignalGuard {
	#socketPath: string | undefined;
	#restarting = false;
	#exiting = false;
	readonly #log: (line: string) => void;
	readonly #exit: (code: number) => void;
	readonly #cancel: (socketPath: string) => Promise<unknown>;

	constructor(options: {
		log: (line: string) => void;
		exit?: (code: number) => void;
		/** Default: `drain_cancel` over the daemon socket. */
		cancel?: (socketPath: string) => Promise<unknown>;
	}) {
		this.#log = options.log;
		this.#exit = options.exit ?? ((code) => process.exit(code));
		this.#cancel = options.cancel ?? ((socketPath) => socketDrainCall(socketPath)("drain_cancel"));
	}

	/** A drain is (about to be) requested from the daemon at `socketPath`; a signal from now on cancels it. */
	drainStarted(socketPath: string): void {
		this.#socketPath = socketPath;
		this.#restarting = false;
	}

	/** The daemon of the held drain is being restarted: signals are ignored until the next `drainStarted`. */
	restartRequested(): void {
		this.#restarting = true;
	}

	/** Installs the SIGINT/SIGTERM/SIGHUP handlers; returns their remover. */
	install(): () => void {
		const handler = (signal: GuardedSignal): void => {
			void this.#onSignal(signal);
		};
		const signals = Object.keys(SIGNAL_EXIT) as GuardedSignal[];
		for (const signal of signals) process.on(signal, handler);
		return () => {
			for (const signal of signals) process.off(signal, handler);
		};
	}

	async #onSignal(signal: GuardedSignal): Promise<void> {
		if (this.#exiting) return;
		if (this.#restarting) return this.#log(`${signal} ignored: the daemon restart was already requested`);
		this.#exiting = true;
		const socketPath = this.#socketPath;
		const note = socketPath === undefined ? "no drain held" : await cancelNote(() => this.#cancel(socketPath));
		this.#log(`${signal}: ${note}; exiting`);
		this.#exit(SIGNAL_EXIT[signal]);
	}
}

/** Typed daemon drain call over the unix socket. */
export function socketDrainCall(socketPath: string): DrainWaitOptions["call"] {
	return async (op) => {
		const response = await callDaemon(socketPath, { op }, 10_000);
		if (!isDrainResponse(response)) throw new Error(`unexpected response: ${JSON.stringify(response)}`);
		return response;
	};
}

/** `JABBU_TEST_DRAIN_POLL_MS=<ms>` under `JABBU_TEST_HOOKS=1`: a test's shorter count poll; none otherwise. */
function testPollMs(env: Record<string, string | undefined>): { pollMs?: number } {
	const ms = env.JABBU_TEST_HOOKS === "1" ? Number(env.JABBU_TEST_DRAIN_POLL_MS) : Number.NaN;
	return Number.isFinite(ms) && ms > 0 ? { pollMs: ms } : {};
}

/** `jabbu-pocket drain`; resolves with the exit code. */
export const drainCommand = command(async (args: string[], homeDir: string) => {
	const { values } = parseArgs({
		args,
		options: { wait: { type: "boolean" }, timeout: { type: "string" }, cancel: { type: "boolean" } },
	});
	if (values.cancel === true && (values.wait === true || values.timeout !== undefined))
		usageError("drain: --cancel cannot be combined with --wait or --timeout");
	const badTimeout = "drain: --timeout must be a non-negative number of minutes, used with --wait";
	const timeoutMin = minutes(values.timeout, DEFAULT_TIMEOUT_MIN, badTimeout);
	if (values.timeout !== undefined && values.wait !== true) usageError(badTimeout);
	const socketPath = join(homeDir, "jabbu.sock");
	const call = socketDrainCall(socketPath);
	const unreachable = (error: unknown): never => fail(`drain: daemon not reachable (${errorMessage(error)})`);
	if (values.wait !== true) {
		const [op, done] =
			values.cancel === true ? (["drain_cancel", "cancelled"] as const) : (["drain", "started"] as const);
		out(`drain ${done} ${countsText(await call(op).catch(unreachable))}`);
		return 0;
	}
	const guard = new DrainSignalGuard({ log: (line) => warn(`drain: ${line}`) });
	guard.drainStarted(socketPath);
	const removeGuard = guard.install();
	const onStarted = (counts: DrainCounts): void => out(`drain started ${countsText(counts)}`);
	const result = await waitForDrain({ call, timeoutMin, ...testPollMs(process.env), onStarted }).finally(removeGuard);
	if (result.ok) {
		out(`drain_done ${countsText(result.counts)}`);
		return 0;
	}
	if (result.reason === "unreachable") return unreachable(result.error);
	fail(
		result.reason === "timeout"
			? `drain: timed out after ${timeoutMin} min, drain cancelled ${countsText(result.counts)}`
			: `drain: cancelled elsewhere ${countsText(result.counts)}`,
	);
});
