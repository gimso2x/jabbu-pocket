import type { Database } from "bun:sqlite";
import { maskPersonal, redact } from "../redact";
import { oneLine } from "../tasks/docs";
import type { ApprovalStatus, TraceApproval } from "./trace";

/** The columns of `table` (a read-only handle cannot migrate, so an older database may lack newer ones). */
export function columnsOf(db: Database, table: string): Set<string> {
	return new Set(
		db
			.query<{ name: string }, []>(`PRAGMA table_info(${table})`)
			.all()
			.map((column) => column.name),
	);
}

const APPROVAL_SUMMARY_CHARS = 120;

/**
 * The approvals of `originKey` created in `[from, to)`, oldest first. A pending one past its expiry reads `expired`
 * (the same rule as the snapshot's `waitingOnOwner`). A database without the table or its origin/expiry columns has none.
 */
export function readApprovals(
	db: Database,
	originKey: string,
	window: { from: number; to: number },
	now: number,
): TraceApproval[] {
	const columns = columnsOf(db, "approvals");
	if (!columns.has("origin_key") || !columns.has("expires_at")) return [];
	return db
		.query<
			{
				approval_id: string;
				summary: string;
				status: ApprovalStatus;
				created_at: number;
				expires_at: number;
				decided_at: number | null;
			},
			[string, number, number]
		>(
			"SELECT approval_id, summary, status, created_at, expires_at, decided_at FROM approvals WHERE origin_key = ? AND created_at >= ? AND created_at < ? ORDER BY created_at, rowid",
		)
		.all(originKey, window.from, window.to)
		.map((row) => ({
			id: row.approval_id,
			summary: maskPersonal(redact(oneLine(row.summary))).slice(0, APPROVAL_SUMMARY_CHARS),
			status: row.status === "pending" && row.expires_at <= now ? "expired" : row.status,
			createdAt: row.created_at,
			decidedAt: row.decided_at,
		}));
}
