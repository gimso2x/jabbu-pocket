// Remote-lane evidence: the host-side reads `verifyProgressEvidence` cannot do locally —
// `{ file }` against the lane's worktree on its host, `{ toolCallId }` against the session jsonl there.
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ToolCallResult } from "../omp/session-tail";
import type { TaskHostOps } from "../tasks/host";
import { MAX_EVIDENCE_FILE_BYTES } from "./manager-constants";
import type { ProgressEvidenceResult } from "./progress-evidence-types";

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The host reads a lane's file evidence needs: the lane's host ops. */
export type ProgressEvidenceReader = Pick<TaskHostOps, "readBytes" | "statFiles">;

/**
 * Verifies a `{ file }` evidence report against a worktree on its host: the file must stay inside the worktree
 * (textual check — a host path has no local `realpath`), be under the size cap, and hash to the recorded content.
 * The read itself refuses a symlink and anything but a regular file (`REMOTE_READ_PROGRAM`, `O_NOFOLLOW`), like the
 * local read; a symlinked directory on the way is not detected — the same gap `preserveHostEvidence` already has.
 * A file past the remote read's own cap comes back as "too large to read": milestone files past it cannot be hashed
 * from here. Never throws: a bad path or an unreachable host is a reason, like the local twin.
 */
export async function verifyRemoteFileEvidence(
	worktree: string,
	file: string,
	reader: ProgressEvidenceReader,
): Promise<ProgressEvidenceResult> {
	const path = isAbsolute(file) ? file : join(worktree, file);
	const rel = relative(worktree, path);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
		return { ok: false, reason: `evidence.file is outside the lane worktree: ${file}` };
	try {
		const stats = await reader.statFiles?.([path]);
		const size = stats?.ok === true ? stats.value?.[0]?.size : undefined;
		if (size !== undefined && size > MAX_EVIDENCE_FILE_BYTES)
			return {
				ok: false,
				reason: `evidence.file is too large: ${file} (${size} bytes, max ${MAX_EVIDENCE_FILE_BYTES})`,
			};
		const read = await reader.readBytes(path, worktree);
		if (!read.ok) return { ok: false, reason: `evidence.file could not be read: ${read.error}` };
		if (read.value === undefined) return { ok: false, reason: `evidence.file does not exist: ${file}` };
		if (read.value.length > MAX_EVIDENCE_FILE_BYTES)
			return {
				ok: false,
				reason: `evidence.file is too large: ${file} (${read.value.length} bytes, max ${MAX_EVIDENCE_FILE_BYTES})`,
			};
		return { ok: true, value: { file: rel, sha256: createHash("sha256").update(read.value).digest("hex") } };
	} catch (error) {
		return { ok: false, reason: `evidence.file could not be read: ${String(error)}` };
	}
}

/** What a remote lane's tool-call evidence needs: the host-side tool-call lookup, plus session discovery when no driver runs. */
export interface RemoteToolCallReader {
	/** The newest session jsonl of the lane's remote session dir, or undefined when the host holds none. */
	discoverSessionFile?: () => Promise<string | undefined>;
	readToolCallResult(sessionFile: string, toolCallId: string): Promise<ToolCallResult | undefined>;
}

/**
 * Verifies a `{ toolCallId }` report against a session on its host: the newest session file is discovered when none
 * is given, then the host-side lookup decides. Never throws: a missing session, a failed call, a `jabbu_*` call or an
 * unreachable host is a reason, like the local twin.
 */
export async function verifyRemoteToolCall(
	toolCallId: string,
	sessionFile: string | undefined,
	reader: RemoteToolCallReader,
): Promise<ProgressEvidenceResult> {
	let file = sessionFile;
	if (file === undefined) {
		try {
			file = await reader.discoverSessionFile?.();
		} catch (error) {
			return { ok: false, reason: `the lane session could not be read: ${String(error)}` };
		}
	}
	if (file === undefined) return { ok: false, reason: "the lane has no session file to check evidence.toolCallId in" };
	let found: ToolCallResult | undefined;
	try {
		found = await reader.readToolCallResult(file, toolCallId);
	} catch (error) {
		return { ok: false, reason: `the lane session could not be read: ${String(error)}` };
	}
	if (found === undefined) return { ok: false, reason: `no finished tool call ${toolCallId} in the lane session` };
	if (found.isError) return { ok: false, reason: `tool call ${toolCallId} (${found.tool}) failed` };
	if (found.tool.startsWith("jabbu_"))
		return { ok: false, reason: `tool call ${toolCallId} is ${found.tool}: jabbu tools cannot be evidence` };
	return { ok: true, value: { toolCallId, tool: found.tool, sha256: sha256Of(found.text) } };
}
