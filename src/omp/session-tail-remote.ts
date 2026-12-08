// The remote twins of the session-tail readers (`src/omp/session-tail.ts`): `python3 -` programs run on a
// `dispatchHosts` machine through `src/dispatch/omp-remote-read.ts`, with the path and arguments inside the program
// (base64 JSON on stdin, never an argv word — see `LAST_ASSISTANT_PY`). The host computes and only the match comes
// back: a session jsonl is routinely megabytes, past the transport's stdout cap, so it is never fetched whole.
// Unlike `LAST_ASSISTANT_PY`, the tool-call lookup has no byte cap — a reported call may be old, so it scans to the
// file's start and returns only the one match.

import { type JsonRecord, parseSessionLine, type ToolCallResult } from "./session-tail";
import { isRecord } from "./type-guards";

/** `TAIL_SCAN_CHUNK_BYTES` of `tail-scan.ts`: the step the remote scans take backwards from the end. */
export const TOOL_CALL_CHUNK_BYTES = 256 * 1024;

/**
 * The remote twin of {@link findToolCallResult}, run as `python3 -` with this program on stdin (the `{"path",
 * "toolCallId"}` argument is base64 JSON inside it, never an argv word). Prints one JSON object: `{"result": <the
 * latest toolResult message of that id>, "tool": <the assistant call's name>}` — either null when not found — or
 * `{"error": "..."}`. Only lines that mention the id are parsed, and the file is read backwards from its end, so a
 * result near the end costs one tail window instead of the whole file; an old call costs a full scan, never a fetch.
 */
export const TOOL_CALL_PY = `
import base64, json, os, sys
CHUNK = ${TOOL_CALL_CHUNK_BYTES}
def find(path, tool_call_id):
    with open(path, "rb") as f:
        pos = os.fstat(f.fileno()).st_size
        head = b""
        result = None
        tool = None
        while pos > 0:
            step = min(CHUNK, pos)
            pos -= step
            f.seek(pos)
            parts = (f.read(step) + head).split(b"\\n")
            head = parts.pop(0) if pos > 0 else b""
            for raw in reversed(parts):
                if not raw:
                    continue
                line = raw.decode("utf-8", "replace")
                if tool_call_id not in line:
                    continue
                try:
                    value = json.loads(line)
                except Exception:
                    continue
                message = value.get("message") if isinstance(value, dict) and value.get("type") == "message" else None
                if not isinstance(message, dict):
                    continue
                if message.get("role") == "toolResult" and message.get("toolCallId") == tool_call_id and result is None:
                    result = message
                elif message.get("role") == "assistant" and isinstance(message.get("content"), list) and tool is None:
                    for part in message["content"]:
                        if isinstance(part, dict) and part.get("type") == "toolCall" and part.get("id") == tool_call_id and isinstance(part.get("name"), str):
                            tool = part["name"]
                            break
                if result is not None and tool is not None:
                    break
            if result is not None and tool is not None:
                break
        return {"result": result, "tool": tool}
def main():
    args = json.loads(base64.b64decode(ARGS).decode("utf-8"))
    try:
        out = find(args["path"], args["toolCallId"])
    except Exception as error:
        out = {"error": str(error)}
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
`;

/** The whole `python3 -` program for one session path + tool call id: {@link TOOL_CALL_PY} with its argument, then the call. */
export function toolCallProgram(path: string, toolCallId: string): string {
	const args = Buffer.from(JSON.stringify({ path, toolCallId }), "utf8").toString("base64");
	return `ARGS = "${args}"\n${TOOL_CALL_PY}\nmain()\n`;
}

/** {@link TOOL_CALL_PY} output read back as the same answer the local reader gives; throws on an error or bad output. */
export function parseToolCallOutput(stdout: string): ToolCallResult | undefined {
	const parsed = parseSessionLine(stdout);
	if (parsed === undefined) throw new Error("tool call output is not JSON");
	if (typeof parsed.error === "string") throw new Error(parsed.error);
	if (parsed.result === null || parsed.result === undefined) return undefined;
	if (!isRecord(parsed.result)) throw new Error("tool call output has no result");
	const result: JsonRecord = parsed.result;
	const tool = typeof parsed.tool === "string" ? parsed.tool : undefined;
	const content = Array.isArray(result.content) ? result.content.filter(isRecord) : [];
	return {
		tool: typeof result.toolName === "string" ? result.toolName : (tool ?? "unknown"),
		isError: result.isError === true,
		text: content.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n"),
	};
}

/**
 * The newest session jsonl of a remote session dir, run as `python3 -` with this program on stdin (the `{"dir"}`
 * argument is base64 JSON inside it, never an argv word). Prints `{"path": "<newest .jsonl>"}` — `{"path": null}`
 * when the dir holds none, or is missing (a lane that never started a session) — or `{"error": "..."}`. It mirrors
 * the local twin's guards (`newestSessionFile` in `session-heal.ts`): empty files, non-regular files, hard links,
 * and links out of the dir are skipped, so the remote twin selects the same file the local twin would.
 */
export const NEWEST_SESSION_PY = `
import base64, json, os, stat, sys
def main():
    args = json.loads(base64.b64decode(ARGS).decode("utf-8"))
    try:
        root = os.path.realpath(args["dir"])
        best = None
        best_key = None
        for entry in os.scandir(args["dir"]):
            if not entry.name.endswith(".jsonl"):
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_size == 0 or st.st_nlink > 1:
                continue
            if not os.path.realpath(entry.path).startswith(root + os.sep):
                continue
            key = (st.st_mtime_ns, entry.name)
            if best_key is None or key > best_key:
                best = entry.path
                best_key = key
        out = {"path": best}
    except FileNotFoundError:
        out = {"path": None}
    except Exception as error:
        out = {"error": str(error)}
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
`;

/** The whole `python3 -` program for one session dir: {@link NEWEST_SESSION_PY} with its argument, then the call. */
export function newestSessionProgram(dir: string): string {
	const args = Buffer.from(JSON.stringify({ dir }), "utf8").toString("base64");
	return `ARGS = "${args}"\n${NEWEST_SESSION_PY}\nmain()\n`;
}

/** {@link NEWEST_SESSION_PY} output read back as a path or undefined; throws on an error or bad output. */
export function parseNewestSessionOutput(stdout: string): string | undefined {
	const parsed = parseSessionLine(stdout);
	if (parsed === undefined) throw new Error("newest session output is not JSON");
	if (typeof parsed.error === "string") throw new Error(parsed.error);
	return typeof parsed.path === "string" ? parsed.path : undefined;
}
