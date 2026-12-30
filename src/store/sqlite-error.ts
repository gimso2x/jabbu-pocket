/** Coarse storage failure categories shared across store, channel, daemon, and ops callers. */
export type StorageErrorKind = "locked" | "disk_full" | "readonly" | "corrupt" | "io" | "unknown";

// Strict database-corruption phrases checked even when SQLite reports SQLITE_ERROR (e.g. malformed schema).
const STRICT_CORRUPT_PHRASES = [
	"malformed database schema",
	"database disk image is malformed",
	"file is not a database",
];

/**
 * What names each kind: its string codes (`SQLITE_*` with any extended suffix, or a POSIX errno name), SQLite's primary
 * result codes, and the phrases of wrapped or stringified errors. Corrupt precedes disk_full ("disk image is malformed").
 */
const FAILURES: ReadonlyArray<{ kind: StorageErrorKind; codes: string; errnos: number[]; phrases: string[] }> = [
	{
		kind: "corrupt",
		codes: "SQLITE_CORRUPT(?:_[A-Z0-9_]+)?|SQLITE_NOTADB",
		errnos: [11, 26],
		phrases: [...STRICT_CORRUPT_PHRASES, "database corruption"],
	},
	{
		kind: "locked",
		codes: "SQLITE_(?:BUSY|LOCKED)(?:_[A-Z0-9_]+)?",
		errnos: [5, 6],
		phrases: ["database is locked", "database table is locked", "database schema is locked", "database is busy"],
	},
	{
		kind: "disk_full",
		codes: "SQLITE_FULL(?:_[A-Z0-9_]+)?|ENOSPC",
		errnos: [13],
		phrases: ["database or disk is full", "no space left on device", "not enough space", "disk full"],
	},
	{
		kind: "readonly",
		codes: "SQLITE_READONLY(?:_[A-Z0-9_]+)?|EROFS",
		errnos: [8],
		phrases: ["attempt to write a readonly database", "read-only file system", "readonly database"],
	},
	{ kind: "io", codes: "SQLITE_IOERR(?:_[A-Z0-9_]+)?", errnos: [10], phrases: ["disk i/o error"] },
];

/** Classify a known string error code; the permission errnos count only as a code, not inside a message. */
function kindFromCode(code: string): StorageErrorKind | undefined {
	if (code === "EACCES" || code === "EPERM") return "readonly";
	return FAILURES.find(({ codes }) => new RegExp(`^(?:${codes})$`).test(code))?.kind;
}

/** Map SQLite's primary result code (low 8 bits of extended result codes) to a storage category. */
function kindFromSqliteErrno(errno: number): StorageErrorKind | undefined {
	return FAILURES.find(({ errnos }) => errnos.includes(errno & 0xff))?.kind;
}

/** Text fallback for wrapped or stringified SQLite errors. */
function kindFromMessage(message: string): StorageErrorKind | undefined {
	const lower = message.toLowerCase();
	return FAILURES.find(
		({ codes, phrases }) =>
			new RegExp(`\\b(?:${codes})\\b`).test(message) || phrases.some((phrase) => lower.includes(phrase)),
	)?.kind;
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
