import { safeStringify } from "./log-stringify";
import { byteLength, type Redactor, truncateUtf8 } from "./redact";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogValue = string | number | boolean | null | undefined | object;
export type LogFields = Record<string, LogValue>;

export interface LogClock {
	now(): number;
}

export interface LoggerOptions {
	sink: (line: string) => void;
	clock: LogClock;
	redact: Redactor;
	/** Byte budget for one serialized line including its trailing newline. Applied after redaction. */
	maxLineBytes?: number;
	/** Levels below this floor are not written (default `info`); `debug` exists for a failing turn. */
	minLevel?: LogLevel;
	/** Ambient fields merged into every line (explicit fields win); a throwing provider contributes nothing. */
	context?: () => LogFields | undefined;
}

export interface Logger {
	debug(event: string, fields?: LogFields): void;
	info(event: string, fields?: LogFields): void;
	warn(event: string, fields?: LogFields): void;
	error(event: string, fields?: LogFields): void;
}
const DEFAULT_MAX_LINE_BYTES = 8192;
const TRUNCATED_SUFFIX = " truncated=1";
const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];
const BARE_VALUE = /^[A-Za-z0-9_.:/@+-]+$/;
const RESERVED_KEYS: Record<string, true> = { ts: true, level: true, event: true };

function formatValue(value: Exclude<LogValue, undefined>): string {
	const text = value === null ? "null" : typeof value === "object" ? safeStringify(value) : String(value);
	return BARE_VALUE.test(text) ? text : JSON.stringify(text);
}
function formatKey(key: string): string {
	const clean = key.replace(/[^A-Za-z0-9_.-]/g, "_") || "_";
	return RESERVED_KEYS[clean] ? `f_${clean}` : clean;
}

/** Parses a level name (`JABBU_LOG_LEVEL`); unknown values read as `undefined` (the default `info` floor). */
export function parseLogLevel(value: string | undefined): LogLevel | undefined {
	return value === "debug" || value === "info" || value === "warn" || value === "error" ? value : undefined;
}
/**
 * One grep-stable line: `ts=<iso> level=<l> event=<e> key=value ...`. Every string value (an object as its JSON) is
 * redacted BEFORE escaping — escaping turns a newline into `\n`, which would split an indexed secret's fragment
 * windows — and the whole line once more after formatting (masking is idempotent).
 */
export function createLogger(options: LoggerOptions): Logger {
	const maxBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
	const masked = (value: Exclude<LogValue, undefined>): Exclude<LogValue, undefined> => {
		if (typeof value === "object" && value !== null) return options.redact(safeStringify(value, options.redact));
		return typeof value === "string" ? options.redact(value) : value;
	};
	const emit = (level: LogLevel, event: string, fields: LogFields = {}): void => {
		if (LEVELS.indexOf(level) < LEVELS.indexOf(options.minLevel ?? "info")) return;
		const ts = new Date(options.clock.now()).toISOString();
		let line: string;
		try {
			let ambient: LogFields = {};
			try {
				ambient = options.context?.() ?? {};
			} catch {
				ambient = {}; // a throwing provider contributes nothing instead of losing the event
			}
			const parts = [`ts=${ts}`, `level=${level}`, `event=${formatValue(masked(event))}`];
			for (const [key, value] of Object.entries({ ...ambient, ...fields }))
				if (value !== undefined) parts.push(`${formatKey(key)}=${formatValue(masked(value))}`);
			line = options.redact(parts.join(" "));
		} catch {
			line = `ts=${ts} level=error event=log_redact_failed`;
		}
		if (byteLength(`${line}\n`) > maxBytes) {
			const room = maxBytes - byteLength(`${TRUNCATED_SUFFIX}\n`);
			line = `${truncateUtf8(line, room)}${TRUNCATED_SUFFIX}`;
		}
		options.sink(line);
	};
	const logger = {} as Logger;
	for (const level of LEVELS) logger[level] = (e, f) => emit(level, e, f);
	return logger;
}
