/** Coarse storage failure categories shared across store, channel, daemon, and ops callers. */
export type StorageErrorKind = "locked" | "disk_full" | "readonly" | "corrupt" | "io" | "unknown";

const CORRUPT_CODES = new Set(["SQLITE_CORRUPT", "SQLITE_NOTADB"]);
const LOCKED_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);
const DISK_FULL_CODES = new Set(["SQLITE_FULL", "ENOSPC"]);
const READONLY_CODES = new Set(["SQLITE_READONLY", "EROFS", "EACCES", "EPERM"]);

// Strict database-corruption phrases checked even when SQLite reports SQLITE_ERROR (e.g. malformed schema).
const STRICT_CORRUPT_PHRASES = [
	"malformed database schema",
	"database disk image is malformed",
	"file is not a database",
] as const;

const CORRUPT_PHRASES = [...STRICT_CORRUPT_PHRASES, "database corruption"] as const;
const LOCKED_PHRASES = [
	"database is locked",
	"database table is locked",
	"database schema is locked",
	"database is busy",
] as const;
const DISK_FULL_PHRASES = [
	"database or disk is full",
	"no space left on device",
	"not enough space",
	"disk full",
] as const;
const READONLY_PHRASES = [
	"attempt to write a readonly database",
	"read-only file system",
	"readonly database",
] as const;

const CORRUPT_CODE_RE = /\bSQLITE_(?:CORRUPT(?:_[A-Z0-9_]+)?|NOTADB)\b/;
const LOCKED_CODE_RE = /\bSQLITE_(?:BUSY|LOCKED)(?:_[A-Z0-9_]+)?\b/;
const DISK_FULL_CODE_RE = /\b(?:SQLITE_FULL(?:_[A-Z0-9_]+)?|ENOSPC)\b/;
const READONLY_CODE_RE = /\b(?:SQLITE_READONLY(?:_[A-Z0-9_]+)?|EROFS)\b/;
const IO_CODE_RE = /\bSQLITE_IOERR(?:_[A-Z0-9_]+)?\b/;

/** Classify a known string error code (`SQLITE_*` or POSIX storage errno name). */
function kindFromCode(code: string): StorageErrorKind | undefined {
	if (CORRUPT_CODES.has(code) || code.startsWith("SQLITE_CORRUPT_")) return "corrupt";
	if (LOCKED_CODES.has(code) || code.startsWith("SQLITE_BUSY_") || code.startsWith("SQLITE_LOCKED_")) return "locked";
	if (DISK_FULL_CODES.has(code) || code.startsWith("SQLITE_FULL_")) return "disk_full";
	if (READONLY_CODES.has(code) || code.startsWith("SQLITE_READONLY_")) return "readonly";
	if (code === "SQLITE_IOERR" || code.startsWith("SQLITE_IOERR_")) return "io";
	return undefined;
}

/** Map SQLite's primary result code (low 8 bits of extended result codes) to a storage category. */
function kindFromSqliteErrno(errno: number): StorageErrorKind | undefined {
	switch (errno & 0xff) {
		case 11: // SQLITE_CORRUPT
		case 26: // SQLITE_NOTADB
			return "corrupt";
		case 5: // SQLITE_BUSY
		case 6: // SQLITE_LOCKED
			return "locked";
		case 13: // SQLITE_FULL
			return "disk_full";
		case 8: // SQLITE_READONLY
			return "readonly";
		case 10: // SQLITE_IOERR
			return "io";
		default:
			return undefined;
	}
}

/** Text fallback for wrapped or stringified SQLite errors; corrupt precedes disk_full ("disk image is malformed"). */
function kindFromMessage(message: string): StorageErrorKind | undefined {
	const lower = message.toLowerCase();
	if (CORRUPT_CODE_RE.test(message) || CORRUPT_PHRASES.some((phrase) => lower.includes(phrase))) return "corrupt";
	if (LOCKED_CODE_RE.test(message) || LOCKED_PHRASES.some((phrase) => lower.includes(phrase))) return "locked";
	if (DISK_FULL_CODE_RE.test(message) || DISK_FULL_PHRASES.some((phrase) => lower.includes(phrase))) return "disk_full";
	if (READONLY_CODE_RE.test(message) || READONLY_PHRASES.some((phrase) => lower.includes(phrase))) return "readonly";
	if (IO_CODE_RE.test(message) || lower.includes("disk i/o error")) return "io";
	return undefined;
}

/** Read `.message` on an Error or plain error-like record for provenance-checked SQLite errors. */
function messageTextOf(value: unknown): string {
	if (value instanceof Error) return value.message;
	if (typeof value === "string") return value;
	if (typeof value === "object" && value !== null && "message" in value && typeof value.message === "string") {
		return value.message;
	}
	return "";
}

/** Classify a single error value; `decided: true` means a SQLite code/errno fixed the verdict (no prose/cause fallback). */
function classifyOnce(value: unknown): { kind: StorageErrorKind; decided: boolean } {
	if (value === null || value === undefined) return { kind: "unknown", decided: false };
	const obj = typeof value === "object" ? (value as { code?: unknown; errno?: unknown }) : undefined;
	const code = typeof obj?.code === "string" ? obj.code : undefined;
	if (code !== undefined) {
		const byCode = kindFromCode(code);
		if (byCode !== undefined) return { kind: byCode, decided: true };
	}
	// Only bun:sqlite's SQLiteError carries SQLite result codes in `.errno` (POSIX EAGAIN is also 11).
	const isSqliteError = value instanceof Error && value.name === "SQLiteError";
	const errno = isSqliteError && typeof obj?.errno === "number" ? obj.errno : undefined;
	if (errno !== undefined) {
		const byErrno = kindFromSqliteErrno(errno);
		if (byErrno !== undefined) return { kind: byErrno, decided: true };
	}
	if (code?.startsWith("SQLITE_") || errno !== undefined) {
		const lower = messageTextOf(value).toLowerCase();
		if (STRICT_CORRUPT_PHRASES.some((phrase) => lower.includes(phrase))) return { kind: "corrupt", decided: true };
		return { kind: "unknown", decided: true };
	}
	const message = value instanceof Error ? value.message : typeof value === "string" ? value : "";
	if (message === "") return { kind: "unknown", decided: false };
	const byMessage = kindFromMessage(message);
	return byMessage === undefined ? { kind: "unknown", decided: false } : { kind: byMessage, decided: true };
}

/** Classify a SQLite or filesystem storage error into a coarse bucket, walking up to two `.cause` hops when undecided. */
export function classifyStorageError(error: unknown): StorageErrorKind {
	let current: unknown = error;
	const seen = new Set<unknown>();
	for (let depth = 0; depth < 3 && current !== null && current !== undefined && !seen.has(current); depth++) {
		seen.add(current);
		const { kind, decided } = classifyOnce(current);
		if (decided || kind !== "unknown") return kind;
		current = current instanceof Error ? current.cause : undefined;
	}
	return "unknown";
}

/** Whether a storage error is transient enough to defer/hold instead of consuming a definitive failure attempt. */
export function isTransientStorageError(error: unknown): boolean {
	const kind = classifyStorageError(error);
	return kind === "locked" || kind === "disk_full" || kind === "io";
}

/** Format `ledger_unreadable` gate details with the classified storage kind and single-line truncated error text. */
export function formatLedgerErrorDetail(error: unknown, maxErrorChars = 120): string {
	const kind = classifyStorageError(error);
	const reason = error instanceof Error ? error.message : String(error);
	return `kind=${kind} error=${reason.replace(/\s+/g, " ").slice(0, maxErrorChars)}`;
}
