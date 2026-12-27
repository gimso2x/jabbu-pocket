// A ledger file that cannot be read: Bun's `bun:sqlite` throws `SQLiteError` on the first query (opening the file
// itself succeeds, even on garbage bytes), so the commands that open the ledger name the file instead of printing
// the raw error class.
export function isUnreadableDatabase(error: unknown): error is Error {
	return error instanceof Error && error.name === "SQLiteError";
}
