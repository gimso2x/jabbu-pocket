import type { Database } from "bun:sqlite";
import { approvalTitle } from "../core/approval-title";
import { redact } from "../redact";
import { originLabel } from "./peer-work";
import { median } from "./snapshot-monitors";
import { rows } from "./turn-board";

export interface ApprovalInfo {
	approvalId: string;
	summary: string;
	createdAt: string;
	expiresAt: string;
	originKey: string | null;
	/** The asking conversation's ref (`<channel>:<thread>`); the Discord thread link is built from it. */
	originThreadRef: string | null;
	/** The summary's first sentence (of its first line), at most 80 characters. */
	title: string;
	/** The card's sections (할 일·이유·영향·되돌릴 수 없는 이유); null for rows without them or with a broken value. */
	detail: { action?: string; why?: string; impact?: string; rollback?: string } | null;
	/** `https://` permalinks of the card and of the asking thread; anything else is null. */
	cardUrl: string | null;
	originUrl: string | null;
	/** Until the card times out (counts as denied); never below 0. */
	remainingMs: number;
	/** `DM`, `채널 <C> 스레드`, `채널 <C> 메인` or the raw origin key. */
	originLabel: string | null;
}

type ApprovalOutcomeStatus = "approved" | "denied" | "expired" | "replied";

/** Columns the pending and recent approval queries share. */
type ApprovalRow = {
	approval_id: string;
	summary: string;
	created_at: number;
	origin_key: string | null;
	origin_thread_ref: string | null;
	detail_json: string | null;
	card_url: string | null;
	origin_url: string | null;
};

/** A settled approval, as the 최근 결정 list shows it; the fields it shares with {@link ApprovalInfo} read the same. */
export interface ApprovalDecision {
	approvalId: string;
	summary: string;
	title: string;
	status: ApprovalOutcomeStatus;
	createdAt: string;
	/** null on a row settled without a time. */
	decidedAt: string | null;
	/** Card up to its settling (`decided_at − created_at`, ≥ 0); null without `decidedAt`. */
	tookMs: number | null;
	originKey: string | null;
	originThreadRef: string | null;
	originLabel: string | null;
	detail: ApprovalInfo["detail"];
	cardUrl: string | null;
	originUrl: string | null;
}

/** Approvals settled in the last {@link APPROVAL_STATS_DAYS} days, by outcome. */
export interface ApprovalStats {
	days: number;
	approved: number;
	denied: number;
	expired: number;
	replied: number;
	/** Median card-to-answer time of the owner's answers (approved, denied, replied); null without any. */
	medianAnswerMs: number | null;
}

/** One `ask` question the deadline answered, as the approvals view lists it. */
export interface AutoChoiceInfo {
	at: string;
	originKey: string | null;
	threadRef: string | null;
	question: string;
	chosen: string;
}

/** `ask` questions the deadline answered in the last {@link AUTO_CHOICE_DAYS} days (newest first, cut to {@link AUTO_CHOICE_LINES}). */
export interface AutoChoices {
	days: number;
	items: AutoChoiceInfo[];
	/** How many occurred in the last 24 hours. */
	last24h: number;
}

const APPROVAL_STATS_DAYS = 7;
const AUTO_CHOICE_DAYS = 7;
const AUTO_CHOICE_LINES = 20;
const APPROVAL_RECENT = 20;

/** The stored card sections, masked again; null when absent, unparsable or empty. */
function approvalDetail(json: string | null): ApprovalInfo["detail"] {
	if (json === null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const fields = new Map<string, unknown>(Object.entries(parsed));
	const detail: NonNullable<ApprovalInfo["detail"]> = {};
	for (const key of ["action", "why", "impact", "rollback"] as const) {
		const value = fields.get(key);
		if (typeof value === "string" && value.trim() !== "") detail[key] = redact(value);
	}
	return Object.keys(detail).length === 0 ? null : detail;
}

/** The approvals settled since `now − APPROVAL_STATS_DAYS` (by `decided_at`, else `created_at`), by outcome. */
function approvalStats(db: Database, now: number): ApprovalStats {
	const settled = rows<{ status: ApprovalOutcomeStatus; created_at: number; decided_at: number | null }>(
		db,
		"SELECT status, created_at, decided_at FROM approvals WHERE status != 'pending' AND COALESCE(decided_at, created_at) >= ?",
		now - APPROVAL_STATS_DAYS * 86_400_000,
	);
	const stats: ApprovalStats = {
		days: APPROVAL_STATS_DAYS,
		approved: 0,
		denied: 0,
		expired: 0,
		replied: 0,
		medianAnswerMs: null,
	};
	const answers: number[] = [];
	for (const row of settled) {
		stats[row.status]++;
		if (row.status !== "expired" && row.decided_at !== null) answers.push(Math.max(0, row.decided_at - row.created_at));
	}
	stats.medianAnswerMs = median(answers);
	return stats;
}

export function readApprovalsSection(
	handle: Database,
	opts: {
		now: number;
		iso: (ms: number) => string;
		channelNames?: Record<string, string>;
	},
): { items: ApprovalInfo[]; recent: ApprovalDecision[]; stats: ApprovalStats } {
	const { now, iso, channelNames } = opts;
	// A daemon still on the old code has not added the dashboard columns yet: read them as NULL.
	const present = new Set(rows<{ name: string }>(handle, "PRAGMA table_info(approvals)").map((c) => c.name));
	const optional = ["detail_json", "card_url", "origin_url"]
		.map((c) => (present.has(c) ? c : `NULL AS ${c}`))
		.join(", ");
	return {
		items: rows<ApprovalRow & { expires_at: number }>(
			handle,
			`SELECT approval_id, summary, created_at, expires_at, origin_key, origin_thread_ref, ${optional} FROM approvals WHERE status = 'pending' ORDER BY created_at`,
		).map((r): ApprovalInfo => {
			const summary = redact(r.summary);
			return {
				approvalId: r.approval_id,
				summary,
				createdAt: iso(r.created_at),
				expiresAt: iso(r.expires_at),
				originKey: r.origin_key,
				originThreadRef: r.origin_thread_ref,
				title: approvalTitle(summary),
				detail: approvalDetail(r.detail_json),
				cardUrl: r.card_url?.startsWith("https://") ? r.card_url : null,
				originUrl: r.origin_url?.startsWith("https://") ? r.origin_url : null,
				remainingMs: Math.max(0, r.expires_at - now),
				originLabel: originLabel(r.origin_key, channelNames),
			};
		}),
		recent: rows<ApprovalRow & { status: ApprovalOutcomeStatus; decided_at: number | null }>(
			handle,
			`SELECT approval_id, summary, status, created_at, decided_at, origin_key, origin_thread_ref, ${optional} FROM approvals
			WHERE status != 'pending' ORDER BY COALESCE(decided_at, created_at) DESC, created_at DESC LIMIT ?`,
			APPROVAL_RECENT,
		).map((r): ApprovalDecision => {
			const summary = redact(r.summary);
			return {
				approvalId: r.approval_id,
				summary,
				title: approvalTitle(summary),
				status: r.status,
				createdAt: iso(r.created_at),
				decidedAt: r.decided_at === null ? null : iso(r.decided_at),
				tookMs: r.decided_at === null ? null : Math.max(0, r.decided_at - r.created_at),
				originKey: r.origin_key,
				originThreadRef: r.origin_thread_ref,
				originLabel: originLabel(r.origin_key, channelNames),
				detail: approvalDetail(r.detail_json),
				cardUrl: r.card_url?.startsWith("https://") ? r.card_url : null,
				originUrl: r.origin_url?.startsWith("https://") ? r.origin_url : null,
			};
		}),
		stats: approvalStats(handle, now),
	};
}

export function readAutoChoicesSection(
	handle: Database,
	opts: { now: number; iso: (ms: number) => string },
): AutoChoices {
	const { now, iso } = opts;
	// A daemon still on the old code has not created the table yet: nothing was recorded.
	const present = rows<{ name: string }>(handle, "SELECT name FROM sqlite_master WHERE name = 'auto_choices'");
	if (present.length === 0) return { days: AUTO_CHOICE_DAYS, items: [], last24h: 0 };
	const items = rows<{
		created_at: number;
		origin_key: string | null;
		thread_ref: string | null;
		question: string;
		chosen: string;
	}>(
		handle,
		"SELECT created_at, origin_key, thread_ref, question, chosen FROM auto_choices WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?",
		now - AUTO_CHOICE_DAYS * 86_400_000,
		AUTO_CHOICE_LINES,
	).map(
		(r): AutoChoiceInfo => ({
			at: iso(r.created_at),
			originKey: r.origin_key,
			threadRef: r.thread_ref,
			question: redact(r.question),
			chosen: redact(r.chosen),
		}),
	);
	const [{ n = 0 } = {}] = rows<{ n: number }>(
		handle,
		"SELECT COUNT(*) AS n FROM auto_choices WHERE created_at >= ?",
		now - 86_400_000,
	);
	return { days: AUTO_CHOICE_DAYS, items, last24h: n };
}
