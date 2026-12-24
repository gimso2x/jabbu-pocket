import type { RunProcessResult } from "../omp/process-runner-types";

/** ssh's own exit code: the connection, or whatever ran on the far side when it was lost. */
const SSH_FAILURE = 255;
/** How the process runner answers when ssh itself could not be started. */
const SPAWN_FAILED = "spawn failed: ";
/** What ssh says only before it has run the remote command. The same list as `simple-remote.ts` keeps. */
const PRE_SHELL_FAILURES: readonly RegExp[] = [
	/^ssh: connect to host .+ port \d+: /,
	/^ssh: Could not resolve hostname /,
	/^\S+@\S+: Permission denied \([^)]*\)\./,
	/^Host key verification failed\./,
	/^kex_exchange_identification: /,
	/^Unable to negotiate with /,
	/^Connection timed out during banner exchange/,
	/^Received disconnect from .+Too many authentication failures/,
];
/** The line ssh adds after one of the above; it is not itself the reason. */
const TRAILING_DISCONNECT =
	/^(?:Connection (?:closed|reset) by .+ port \d+|Connection to .+ port \d+ timed out|Disconnected from .+)$/;

function failedBeforeShell(stderr: string): boolean {
	const last = stderr
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line !== "" && !TRAILING_DISCONNECT.test(line))
		.at(-1);
	return last !== undefined && PRE_SHELL_FAILURES.some((pattern) => pattern.test(last));
}

/**
 * Whether a failed ssh call may still have run its script on the host: it timed out, or the connection dropped with
 * nothing proving it dropped before the remote shell. An exit code of the script itself is an answer, not a loss.
 */
export function mayHaveRun(result: RunProcessResult): boolean {
	if (result.timedOut) return true;
	if (result.code === null) return !result.stdout.startsWith(SPAWN_FAILED);
	return result.code === SSH_FAILURE && !failedBeforeShell(result.stderr ?? "");
}

/**
 * An instruction whose arrival is unknown (`start`, `followup`), or one not sent because an earlier one to that name
 * still is (`held`). Thrown, not returned: neither "failed" nor "delivered" is true.
 */
export class UnconfirmedWorkerError extends Error {
	readonly kind: "start" | "followup" | "held";

	constructor(kind: UnconfirmedWorkerError["kind"], message: string) {
		super(message);
		this.name = "UnconfirmedWorkerError";
		this.kind = kind;
	}
}

/** The prompt file a lost follow-up was to queue; none for a start, whose worker directory existing says enough. */
type LostInstruction = { promptFile?: string };

/** Workers (ssh target and name) whose last instruction is unconfirmed. In memory: a daemon restart forgets them. */
const unconfirmed = new Map<string, LostInstruction>();

const keyOf = (sshTarget: string, agent: string): string => `${sshTarget} ${agent}`;

/** Marks the worker and returns the error to throw. */
export function unconfirmedWorker(
	kind: "start" | "followup",
	sshTarget: string,
	agent: string,
	reason: string,
	lost: LostInstruction = {},
): UnconfirmedWorkerError {
	unconfirmed.set(keyOf(sshTarget, agent), lost);
	return new UnconfirmedWorkerError(kind, reason);
}

/** Refuses another instruction to a worker nobody has looked at since its last one went unconfirmed. */
export function refuseUnconfirmed(sshTarget: string, agent: string): void {
	if (unconfirmed.has(keyOf(sshTarget, agent)))
		throw new UnconfirmedWorkerError("held", "an earlier instruction is unconfirmed");
}

/** The worker's lost instruction, for a read to say what became of it. */
export function lostInstruction(sshTarget: string, agent: string): LostInstruction | undefined {
	return unconfirmed.get(keyOf(sshTarget, agent));
}

/** A read told what became of the lost instruction (or that there is no such worker): the caller decides from here. */
export function workerSeen(sshTarget: string, agent: string): void {
	unconfirmed.delete(keyOf(sshTarget, agent));
}

/** What a read says about the lost instruction, ahead of the worker's last output. */
export function lostInstructionLine(arrived: boolean, running: boolean, queued: number): string {
	if (!arrived) return "(확인되지 않았던 지시는 그쪽에 닿지 않았습니다. 다시 보내도 됩니다. 아래는 그 전의 출력입니다)";
	const state = running
		? "실행 중입니다. 아래는 그 전의 출력일 수 있습니다"
		: queued > 0
			? `실행되지 않고 대기 중입니다(대기 지시 ${queued}개). 새 지시를 보내면 이어서 함께 실행됩니다`
			: "실행이 끝났습니다";
	return `(확인되지 않았던 지시는 그쪽에 닿았고 ${state}. 다시 보내지 마세요)`;
}
