// Remote-lane `{ toolCallId }` evidence: the tool-call lookup runs on the lane's host (`readRemoteToolCallResult`),
// because the session jsonl lives there and this machine's fs cannot see it. The verdicts mirror `verifyToolCall`.
// Overlaps open PR #1433: it creates this same file for `{ file }` evidence — whoever merges second keeps both exports.
import { createHash } from "node:crypto";
import type { ToolCallResult } from "../omp/session-tail";
import type { ProgressEvidenceResult } from "./progress-evidence-types";

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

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
