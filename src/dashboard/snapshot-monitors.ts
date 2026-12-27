import type { Database } from "bun:sqlite";
import { attempt } from "../attempt";
import { cutCodePointSafe } from "../channel/text";
import { monitorOrigin } from "../core/origin-prefixes";
import { previewLine } from "../core/preview-line";
import { type MonitorRow, type MonitorSql, nextFireOf, toMonitor } from "../monitors/ledger";
import { maskCheckErrorMessage } from "../monitors/monitor-text";
import type { MonitorDeliver, MonitorOverlap } from "../monitors/spec";
import { defined } from "../omp/type-guards";
import { ERROR_CHARS, message } from "../ops/section";
import { FollowupTimerLedger } from "../store/followup-timers";
import { formatLocal } from "../time";
import type { PeerInstall } from "./peers";
import { peerDb, rows } from "./read-db";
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
	install?: string | undefined;
	/** Whether the newest event is still on its way (not in {@link ENDED_STAGES}). */
	running: boolean;
	/** How many of the newest events in a row failed (`failed`, `failed_no_retry`), counted over {@link recent}. */
	failStreak: number;
	/** Masked last check/watch error when present; absent when the last check succeeded. */
	checkError?: { message: string; streak: number; at: string } | undefined;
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

const isFailed = (stage: string): boolean => stage === "failed" || stage === "failed_no_retry";

/** One monitor's ended events slotted since `now − MONITOR_STATS_DAYS`, by outcome. */
function monitorStats(db: Database, monitorId: string, now: number): MonitorStats {
	const events = rows<{ stage: string; manual: number; slot_at: number; updated_at: number }>(
		db,
		"SELECT stage, manual, slot_at, updated_at FROM monitor_events WHERE monitor_id = ? AND slot_at >= ?",
		monitorId,
		now - MONITOR_STATS_DAYS * 86_400_000,
	);
	const count = (stage: string): number => events.filter((event) => event.stage === stage).length;
	const ran = events.filter(({ stage, manual }) => manual === 0 && (stage === "delivered" || stage === "no_report"));
	return {
		days: MONITOR_STATS_DAYS,
		delivered: count("delivered"),
		quiet: count("no_report"),
		failed: count("failed") + count("failed_no_retry"),
		skipped: count("skipped"),
		medianMs: median(ran.map((event) => Math.max(0, event.updated_at - event.slot_at))),
	};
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
	if (named) return named;
	const discord = config?.channels?.discord;
	if (channel === discord?.logChannelId) return "로그 채널";
	if (channel === discord?.escalationChannelId) return "에스컬레이션 채널";
	return channel === discord?.alertChannelId ? "경보 채널" : `채널 ${channel}`;
}

/** What one install's rows are read with: the bot's own, or a peer's (`install` set: id, name and origin set apart). */
interface InstallView {
	/** The install's own zone, for the schedule words. */
	timezone: string;
	config: DashboardConfig | undefined;
	iso: (ms: number) => string;
	now: number;
	install?: string;
}

type EventRow = { stage: string; slot_at: number; updated_at: number; attempts: number; manual: number };

/** An install's enabled monitors with the next fire time. */
function monitorInfos(handle: Database, view: InstallView): Array<{ next: number | null; info: MonitorInfo }> {
	const { timezone, config, iso, install, now } = view;
	const isoOf = (ms: number | null): string | null => (ms === null ? null : iso(ms));
	const count = (sql: string, id: string): number => rows<{ n: number }>(handle, sql, id)[0]?.n ?? 0;
	return rows<MonitorSql>(handle, "SELECT * FROM monitors WHERE enabled = 1").map((sql) => {
		const monitor = toMonitor(sql);
		const { id, trigger, model, thinking, deliver, overlap, copyChannel } = monitor;
		const next = nextFireOf(monitor);
		const name = maskText(monitor.name);
		// Newest first; `recent` turns them around.
		const events = rows<EventRow>(
			handle,
			"SELECT stage, slot_at, updated_at, attempts, manual FROM monitor_events WHERE monitor_id = ? ORDER BY event_id DESC LIMIT ?",
			id,
			MONITOR_RECENT,
		);
		const last = events[0];
		const firstNotFailed = events.findIndex((event) => !isFailed(event.stage));
		const info = defined<MonitorInfo>({
			id: install === undefined ? id : `${install}:${id}`,
			name: install === undefined ? name : `${install} · ${name}`,
			kind: trigger.kind,
			schedule: monitorSchedule(trigger, timezone),
			cron: trigger.kind === "cron" ? `${trigger.schedule} (${trigger.timezone})` : null,
			summary: monitorSummary(monitor.instruction),
			destination: channelName(monitor.channel, config),
			copyTo: copyChannel === null ? null : channelName(copyChannel, config),
			model,
			thinking,
			deliver,
			overlap,
			files: monitorFiles(monitor),
			nextFireAt: isoOf(next),
			lastStage: last?.stage ?? null,
			lastAt: last === undefined ? null : iso(last.updated_at),
			openIncidents: count(
				"SELECT COUNT(*) AS n FROM monitor_incidents WHERE monitor_id = ? AND status = 'alerted'",
				id,
			),
			recent: events
				.map(({ stage, manual, updated_at }) => ({ stage, manual: manual === 1, at: iso(updated_at) }))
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
				count("SELECT EXISTS(SELECT 1 FROM monitor_events WHERE monitor_id = ? AND manual = 0) AS n", id) === 1,
			originKey: install === undefined ? monitorOrigin(id) : null,
			install,
			running: last !== undefined && ENDED_STAGES[last.stage] !== true,
			failStreak: firstNotFailed < 0 ? events.length : firstNotFailed,
			checkError:
				monitor.lastCheckError === null
					? undefined
					: {
							// Masked before its own length cut.
							message: maskCheckErrorMessage(maskText(monitor.lastCheckError)),
							streak: monitor.checkErrorStreak,
							at: isoOf(monitor.lastCheckErrorAt) ?? "",
						},
			stats: monitorStats(handle, id, now),
		});
		return { next, info };
	});
}

/** An install's open timers, next first (the ledger's order). */
function timerInfos(handle: Database, { timezone, iso, install }: InstallView): TimerInfo[] {
	return new FollowupTimerLedger(handle).open().map(({ id, label, cron, dueAt, zone, note, fired }) => ({
		id: install === undefined ? `#${id}` : `${install} #${id}`,
		label: maskText(label),
		schedule:
			cron === null
				? `한 번 · ${dueAt === null ? "-" : formatLocal(dueAt, timezone).slice(5, 16)}`
				: cronWords(cron, zone ?? timezone, timezone),
		nextAt: dueAt === null ? null : iso(dueAt),
		summary: previewLine(maskText(note).trim().split("\n")[0] ?? ""),
		fired,
	}));
}

export function readMonitorsSection(
	handle: Database,
	{ peers = [], ...own }: InstallView & { peers?: readonly PeerInstall[] | undefined },
): { items: MonitorInfo[]; timers?: TimerInfo[]; peerErrors?: Array<{ install: string; error: string }> } {
	const listed = monitorInfos(handle, own);
	const timers = timerInfos(handle, own);
	const peerErrors: Array<{ install: string; error: string }> = [];
	// A remote peer's jabbu.db is not on this host's filesystem; its monitors arrive through the ssh peer view.
	for (const peer of peers.filter(({ ssh }) => ssh === undefined)) {
		const { name: install, timezone, configError } = peer;
		const readPeer = (): string[] => {
			const db = peerDb(peer);
			if (db === undefined) return ["jabbu.db가 없음"];
			const view: InstallView = { ...own, timezone, config: undefined, install };
			listed.push(...monitorInfos(db, view));
			timers.push(...timerInfos(db, view));
			return [];
		};
		const problems = [
			...(configError === undefined ? [] : [configError]),
			...attempt(readPeer, (error) => [`db를 읽지 못함: ${message(error)}`]),
		];
		if (problems.length > 0)
			peerErrors.push({ install, error: cutCodePointSafe(maskText(problems.join("; ")), ERROR_CHARS) });
	}
	// Next to fire first, monitors with no next fire last, then by name.
	const last = Number.POSITIVE_INFINITY;
	listed.sort((a, b) => (a.next ?? last) - (b.next ?? last) || a.info.name.localeCompare(b.info.name, "ko"));
	const nextOf = ({ nextAt }: TimerInfo): number => (nextAt === null ? last : Date.parse(nextAt));
	timers.sort((a, b) => nextOf(a) - nextOf(b));
	return {
		items: listed.map(({ info }) => info),
		...(timers.length === 0 ? {} : { timers }),
		...(peerErrors.length === 0 ? {} : { peerErrors }),
	};
}
