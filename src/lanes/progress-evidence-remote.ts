// Remote-lane file evidence: a `{ file }` report against the lane's worktree on its host, read through the lane's
// host ops (`hostOpsFor` of its host) instead of this machine's fs. The local twin (`verifyProgressEvidence`) cannot
// see a host path at all — its `realpath` fails — so a remote lane's milestone files were always refused.
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { type JsonRecord, messageOf, parseSessionLine, type ToolCallResult } from "../omp/session-tail";
import { isRecord } from "../omp/type-guards";
import type { TaskHostOps } from "../tasks/host";
import { MAX_EVIDENCE_FILE_BYTES } from "./manager-constants";
import type { ProgressEvidenceResult } from "./progress-evidence-types";

/** The host reads a lane's file evidence needs: the lane's host ops. */
export type ProgressEvidenceReader = Pick<TaskHostOps, "readBytes" | "statFiles">;

/**
 * The finished tool call `toolCallId` of a remote lane's session file, read through its host ops: the session file
 * lives on the host (`openFile` reports the host path), so the local `findToolCallResult` would throw ENOENT on it.
 * Throws with the refusal reason when the file cannot be read (missing, too large for the remote read, unreachable
 * host) — the caller reports it like the local read failure. A session past the remote read's 64 KiB cap refuses
 * here until a bounded tail-read primitive lands (open #1453/#1459/#1460).
 */
export async function findRemoteToolCallResult(
	sessionFile: string,
	toolCallId: string,
	reader: ProgressEvidenceReader,
): Promise<ToolCallResult | undefined> {
	const read = await reader.readBytes(sessionFile);
	if (!read.ok) throw new Error(`the lane session could not be read: ${read.error}`);
	if (read.value === undefined) throw new Error("the lane session could not be read: the session file does not exist");
	return toolCallResultInText(new TextDecoder().decode(read.value), toolCallId);
}

/**
 * The finished tool call `toolCallId` among session text lines, newest first — the text twin of `findToolCallResult`
 * (which reads a local file backwards): the last result wins, the tool name comes from the result else the last call.
 * Kept here, not shared with the file reader, because that file (`session-tail.ts`) sits on its LOC baseline.
 */
function toolCallResultInText(text: string, toolCallId: string): ToolCallResult | undefined {
	let tool: string | undefined;
	let result: JsonRecord | undefined;
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i] ?? "";
		if (!line.includes(toolCallId)) continue;
		const message = messageOf(parseSessionLine(line));
		if (message === undefined) continue;
		// Newest first: the first match from the end is the last one in file order, so a later (earlier in the
		// file) duplicate must not overwrite it.
		if (message.role === "toolResult" && message.toolCallId === toolCallId && result === undefined) result = message;
		else if (message.role === "assistant" && Array.isArray(message.content) && tool === undefined) {
			const call = message.content.filter(isRecord).find((part) => part.type === "toolCall" && part.id === toolCallId);
			if (typeof call?.name === "string") tool = call.name;
		}
		if (result !== undefined && tool !== undefined) break;
	}
	if (result === undefined) return undefined;
	const content = Array.isArray(result.content) ? result.content.filter(isRecord) : [];
	return {
		tool: typeof result.toolName === "string" ? result.toolName : (tool ?? "unknown"),
		isError: result.isError === true,
		text: content.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n"),
	};
}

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
