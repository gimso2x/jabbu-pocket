// The remote twins of the session-tail readers (`src/omp/session-tail.ts`): `python3 -` programs run on a
// `dispatchHosts` machine through `src/dispatch/omp-remote-read.ts`, with the path and arguments inside the program
// (base64 JSON on stdin, never an argv word — see `LAST_ASSISTANT_PY`). The host computes and only the match comes
// back: a session jsonl is routinely megabytes, past the transport's stdout cap, so it is never fetched whole.
// Unlike `LAST_ASSISTANT_PY`, the tool-call lookup has no byte cap — a reported call may be old, so it scans to the
// file's start and returns only the one match.

import { num, type UsageTotals } from "../turn/usage";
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
 * when the dir holds none, or is missing (a lane that never started a session) — or `{"error": "..."}`. Only a
 * real file of the dir counts (the list program's guard: no symlink, no hard link, real path inside the dir).
 */
export const NEWEST_SESSION_PY = `
import base64, json, os, stat, sys
def guarded(path, root):
    # The list program's guard: a real file of this dir only — no symlink (even one staying inside), no hard link,
    # nothing whose real path leaves the dir. A symlink to another origin's session must never be the newest one.
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
        return False
    return os.path.realpath(path).startswith(root + os.sep)
def main():
    args = json.loads(base64.b64decode(ARGS).decode("utf-8"))
    try:
        root = os.path.realpath(args["dir"])
        entries = [entry for entry in os.scandir(args["dir"]) if entry.name.endswith(".jsonl") and guarded(entry.path, root)]
        if not entries:
            out = {"path": None}
        else:
            newest = max(entries, key=lambda entry: (entry.stat().st_mtime_ns, entry.name))
            out = {"path": newest.path}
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

/**
 * The remote twin of {@link summarizeSessionFiles}, run as `python3 -` with this program on stdin (the argument is
 * base64 JSON inside it, never an argv word). Walks `<dir>` recursively for `.jsonl` files (sorted, so the read
 * order is deterministic) and sums {@link usageOf} records — assistant messages plus `model_usage` records — into
 * one `UsageTotals` object. With `mainFile` set it reads only that file plus its sub-agent transcripts (under
 * `<stem>`, down to `SUB_AGENT_DEPTH`, like `subAgentFiles`); with `mainMode: "model_usage"` the main file counts
 * `model_usage` records, so the main model's compaction/extension calls are not double-counted against the live
 * total. With `from`/`to` set only records whose string `timestamp` parses inside `[from, to]` count, plus records
 * without a parseable timestamp (in the window, like `inWindow`, landing on the `to` day in `byDay`); without them
 * every usage record counts. Only real files of the dir count (the list program's guard: no symlink, no hard link,
 * real path inside the dir); `mainFile` and sub-agent transcripts are guarded the same way.
 * With `timezone` set the same totals are split by ledger day (`byDay`, each record on its own timestamp's day, a
 * timestamp-less record on the `to` day, or today when no `to` is given). Prints one JSON object — the totals plus
 * `byDay` and `mainModelUsage` (`{cost, calls}` of the main file's `model_usage` records, else null) — or
 * `{"error": "..."}` when the dir cannot be walked, the main file is missing, or the zone is unknown.
 */
export const SUMMARIZE_SESSIONS_PY = `
import base64, json, os, stat, sys
from datetime import datetime, timezone as tz_utc
def num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return 0
    if v != v or v == float("inf") or v == float("-inf"):
        return 0
    return v
def parse_ts(s):
    if not isinstance(s, str):
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz_utc.utc)
    return dt.timestamp() * 1000
def guarded(path, root):
    # The list program's guard, shared with NEWEST_SESSION_PY: a real file of this dir only.
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
        return False
    return os.path.realpath(path).startswith(root + os.sep)
def usage_of(rec):
    if not isinstance(rec, dict):
        return None
    t = rec.get("type")
    usage = None
    if t == "message":
        msg = rec.get("message")
        if isinstance(msg, dict) and msg.get("role") == "assistant":
            usage = msg.get("usage")
    elif t == "model_usage":
        usage = rec.get("usage")
    return usage if isinstance(usage, dict) else None
def sub_agent_files(d, depth, root):
    try:
        if depth >= 2 or not stat.S_ISDIR(os.lstat(d).st_mode):
            return []
    except OSError:
        return []
    out = []
    for name in sorted(os.listdir(d)):
        if not name.endswith(".jsonl"):
            continue
        f = os.path.join(d, name)
        if not guarded(f, root):
            continue
        out.append(f)
        nested = f[:-6]
        out.extend(sub_agent_files(nested, depth + 1, root))
    return out
def main():
    args = json.loads(base64.b64decode(ARGS).decode("utf-8"))
    try:
        tz = None
        if args.get("timezone") is not None:
            from zoneinfo import ZoneInfo
            tz = ZoneInfo(args["timezone"])
        base = os.path.realpath(args["dir"])
        main_file = args.get("mainFile")
        main_mode = args.get("mainMode", "all")
        if main_file is not None:
            if not guarded(main_file, base):
                print(json.dumps({"error": "main session file not found: " + main_file}))
                return
            files = [main_file]
            stem = main_file[:-6] if main_file.endswith(".jsonl") else main_file
            files.extend(sub_agent_files(stem, 0, base))
        else:
            files = []
            for root, dirs, names in os.walk(args["dir"]):
                dirs.sort()
                for name in sorted(names):
                    if not name.endswith(".jsonl"):
                        continue
                    path = os.path.join(root, name)
                    if guarded(path, base):
                        files.append(path)
            files.sort()
        frm = args.get("from")
        to = args.get("to")
        totals = {"calls": 0, "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "costTotal": 0, "files": 0, "badLines": 0}
        by_day = {}
        main_model = {"cost": 0, "calls": 0}
        fallback_ms = to if to is not None else int(datetime.now(tz_utc.utc).timestamp() * 1000)
        for path in files:
            try:
                with open(path, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError as error:
                if path == main_file:
                    print(json.dumps({"error": "main session file could not be read: " + str(error)}))
                    return
                continue
            totals["files"] += 1
            is_main = path == main_file
            for line in text.splitlines():
                if line.strip() == "":
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    totals["badLines"] += 1
                    continue
                usage = usage_of(rec)
                if usage is None:
                    continue
                if is_main and main_mode == "model_usage" and not (isinstance(rec, dict) and rec.get("type") == "model_usage"):
                    continue
                ms = parse_ts(rec.get("timestamp") if isinstance(rec, dict) else None)
                if frm is not None and ms is not None and ms < frm:
                    continue
                if to is not None and ms is not None and ms > to:
                    continue
                totals["calls"] += 1
                totals["input"] += num(usage.get("input"))
                totals["output"] += num(usage.get("output"))
                totals["cacheRead"] += num(usage.get("cacheRead"))
                totals["cacheWrite"] += num(usage.get("cacheWrite"))
                cost = usage.get("cost")
                totals["costTotal"] += num(cost.get("total") if isinstance(cost, dict) else None)
                if is_main and main_mode == "model_usage":
                    main_model["cost"] += num(cost.get("total") if isinstance(cost, dict) else None)
                    main_model["calls"] += 1
                if tz is not None:
                    day = datetime.fromtimestamp((ms if ms is not None else fallback_ms) / 1000, tz=tz).strftime("%Y%m%d")
                    bucket = by_day.get(day)
                    if bucket is None:
                        bucket = {"day": day, "cost": 0, "calls": 0}
                        by_day[day] = bucket
                    bucket["cost"] += num(cost.get("total") if isinstance(cost, dict) else None)
                    bucket["calls"] += 1
        out = dict(totals)
        out["byDay"] = [by_day[day] for day in sorted(by_day)]
        out["mainModelUsage"] = main_model if main_file is not None and main_mode == "model_usage" else None
    except Exception as error:
        out = {"error": str(error)}
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
`;

/** What {@link SUMMARIZE_SESSIONS_PY} reads: a session dir, or one main file plus its sub-agent transcripts. */
export interface SummarizeSessionsOptions {
	/** Only records whose string `timestamp` parses inside `[from, to]` count — plus records without a parseable timestamp, which land on the `to` day in `byDay` (ms since epoch, each end optional). */
	from?: number;
	to?: number;
	/** Split the same totals by ledger day in this zone (`byDay`); an unknown zone is a program error. */
	timezone?: string;
	/** One session file: read it plus its sub-agent transcripts instead of walking `dir`. */
	mainFile?: string;
	/** `"model_usage"`: the main file counts only its `model_usage` records (sub-agents still count fully). */
	mainMode?: "all" | "model_usage";
}

/** The whole `python3 -` program for one session dir: {@link SUMMARIZE_SESSIONS_PY} with its argument, then the call. */
export function summarizeSessionsProgram(dir: string, options: SummarizeSessionsOptions = {}): string {
	const args = Buffer.from(JSON.stringify({ dir, ...options }), "utf8").toString("base64");
	return `ARGS = "${args}"\n${SUMMARIZE_SESSIONS_PY}\nmain()\n`;
}

/** One window's totals plus the day split and, for a `model_usage` main file, that file's own model-usage totals. */
export interface RemoteSessionTotals extends UsageTotals {
	byDay: Array<{ day: string; cost: number; calls: number }>;
	mainModelUsage: { cost: number; calls: number } | null;
}

const dayEntry = (value: unknown): { day: string; cost: number; calls: number } | undefined => {
	if (!isRecord(value) || typeof value.day !== "string") return undefined;
	return { day: value.day, cost: num(value.cost), calls: num(value.calls) };
};

/** {@link SUMMARIZE_SESSIONS_PY} output read back as totals; throws on an error or bad output. */
export function parseSummarizeSessionsOutput(stdout: string): RemoteSessionTotals {
	const parsed = parseSessionLine(stdout);
	if (parsed === undefined) throw new Error("summarize sessions output is not JSON");
	if (typeof parsed.error === "string") throw new Error(parsed.error);
	if (!isRecord(parsed)) throw new Error("summarize sessions output is not a JSON object");
	const byDay = Array.isArray(parsed.byDay) ? parsed.byDay.map(dayEntry).filter((entry) => entry !== undefined) : [];
	const mainModelUsage =
		isRecord(parsed.mainModelUsage) && parsed.mainModelUsage !== null
			? { cost: num(parsed.mainModelUsage.cost), calls: num(parsed.mainModelUsage.calls) }
			: null;
	return {
		calls: num(parsed.calls),
		input: num(parsed.input),
		output: num(parsed.output),
		cacheRead: num(parsed.cacheRead),
		cacheWrite: num(parsed.cacheWrite),
		costTotal: num(parsed.costTotal),
		files: num(parsed.files),
		badLines: num(parsed.badLines),
		byDay,
		mainModelUsage,
	};
}
