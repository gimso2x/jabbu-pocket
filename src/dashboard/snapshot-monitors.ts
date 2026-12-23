import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { monitorOrigin } from "../core/origin-prefixes";
import { previewLine } from "../core/preview-line";
import { type MonitorRow, type MonitorSql, nextFireOf, toMonitor } from "../monitors/ledger";
import { maskCheckErrorMessage } from "../monitors/monitor-text";
import type { MonitorDeliver, MonitorOverlap } from "../monitors/spec";
import { ERROR_CHARS, message } from "../ops/section";
import { FollowupTimerLedger } from "../store/followup-timers";
import { formatLocal } from "../time";
import type { PeerInstall } from "./peers";
import { rows } from "./read-db";
import type { DashboardConfig } from "./snapshot";
import { maskText } from "./trace-transcript";

interface MonitorStats {
	days: number;
	delivered: number;
	quiet: number;
	failed: number;
	skipped: number;
	/** Median slot-to-settle time (retry waits included) of the delivered and quiet scheduled runs; null without any. */
	medianMs: number | null;
}

/** A file a monitor uses, by name only (never its directory). */
interface MonitorFile {
	kind: "procedure" | "script";
	name: string;
}

/** One monitor event as the list shows its last run. */
interface MonitorRun {
	stage: string;
	at: string;
	slotAt: string;
	/** {@link monitorDurationMs}: slot to settle for an ended event; null while it runs. */
	durationMs: number | null;
	attempts: number;
	manual: boolean;
}

/** One enabled monitor. Of its instruction only {@link MonitorInfo.summary}; event answers and payloads never. */
export interface MonitorInfo {
	/** The detail key (`?item=`, `api/monitor/detail?id=`). */
	id: string;
	name: string;
	kind: string;
	/** When it fires in words (`매일 07:30`, `평일 09:00`, `한 번 · 11-07 09:30`, …); an odd cron stays `cron <expr>`. */
	schedule: string;
	/** A cron's expression and time zone (`30 7 * * * (Europe/Berlin)`); null for other triggers. */
	cron: string | null;
	/** The instruction's first sentence as one masked line of at most `PREVIEW_CHARS` chars. */
	summary: string;
	/** Where the answer goes: `오너 DM`, `로그 채널`, `에스컬레이션 채널` or `채널 <ID>`. */
	destination: string;
	/** Where the copy goes, named like `destination`; null without a copy channel. */
	copyTo: string | null;
	/** null = the default model. */
	model: string | null;
	thinking: string | null;
	deliver: MonitorDeliver;
	overlap: MonitorOverlap;
	/** Its procedure files and the scripts its instruction names, at most {@link MONITOR_FILES}. */
	files: MonitorFile[];
	nextFireAt: string | null;
	lastStage: string | null;
	lastAt: string | null;
	openIncidents: number;
	/** The last {@link MONITOR_RECENT} events, oldest first. */
	recent: Array<{ stage: string; manual: boolean; at: string }>;
	/** The newest event; null before the first. */
	lastRun: MonitorRun | null;
	/** Whether any scheduled (not manual) event exists, beyond {@link recent} too. */
	scheduledRun: boolean;
	/** Its conversation's origin key (`monitor/<id>`), as the turn board lists it; null for a peer install's monitor. */
	originKey: string | null;
	/** The peer install it belongs to (`id` is then `<install>:<id>`, `name` starts with `<install> · `); absent for this install's own. */
	install?: string;
	/** Whether the newest event is still on its way (not in {@link ENDED_STAGES}). */
	running: boolean;
	/** How many of the newest events in a row failed (`failed`, `failed_no_retry`), counted over {@link recent}. */
	failStreak: number;
	/** Masked last check/watch error when present; absent when the last check succeeded. */
	checkError?: { message: string; streak: number; at: string } | null;
	stats: MonitorStats;
}

/** One open owner-thread timer (`followup arm --in/--at/--cron`). Of its wake text only {@link TimerInfo.summary}. */
export interface TimerInfo {
	/** `#<followup id>`, `<install> #<id>` for a peer install's. */
	id: string;
	/** The masked `--label`. */
	label: string;
	/** `한 번 · 01-16 10:00` or the cron in words like a monitor's. */
	schedule: string;
	nextAt: string | null;
	/** The wake text's first line, masked, as a `previewLine`. */
	summary: string;
	/** Occurrences already fired (a cron timer keeps counting). */
	fired: number;
}

const MONITOR_RECENT = 7;
const MONITOR_STATS_DAYS = 30;
const MONITOR_FILES = 4;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토", "일"];
/** Stages after which an event is over (the rest are still on their way). */
const ENDED_STAGES: Record<string, true> = {
	delivered: true,
	no_report: true,
	failed: true,
	failed_no_retry: true,
	skipped: true,
};
/** A script path in an instruction; no backtick, quote or Hangul in the set, so `` `…/x.py`를 `` gives `…/x.py`. */
const SCRIPT_PATH = /[A-Za-z0-9_.~/-]+\.(?:py|sh|ts|js)(?![A-Za-z0-9_])/g;
/** A Korean sentence end: a syllable, then `.`/`?`/`!` before a space or the line end (`README.md 의` is not one). */
const SENTENCE_END = /[가-힣][.?!](?=\s|$)/;

/** Slot to settle (`updated_at − slot_at`, ≥ 0, retry waits included) of an ended event; null while running. */
export function monitorDurationMs(stage: string, slotAt: number, updatedAt: number): number | null {
	return ENDED_STAGES[stage] === true ? Math.max(0, updatedAt - slotAt) : null;
}

/** The middle value (the mean of the two middle ones for an even count), rounded; null for none. */
export function median(values: number[]): number | null {
	const sorted = values.slice().sort((a, b) => a - b);
	const upper = sorted[sorted.length >> 1];
	if (upper === undefined) return null;
	return sorted.length % 2 === 1 ? upper : Math.round(((sorted[(sorted.length >> 1) - 1] ?? upper) + upper) / 2);
}

/** One monitor's ended events slotted since `now − MONITOR_STATS_DAYS`, by outcome. */
function monitorStats(db: Database, monitorId: string, now: number): MonitorStats {
	const stats: MonitorStats = {
		days: MONITOR_STATS_DAYS,
		delivered: 0,
		quiet: 0,
		failed: 0,
		skipped: 0,
		medianMs: null,
	};
	const events = rows<{ stage: string; manual: number; slot_at: number; updated_at: number }>(
		db,
		"SELECT stage, manual, slot_at, updated_at FROM monitor_events WHERE monitor_id = ? AND slot_at >= ?",
		monitorId,
		now - MONITOR_STATS_DAYS * 86_400_000,
	);
	const took: number[] = [];
	for (const event of events) {
		if (event.stage === "failed" || event.stage === "failed_no_retry") stats.failed++;
		else if (event.stage === "skipped") stats.skipped++;
		else if (event.stage === "delivered" || event.stage === "no_report") {
			if (event.stage === "delivered") stats.delivered++;
			else stats.quiet++;
			if (event.manual === 0) took.push(Math.max(0, event.updated_at - event.slot_at));
		}
	}
	stats.medianMs = median(took);
	return stats;
}

/** A cron expression in words, in the monitor's own time zone (named when not the bot's zone); else `cron <expr>`. */
function cronWords(schedule: string, timezone: string, botTimezone: string): string {
	const fields = schedule.trim().split(/\s+/);
	const [minute = "", hour = "", dom, month, dow = ""] = fields;
	const upTo = (field: string, max: number): boolean => /^\d{1,2}$/.test(field) && Number(field) <= max;
	const pad = (field: string): string => field.padStart(2, "0");
	const hours = /^\d{1,2}(?:,\d{1,2})*$/.test(hour) ? hour.split(",").filter((h) => Number(h) <= 23) : [];
	let words: string | undefined;
	if (fields.length === 5 && dom === "*" && month === "*") {
		if (upTo(minute, 59) && hours.length > 0 && hours.length === hour.split(",").length) {
			const time = hours.map((h) => `${pad(h)}:${pad(minute)}`).join("·");
			if (dow === "*") words = `매일 ${time}`;
			else if (dow === "1-5") words = `평일 ${time}`;
			else if (/^[0-7](?:,[0-7])*$/.test(dow))
				words = `매주 ${[...new Set(dow.split(",").map((day) => WEEKDAYS[Number(day)]))].join("·")} ${time}`;
		} else if (hour === "*" && dow === "*") {
			if (upTo(minute, 59)) words = `매시 ${pad(minute)}분`;
			else if (/^\*\/[1-9]\d?$/.test(minute)) words = `${Number(minute.slice(2))}분마다`;
		}
	}
	const label = words ?? `cron ${schedule}`;
	return timezone === botTimezone ? label : `${label} (${timezone})`;
}

function monitorSchedule(trigger: MonitorRow["trigger"], timezone: string): string {
	switch (trigger.kind) {
		case "cron":
			return cronWords(trigger.schedule, trigger.timezone, timezone);
		case "at":
			return `한 번 · ${formatLocal(Date.parse(trigger.at), timezone).slice(5, 16)}`;
		case "script": {
			const every = trigger.intervalMs;
			return `조건 감시 · ${every % 60_000 === 0 ? `${every / 60_000}분` : `${every / 1000}초`}마다`;
		}
		case "unsupported":
			return `지원 안 함 (${trigger.was})`;
	}
}

/** The first sentence ({@link SENTENCE_END}) of the masked instruction's first line, as a `previewLine`. */
function monitorSummary(instruction: string): string {
	const line = maskText(instruction).trim().split("\n")[0] ?? "";
	const end = SENTENCE_END.exec(line);
	return previewLine(end === null ? line : line.slice(0, end.index + 2));
}

/** File names of the procedure files, then of the scripts the instruction names; no directories, no repeats. */
function monitorFiles(row: MonitorRow): MonitorFile[] {
	const files: MonitorFile[] = [];
	const paths: Array<[MonitorFile["kind"], string]> = [
		...row.procedureFiles.map((path): [MonitorFile["kind"], string] => ["procedure", path]),
		...Array.from(row.instruction.matchAll(SCRIPT_PATH), (m): [MonitorFile["kind"], string] => ["script", m[0]]),
	];
	for (const [kind, path] of paths) {
		const name = maskText(path.slice(path.lastIndexOf("/") + 1));
		if (name !== "" && !files.some((file) => file.name === name)) files.push({ kind, name });
	}
	return files.slice(0, MONITOR_FILES);
}

/** A channel as the owner knows it: the DM, the config's Discord log, escalation or alert channel, else its id. */
function channelName(channel: string | null, config: DashboardConfig | undefined): string {
	if (channel === null) return "오너 DM";
	const named = config?.dashboard?.channelNames?.[channel];
	if (named !== undefined && named !== "") return named;
	if (channel === config?.channels?.discord?.logChannelId) return "로그 채널";
	if (channel === config?.channels?.discord?.escalationChannelId) return "에스컬레이션 채널";
	if (channel === config?.channels?.discord?.alertChannelId) return "경보 채널";
	return `채널 ${channel}`;
}

/** An install's enabled monitors with the next fire time; `install` marks a peer's (id, name and origin set apart). */
function monitorInfos(
	handle: Database,
	opts: {
		/** The monitor's own install zone, for the schedule words. */
		timezone: string;
		config: DashboardConfig | undefined;
		iso: (ms: number) => string;
		now: number;
		install?: string;
	},
): Array<{ next: number | null; info: MonitorInfo }> {
	const { timezone, config, iso, install, now } = opts;
	return rows<MonitorSql>(handle, "SELECT * FROM monitors WHERE enabled = 1").map((sql) => {
		const monitor = toMonitor(sql);
		const next = nextFireOf(monitor);
		// Newest first; `recent` turns them around.
		const events = rows<{ stage: string; slot_at: number; updated_at: number; attempts: number; manual: number }>(
			handle,
			"SELECT stage, slot_at, updated_at, attempts, manual FROM monitor_events WHERE monitor_id = ? ORDER BY event_id DESC LIMIT ?",
			monitor.id,
			MONITOR_RECENT,
		);
		const last = events[0];
		const firstNotFailed = events.findIndex((event) => event.stage !== "failed" && event.stage !== "failed_no_retry");
		const incidents = rows<{ n: number }>(
			handle,
			"SELECT COUNT(*) AS n FROM monitor_incidents WHERE monitor_id = ? AND status = 'alerted'",
			monitor.id,
		)[0];
		const { trigger } = monitor;
		const info: MonitorInfo = {
			id: install === undefined ? monitor.id : `${install}:${monitor.id}`,
			name: install === undefined ? maskText(monitor.name) : `${install} · ${maskText(monitor.name)}`,
			kind: trigger.kind,
			schedule: monitorSchedule(trigger, timezone),
			cron: trigger.kind === "cron" ? `${trigger.schedule} (${trigger.timezone})` : null,
			summary: monitorSummary(monitor.instruction),
			destination: channelName(monitor.channel, config),
			copyTo: monitor.copyChannel === null ? null : channelName(monitor.copyChannel, config),
			model: monitor.model,
			thinking: monitor.thinking,
			deliver: monitor.deliver,
			overlap: monitor.overlap,
			files: monitorFiles(monitor),
			nextFireAt: next === null ? null : iso(next),
			lastStage: last?.stage ?? null,
			lastAt: last === undefined ? null : iso(last.updated_at),
			openIncidents: incidents?.n ?? 0,
			recent: events
				.map((event) => ({ stage: event.stage, manual: event.manual === 1, at: iso(event.updated_at) }))
				.reverse(),
			lastRun:
				last === undefined
					? null
					: {
							stage: last.stage,
							at: iso(last.updated_at),
							slotAt: iso(last.slot_at),
							durationMs: monitorDurationMs(last.stage, last.slot_at, last.updated_at),
							attempts: last.attempts,
							manual: last.manual === 1,
						},
			scheduledRun:
				rows<{ n: number }>(
					handle,
					"SELECT EXISTS(SELECT 1 FROM monitor_events WHERE monitor_id = ? AND manual = 0) AS n",
					monitor.id,
				)[0]?.n === 1,
			originKey: install === undefined ? monitorOrigin(monitor.id) : null,
			...(install === undefined ? {} : { install }),
			running: last !== undefined && ENDED_STAGES[last.stage] !== true,
			failStreak: firstNotFailed < 0 ? events.length : firstNotFailed,
			...(monitor.lastCheckError === null
				? {}
				: {
						checkError: {
							// Masked before its own length cut.
							message: maskCheckErrorMessage(maskText(monitor.lastCheckError)),
							streak: monitor.checkErrorStreak,
							at: monitor.lastCheckErrorAt === null ? "" : iso(monitor.lastCheckErrorAt),
						},
					}),
			stats: monitorStats(handle, monitor.id, now),
		};
		return { next, info };
	});
}

/** An install's open timers, next first (the ledger's order); `install` marks a peer's. */
function timerInfos(handle: Database, timezone: string, iso: (ms: number) => string, install?: string): TimerInfo[] {
	return new FollowupTimerLedger(handle).open().map((timer) => ({
		id: install === undefined ? `#${timer.id}` : `${install} #${timer.id}`,
		label: maskText(timer.label),
		schedule:
			timer.cron === null
				? `한 번 · ${timer.dueAt === null ? "-" : formatLocal(timer.dueAt, timezone).slice(5, 16)}`
				: cronWords(timer.cron, timer.zone ?? timezone, timezone),
		nextAt: timer.dueAt === null ? null : iso(timer.dueAt),
		summary: previewLine(maskText(timer.note).trim().split("\n")[0] ?? ""),
		fired: timer.fired,
	}));
}

export function readMonitorsSection(
	handle: Database,
	opts: {
		timezone: string;
		config: DashboardConfig | undefined;
		iso: (ms: number) => string;
		now: number;
		peers?: readonly PeerInstall[];
	},
): { items: MonitorInfo[]; timers?: TimerInfo[]; peerErrors?: Array<{ install: string; error: string }> } {
	const { timezone, config, iso, now, peers } = opts;
	const listed = monitorInfos(handle, { timezone, config, iso, now });
	const timers = timerInfos(handle, timezone, iso);
	const peerErrors: Array<{ install: string; error: string }> = [];
	for (const peer of peers ?? []) {
		// A remote peer's jabbu.db is not on this host's filesystem; its monitors arrive through the ssh peer view.
		if (peer.ssh !== undefined) continue;
		const problems = peer.configError === undefined ? [] : [peer.configError];
		const peerDbPath = join(peer.home, "jabbu.db");
		if (existsSync(peerDbPath)) {
			let peerDb: Database | undefined;
			try {
				peerDb = new Database(peerDbPath, { readonly: true, strict: true });
				listed.push(
					...monitorInfos(peerDb, { timezone: peer.timezone, config: undefined, iso, now, install: peer.name }),
				);
				timers.push(...timerInfos(peerDb, peer.timezone, iso, peer.name));
			} catch (error) {
				problems.push(`db를 읽지 못함: ${message(error)}`);
			} finally {
				peerDb?.close();
			}
		} else problems.push("jabbu.db가 없음");
		if (problems.length > 0)
			peerErrors.push({ install: peer.name, error: cutCodePointSafe(maskText(problems.join("; ")), ERROR_CHARS) });
	}
	// Next to fire first, monitors with no next fire last, then by name.
	listed.sort(
		(a, b) =>
			(a.next ?? Number.POSITIVE_INFINITY) - (b.next ?? Number.POSITIVE_INFINITY) ||
			a.info.name.localeCompare(b.info.name, "ko"),
	);
	const nextOf = (timer: TimerInfo): number =>
		timer.nextAt === null ? Number.POSITIVE_INFINITY : Date.parse(timer.nextAt);
	timers.sort((a, b) => nextOf(a) - nextOf(b));
	return {
		items: listed.map(({ info }) => info),
		...(timers.length === 0 ? {} : { timers }),
		...(peerErrors.length === 0 ? {} : { peerErrors }),
	};
}
