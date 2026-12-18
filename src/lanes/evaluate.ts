import type { LaneCheckRequest, LaneCheckResult } from "../lane-meta-deps";
import { redactThenClip } from "../redact";
import { compileCommandGlob, matchDeniedArgv } from "../safety/command-glob";
import type { LaneChecksRun } from "./checker";
import type { LaneHostOps } from "./host";
import {
	CHECK_JOB_TIMEOUT_MS,
	CHECK_TIMEOUT_MS,
	JOB_TIMEOUT_DETAIL,
	parseSignal,
	runSignal,
	type Signal,
	type SignalCheck,
	SignalFileRejected,
} from "./signals";

type ExtraDenyCommands = readonly string[] | (() => readonly string[] | undefined);

const CHECK_CHANGED_WORKTREE =
	"[check:] 명령이 worktree를 변경했습니다(커밋·파일 생성) — 검사는 worktree를 바꾸지 않아야 합니다. 변경을 정리(커밋하거나 지움)한 뒤 다시 알리세요";
const UNCOMMITTED = "미커밋 변경이 있어 check를 미룹니다";
const WORKTREE_MOVED = "판정 도중 worktree가 바뀌었습니다 — 다음 스윕에서 다시 봅니다";

/**
 * Runs the checks at `worktree`'s HEAD; uncommitted changes defer them. `resultsAt(head)` hands back the signal
 * results already known at that HEAD (filled in place as signals run, except inconclusive ones), so the same commit is
 * never checked twice — a timed-out signal is run again.
 * Host failures throw. An aborted `signal` kills the running check and
 * throws before the next one (what ran is then no verdict). `verified` skips the start HEAD read.
 */
export async function runWorktreeChecks(
	ops: LaneHostOps,
	worktree: string,
	resultsAt: (head: string) => Map<string, SignalCheck>,
	requests: readonly LaneCheckRequest[],
	signal?: AbortSignal,
	verified?: { sha: string; clean: boolean },
	extraDenyCommands?: ExtraDenyCommands,
): Promise<LaneChecksRun> {
	const startedAt = Date.now();
	const head = verified ?? (await ops.headOf(worktree));
	if (!head.clean) return { deferred: UNCOMMITTED, head: head.sha };
	const known = resultsAt(head.sha);
	const denyRaw = typeof extraDenyCommands === "function" ? extraDenyCommands() : extraDenyCommands;
	const denyGlobs = (denyRaw ?? [])
		.map((pattern) => compileCommandGlob(pattern))
		.filter((glob): glob is NonNullable<typeof glob> => glob !== null);
	const denied = (rawSignal: string): SignalCheck | undefined => {
		if (denyGlobs.length === 0) return undefined;
		let parsed: Signal;
		try {
			parsed = parseSignal(rawSignal);
		} catch {
			return undefined;
		}
		if (parsed.kind !== "command") return undefined;
		const hit = denyGlobs.find((glob) => matchDeniedArgv(glob, parsed.argv));
		if (hit === undefined) return undefined;
		return {
			signal: rawSignal,
			ok: false,
			detail: redactThenClip(`owner_deny: ${hit.pattern} — ${parsed.argv.join(" ")}`, 240),
		};
	};
	const io = {
		runCheck: (argv: string[]) =>
			ops.runCheck({ worktree, argv, timeoutMs: CHECK_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }),
		readBytes: async (path: string) => {
			const read = await ops.readBytes(`${worktree}/${path}`, worktree);
			// A guard refusal (symlink, non-regular, too large, outside the worktree) is the same on every read: a failed check.
			if (!read.ok && read.deterministic === true) throw new SignalFileRejected(redactThenClip(read.error, 240));
			if (!read.ok) throw new Error(`cannot read ${path}: ${read.error}`);
			return read.value;
		},
	};
	const results: LaneCheckResult[] = [];
	const ran: string[] = [];
	// One at a time: two test suites racing in one worktree would judge each other.
	for (const request of requests) {
		const blocked = denied(request.signal);
		let result: SignalCheck | undefined;
		if (blocked !== undefined) {
			known.delete(request.signal);
			result = blocked;
		} else result = known.get(request.signal);
		if (result === undefined && Date.now() - startedAt >= CHECK_JOB_TIMEOUT_MS)
			result = { signal: request.signal, ok: false, detail: JOB_TIMEOUT_DETAIL, inconclusive: true };
		if (result === undefined) {
			signal?.throwIfAborted();
			result = await runSignal(request.signal, io);
			// A killed, timed-out or tool-missing (exit 127) check is not remembered: the next judgement runs it again.
			signal?.throwIfAborted();
			if (!result.inconclusive && !result.toolMissing) {
				known.set(request.signal, result);
				ran.push(request.signal);
			}
		}
		results.push({
			id: request.id,
			signal: request.signal,
			ok: result.ok,
			detail: result.detail,
			...(result.inconclusive ? { inconclusive: true as const } : {}),
			...(result.toolMissing ? { toolMissing: true as const } : {}),
		});
	}
	// A worktree that changed during the run (a commit, a written file) judged a tree that is no longer the claim:
	// its results are not remembered, and the judgement says why instead of blaming the next, "uncommitted" tree.
	const after = await ops.headOf(worktree);
	if (after.sha !== head.sha || !after.clean) {
		for (const text of ran) known.delete(text);
		return { deferred: ran.length === 0 ? WORKTREE_MOVED : CHECK_CHANGED_WORKTREE, head: head.sha };
	}
	return { head: head.sha, results };
}
