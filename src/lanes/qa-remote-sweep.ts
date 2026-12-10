import { dispatchEnv, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { redactThenClip } from "../redact";
import { sshCommand } from "../tasks/host";
import type { LaneQaDeps } from "./qa";

/** A QA run never lives this long (its `timeoutMs` caps it): older dirs/refs cannot belong to a running QA. */
const QA_SWEEP_MAX_AGE_MIN = 24 * 60;
const QA_SWEEP_MAX_AGE_S = 24 * 60 * 60;
const SWEEP_TIMEOUT_MS = 30_000;

/**
 * Best-effort sweep of stale (>1d) remote-QA dirs and refs on a host before the next QA run. Also collects
 * stale loose `refs/jabbu/base/*` refs (r71 F6): a failed base-sync cleanup leaves a random temp ref that no
 * later sync reuses, and the QA run's remote repo is the host checkout those refs were pushed to. A base ref
 * younger than the cutoff is kept: a sync's ref lives only minutes, so the cutoff never catches a live one.
 * A ref is aged by its reflog date (`git log -g -1 --format=%ct`), never `%(creatordate)`: that is the target
 * commit's date, so a fresh ref at an old commit would read as stale and be deleted mid-run (r74 F1). A ref with
 * no reflog is never deleted.
 * `refs/jabbu/task/*` and `refs/jabbu/rewrite/*` are deliberately not swept here — live task/land code owns them.
 * The dispatch start calls this too, so task-only hosts (which never run a QA) collect leaked base refs (r73 F3).
 */
export async function sweepStaleRemoteQa(input: {
	sshTarget: string;
	remoteRepo: string;
	hostName: string;
	deps: Pick<LaneQaDeps, "run" | "inheritedEnv" | "log">;
}): Promise<void> {
	const script = [
		'QA_ROOT="$HOME/.jabbu-qa"',
		`REMOTE_REPO=${remoteShellQuote(input.remoteRepo)}; case "$REMOTE_REPO" in "~") REMOTE_REPO="$HOME" ;; "~/"*) REMOTE_REPO="$HOME/\${REMOTE_REPO#~/}" ;; esac`,
		'[ -d "$QA_ROOT" ] || exit 0',
		`find "$QA_ROOT" -mindepth 1 -maxdepth 1 -type d -mmin +${QA_SWEEP_MAX_AGE_MIN} -print0 | while IFS= read -r -d '' dir; do key=$(basename "$dir"); rm -rf "$dir"; git -C "$REMOTE_REPO" update-ref -d "refs/jabbu/qa/$key" 2>/dev/null || true; printf 'SWEPT %s\\n' "$key"; done`,
		"NOW=$(date +%s)",
		`git -C "$REMOTE_REPO" for-each-ref --format='%(refname)' refs/jabbu/qa/ 2>/dev/null | while read -r ref; do key=\${ref#refs/jabbu/qa/}; [ -d "$QA_ROOT/$key" ] && continue; created=$(git -C "$REMOTE_REPO" log -g -1 --format=%ct "$ref" 2>/dev/null || true); [ -n "$created" ] || continue; [ $((NOW - created)) -gt ${QA_SWEEP_MAX_AGE_S} ] || continue; git -C "$REMOTE_REPO" update-ref -d "$ref" 2>/dev/null || true; printf 'SWEPT-REF %s\\n' "$key"; done`,
		`git -C "$REMOTE_REPO" for-each-ref --format='%(refname)' refs/jabbu/base/ 2>/dev/null | while read -r ref; do key=\${ref#refs/jabbu/base/}; created=$(git -C "$REMOTE_REPO" log -g -1 --format=%ct "$ref" 2>/dev/null || true); [ -n "$created" ] || continue; [ $((NOW - created)) -gt ${QA_SWEEP_MAX_AGE_S} ] || continue; git -C "$REMOTE_REPO" update-ref -d "$ref" 2>/dev/null || true; printf 'SWEPT-REF %s\\n' "$key"; done`,
		// A removed worktree's HEAD keeps its commits pinned until prune runs (r73 F2).
		`git -C "$REMOTE_REPO" worktree prune 2>/dev/null || true`,
	].join("\n");
	try {
		const run = input.deps.run ?? realProcessRunner;
		const res = await run(sshCommand(input.sshTarget, ["bash", "-lc", remoteShellQuote(script)]), {
			timeoutMs: SWEEP_TIMEOUT_MS,
			env: dispatchEnv(input.deps.inheritedEnv ?? process.env),
		});
		if (res.code !== 0 || res.timedOut)
			throw new Error(
				`sweep ssh failed: ${redactThenClip(res.stderr?.trim() || res.stdout.trim() || `exit ${res.code ?? "null"}`, 160)}`,
			);
		const swept = (prefix: string): string[] =>
			res.stdout
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith(prefix))
				.map((line) => line.slice(prefix.length));
		const dirs = swept("SWEPT ");
		const refs = swept("SWEPT-REF ");
		if (dirs.length > 0 || refs.length > 0)
			input.deps.log?.info("lane_qa_remote_swept", { host: input.hostName, dirs, refs });
	} catch (error) {
		input.deps.log?.warn("lane_qa_remote_sweep_failed", {
			host: input.hostName,
			error: String(error).slice(0, 200),
		});
	}
}
