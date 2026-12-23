// 아침 브리핑 설정(`config.morningBrief`)과 `--since` 기간 문자열 검증기.

import { definedOnly, invalid, recordAt, rejectUnknownKeys } from "./config-validate";
import { CronError, nextFire, parseCron } from "./cron";

/** 기본 발송 시각: 매일 09:00(설정 시간대). */
export const DEFAULT_MORNING_BRIEF_CRON = "0 9 * * *";
/** 기간을 주지 않았을 때 브리핑이 훑는 기간. */
export const DEFAULT_BRIEF_SINCE = "24h";

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `12h`·`30m`·`2d` 형식의 기간(ms). 형식이 틀리거나 0이면 undefined. */
export function parseBriefSince(text: string): number | undefined {
	const match = /^(\d{1,5})([mhd])$/.exec(text.trim());
	if (match === null) return undefined;
	const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
	return ms > 0 ? ms : undefined;
}

/**
 * 정기 브리핑: `cron`은 설정 시간대의 5필드 cron, `since`는 훑는 기간(기본 24h), `channel`은 보낼 Discord 채널 id
 * (없으면 오너 알림 대상). 키가 있으면 켜짐.
 */
export interface MorningBriefConfig {
	cron: string;
	since?: string;
	channel?: string;
}

/** `morningBrief` 블록을 파싱·검증한다. 없으면 undefined(꺼짐). */
export function morningBriefOf(configPath: string, value: unknown): MorningBriefConfig | undefined {
	if (value === undefined) return undefined;
	const record = recordAt(configPath, value, "morningBrief");
	rejectUnknownKeys(configPath, record, "morningBrief", ["cron", "since", "channel"]);
	const cron = record.cron === undefined ? DEFAULT_MORNING_BRIEF_CRON : record.cron;
	if (typeof cron !== "string") invalid(configPath, "morningBrief.cron");
	try {
		parseCron(cron);
	} catch (error) {
		if (error instanceof CronError) invalid(configPath, "morningBrief.cron");
		throw error;
	}
	const since = record.since;
	if (since !== undefined && (typeof since !== "string" || parseBriefSince(since) === undefined)) {
		invalid(configPath, "morningBrief.since");
	}
	const channel = record.channel;
	if (channel !== undefined && (typeof channel !== "string" || !/^\d+$/.test(channel))) {
		invalid(configPath, "morningBrief.channel");
	}
	return { cron, ...definedOnly({ since, channel }) };
}

/** 문법은 맞지만 오지 않는 날짜(`0 0 30 2 *`)인지. 봇은 떠야 하므로 거부하지 않고 loadConfig가 경고만 남긴다. */
export function morningBriefNeverFires(brief: MorningBriefConfig, timezone: string): boolean {
	return nextFire(parseCron(brief.cron), timezone, Date.now()) === undefined;
}
