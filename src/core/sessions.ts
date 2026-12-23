import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { parseSessionLine } from "../omp/session-tail";
import { redact } from "../redact";
import { userInputText } from "./turn-entry";
import { CURRENT_REQUEST_MARKER } from "./types";

/** One omp session file of an origin, as listed by `/resume-jabbu`. */
export interface SavedSession {
	/** Absolute path of the `.jsonl` file. */
	file: string;
	/** omp session id (from the `session` header line); the file name when the header is unreadable. */
	id: string;
	/** Epoch directory (`e<N>`) the file lives in. */
	epochDir: string;
	modifiedAt: number;
	/** First owner request with text, shortened; `""` when the session has none yet. */
	preview: string;
}

const HEAD_BYTES = 64 * 1024;
const PREVIEW_CHARS = 60;

/** The first 64 KiB of a session file, as text (the head `describeSessionHead` reads). */
export function readSessionHead(file: string): string {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(HEAD_BYTES);
		const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: unknown) =>
			typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part
				? String(part.text ?? "")
				: "",
		)
		.join("");
}

/** The owner's request of a turn prompt that carries context blocks (`composeTurnPrompt`); the text as is without blocks. */
function requestOf(prompt: string): string {
	const marker = `\n\n${CURRENT_REQUEST_MARKER}\n`;
	const at = prompt.lastIndexOf(marker);
	return at === -1 ? prompt : prompt.slice(at + marker.length);
}

/** Session id and first owner request with text from the first 64 KiB of a session file (complete lines only). */
export function describeSessionHead(head: string): { id: string | undefined; preview: string } {
	let id: string | undefined;
	let preview = "";
	const lines = head.split("\n");
	lines.pop(); // possibly cut off
	for (const line of lines) {
		const record = parseSessionLine(line);
		if (record === undefined || !("type" in record)) continue;
		if (record.type === "session" && "id" in record && typeof record.id === "string") id = record.id;
		// Masked before the cut below: a secret cut in half no longer matches and its head would stay readable.
		preview = redact(requestOf(userInputText(record, (message) => textOf(message.content)) ?? ""))
			.replace(/\s+/g, " ")
			.trim();
		if (preview !== "") break;
	}
	if (preview.length > PREVIEW_CHARS) preview = `${preview.slice(0, PREVIEW_CHARS)}…`;
	return { id, preview };
}

/** Every session file under `<originDir>/e<N>/`, newest first. A file or epoch dir that fails mid-scan (vanished, unreadable) is skipped, never a throw: one bad entry must not hide the rest. */
export function listSavedSessions(originDir: string): SavedSession[] {
	if (!existsSync(originDir)) return [];
	const root = realpathSync(originDir);
	const sessions: SavedSession[] = [];
	for (const epochDir of readdirSync(originDir)) {
		if (!/^e\d+$/.test(epochDir)) continue;
		const dir = join(originDir, epochDir);
		let names: string[];
		try {
			if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(dir, name);
			// Only a regular file of this origin: a FIFO would block the open, a directory or dangling link would throw,
			// and a link out of the origin's root, or a hard link (realpath cannot tell), would list another origin's session.
			try {
				const stat = statSync(file, { throwIfNoEntry: false });
				if (stat?.isFile() !== true || stat.nlink > 1) continue;
				if (!realpathSync(file).startsWith(`${root}${sep}`)) continue;
				const { id, preview } = describeSessionHead(readSessionHead(file));
				sessions.push({
					file,
					id: id ?? name.slice(0, -".jsonl".length),
					epochDir,
					modifiedAt: stat.mtimeMs,
					preview,
				});
			} catch {
				// Unreadable or vanished mid-scan: skip this file.
			}
		}
	}
	return sessions.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/** The resume pointer an agy origin keeps in its epoch directory instead of an omp `.jsonl` (`agy-driver.ts`). */
const AGY_POINTER = "agy-conversation.json";

/** True when the epoch directory holds no session (an omp `.jsonl` or the agy pointer) yet: the next child open creates the origin's first one. */
export function epochDirIsFresh(sessionDir: string): boolean {
	if (!existsSync(sessionDir)) return true;
	return !readdirSync(sessionDir).some((name) => name.endsWith(".jsonl") || name === AGY_POINTER);
}

/**
 * `/resume-jabbu-pocket <arg>`: a 1-based index into `sessions` (when in range), else a unique session-id prefix of at least 4
 * characters (ids can start with digits).
 */
export function pickSession(sessions: readonly SavedSession[], arg: string): SavedSession | undefined {
	if (/^\d+$/.test(arg)) {
		const indexed = sessions[Number(arg) - 1];
		if (indexed) return indexed;
	}
	if (arg.length < 4) return undefined;
	const matches = sessions.filter((session) => session.id.startsWith(arg));
	return matches.length === 1 ? matches[0] : undefined;
}
