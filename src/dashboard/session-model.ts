/*
 * The model and thinking level an origin's omp session runs with, read from its session jsonl for the turn board's
 * chip. Display only: any failure is `undefined`, never a throw.
 */
import { existsSync } from "node:fs";
import { attempt } from "../attempt";
import { rec, str } from "../omp/type-guards";
import { type ChunkReader, fileCache, readChunk, TAIL_BYTES, tailLines } from "./file-tail";
import { type SessionDirScan, scanSessionDir } from "./session-dir-scan";

export { type ChunkReader, TAIL_BYTES } from "./file-tail";

/** What the chip shows; `fallback` only when the last seen `model_change` says omp resolved a fallback model. */
export interface SessionModel {
	model: string;
	thinking: string | null;
	fallback: boolean;
}

/** The `origins` columns the reader needs. */
export interface SessionModelOrigin {
	sessionDir: string;
	sessionFile: string | null;
	/** The origin's own model / thinking settings (null = none). */
	model: string | null;
	thinking: string | null;
}

/** Bytes read from the start of a large session file (the first `model_change`/`thinking_level_change`). */
export const HEAD_BYTES = 64 * 1024;

interface Seen {
	modelChange?: { model: string | null; fallback: boolean };
	thinking?: string | null;
	assistant?: string;
}

/** Folds the complete `lines` into `seen`, later lines overriding earlier ones; unparseable lines are skipped. */
function scan(lines: string[], seen: Seen): void {
	for (const line of lines) {
		const parse = (): unknown => JSON.parse(line);
		const record = rec(attempt(parse, () => undefined));
		if (record.type === "model_change") {
			seen.modelChange = { model: str(record.model) || null, fallback: record.resolvedModelIsFallback === true };
		} else if (record.type === "thinking_level_change") {
			seen.thinking = str(record.thinkingLevel) ?? null;
		} else if (record.type === "message") {
			const { role, ...message } = rec(record.message);
			const [provider, model] = [str(message.provider), str(message.model)];
			if (role === "assistant" && provider !== undefined && model)
				seen.assistant = provider === "" ? model : `${provider}/${model}`;
		}
	}
}

/**
 * The session file of an origin: `session_file` when it exists, else the newest `*.jsonl` directly in its current
 * `session_dir` (sub-agent directories are not looked into). A caller that already scanned the directory passes `scanned`.
 */
export function sessionFileOf(
	origin: Pick<SessionModelOrigin, "sessionFile" | "sessionDir">,
	scanned?: SessionDirScan,
): string | undefined {
	if (origin.sessionFile !== null && existsSync(origin.sessionFile)) return origin.sessionFile;
	return (scanned ?? scanSessionDir(origin.sessionDir)).newest;
}

/** Model and thinking of one session file of `size` bytes; `undefined` when it names no model. */
function readSessionModel(
	file: string,
	size: number,
	origin: SessionModelOrigin,
	read: ChunkReader,
): SessionModel | undefined {
	const seen: Seen = {};
	if (size > TAIL_BYTES) scan(read(file, 0, HEAD_BYTES).split("\n"), seen);
	scan(tailLines(file, size, read), seen);
	const fallback = seen.modelChange?.fallback === true;
	// Model/thinking changes in the unread middle are covered by the origin's own settings, unless on a fallback.
	const own = fallback ? { model: null, thinking: null } : origin;
	const model = own.model ?? seen.assistant ?? seen.modelChange?.model ?? null;
	return model === null ? undefined : { model, thinking: own.thinking ?? seen.thinking ?? null, fallback };
}

/**
 * A reader of origins' session models that reads a session file again only when its (path, size, mtime) changed.
 * Never throws: a missing file or directory, or an unreadable one, is `undefined`.
 */
export function createSessionModelReader(
	read: ChunkReader = readChunk,
): (origin: SessionModelOrigin) => SessionModel | undefined {
	const cache = fileCache<SessionModel | undefined>();
	return (origin) =>
		attempt(
			() => {
				const file = sessionFileOf(origin);
				if (file === undefined) return undefined;
				const settings = `${origin.model ?? ""}\n${origin.thinking ?? ""}`;
				return cache.get(file, (size) => readSessionModel(file, size, origin, read), settings);
			},
			() => undefined,
		);
}
