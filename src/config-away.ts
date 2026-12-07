// 자리비움 다이제스트 설정(`channels.discord.awayAfter`·`awayChannelIds`)의 파서와 기준 간격.

import { parseBriefSince } from "./config-morning-brief";
import { invalid } from "./config-validate";

/** 간격을 주지 않았을 때 오너가 이만큼 조용했다 돌아오면 다이제스트를 보낸다. */
export const DEFAULT_AWAY_AFTER = "3h";
/** `awayAfter`의 최소·최대(10분~30일). */
const MIN_AWAY_MS = 10 * 60_000;
const MAX_AWAY_MS = 30 * 86_400_000;
/** 다이제스트가 읽는 방 수의 상한. */
export const MAX_AWAY_CHANNELS = 20;

/** `channels.discord` 안의 자리비움 키 둘. 재시작 때 반영된다. */
export interface AwayConfig {
	awayAfter?: string;
	awayChannelIds?: string[];
}

const AWAY_KEYS: Record<string, true> = { awayAfter: true, awayChannelIds: true };
export const isAwayKey = (key: string): boolean => Object.hasOwn(AWAY_KEYS, key);

/** `10m`~`30d` 형식의 간격(ms). 형식이 틀리거나 범위 밖이면 undefined. */
export function parseAwayAfter(text: string): number | undefined {
	const ms = parseBriefSince(text);
	return ms !== undefined && ms >= MIN_AWAY_MS && ms <= MAX_AWAY_MS ? ms : undefined;
}

/** `record`(channels.discord)의 자리비움 키를 검증한다. 키가 없으면 빈 객체(기본값은 쓰는 쪽이 정한다). */
export function awayOf(configPath: string, record: Record<string, unknown>): AwayConfig {
	const after = record.awayAfter;
	if (after !== undefined && (typeof after !== "string" || parseAwayAfter(after) === undefined))
		invalid(configPath, "channels.discord.awayAfter");
	const ids = record.awayChannelIds;
	if (
		ids !== undefined &&
		(!Array.isArray(ids) ||
			ids.length > MAX_AWAY_CHANNELS ||
			ids.some((id) => typeof id !== "string" || !/^[0-9]{17,20}$/.test(id)))
	)
		invalid(configPath, "channels.discord.awayChannelIds");
	return {
		...(after === undefined ? {} : { awayAfter: after as string }),
		// Duplicates would read (and count) the same room twice and waste the listMessages budget: keep one each.
		...(ids === undefined ? {} : { awayChannelIds: [...new Set(ids as string[])] }),
	};
}
