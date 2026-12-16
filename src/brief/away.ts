// 자리비움 다이제스트: 오너가 한동안 조용했던 사이 지정한 Discord 방들에 쌓인 메시지를 모델 없이 집계해 글로 만든다.

import { snowflakeAt } from "../channel/discord-ids";
import { oneLine } from "../channel/text";
import { redact } from "../redact";
import { renderBrief } from "./render";
import type { BriefReport } from "./types";

/** 방당 읽는 메시지 수의 상한과 한 페이지 크기. */
const ROOM_MESSAGE_CAP = 500;
const PAGE = 100;
/** 본문 한 줄의 최대 길이. */
const SNIPPET_CHARS = 160;
/** 복귀 1회당 `listMessages` 호출 수와 전체 시간의 기본 상한. */
export const AWAY_MAX_CALLS = 20;
export const AWAY_MAX_MS = 30_000;

/** 오너가 자리를 비운 간격인가: 같음은 자리비움, 1ms 모자라면 아니다. */
export function isAway(lastMs: number, nowMs: number, afterMs: number): boolean {
	return nowMs - lastMs >= afterMs;
}

export interface AwayRoom {
	channelId: string;
	owner: number;
	others: number;
	/** 방에서 가장 최근 타인 메시지(마스킹·160자 컷). */
	latest?: string;
	/** 읽기에 실패한 이유; 실패 전에 읽은 건수는 그대로 남는다. */
	unreadable?: string;
	/** 방당 상한이나 읽기 예산에 닿아 더 있을 수 있다. */
	capped?: boolean;
}

export interface AwayRoomsReport {
	rooms: AwayRoom[];
	/** 호출 수·시간 상한으로 읽지 못한 방이나 페이지가 남았다. */
	more: boolean;
}

/** 여기서 읽는 `listMessages` 결과의 필드만(brief는 discord 아래 층이라 `DiscordTransport`를 import하지 않는다). */
type AwayMessage = { id: string; author: { id: string }; content: string };
export interface CollectAwayArgs {
	transport: { listMessages(args: { channelId: string; after?: string; limit: number }): Promise<AwayMessage[]> };
	rooms: readonly string[];
	sinceMs: number;
	ownerUserId: string;
	now: () => number;
	maxCalls?: number;
	maxMs?: number;
	/** 이 id의 메시지는 집계에서 뺀다(다이제스트를 트리거한 복귀 메시지 자체). */
	excludeId?: string;
}

/** `rooms`를 순서대로 `sinceMs` 이후부터 읽어 오너/타인 건수와 마지막 타인 메시지를 모은다. 방 하나가 실패해도 나머지는 계속한다. */
export async function collectAwayRooms(args: CollectAwayArgs): Promise<AwayRoomsReport> {
	const { transport, ownerUserId, now } = args;
	const maxCalls = args.maxCalls ?? AWAY_MAX_CALLS;
	const deadline = now() + (args.maxMs ?? AWAY_MAX_MS);
	const out: AwayRoomsReport = { rooms: [], more: false };
	let calls = 0;
	const exhausted = (): boolean => calls >= maxCalls || now() >= deadline;
	for (const channelId of args.rooms) {
		if (exhausted()) {
			out.more = true;
			break;
		}
		const room: AwayRoom = { channelId, owner: 0, others: 0 };
		let after = snowflakeAt(args.sinceMs);
		let seen = 0;
		/** 예산이 다해 이 방을 덜 읽고 나온 경우: 읽은 게 없으면 방 줄 자체를 내지 않는다. */
		let budgetCut = false;
		const excludeRaw = args.excludeId;
		const excludeTail = excludeRaw?.slice(excludeRaw.lastIndexOf(":") + 1);
		try {
			while (seen < ROOM_MESSAGE_CAP) {
				if (exhausted()) {
					out.more = true;
					budgetCut = true;
					break;
				}
				calls += 1;
				const page = await transport.listMessages({ channelId, after, limit: Math.min(PAGE, ROOM_MESSAGE_CAP - seen) });
				for (const message of page) {
					if (message.id === excludeRaw || message.id === excludeTail) continue;
					if (message.author.id === ownerUserId) room.owner += 1;
					else {
						room.others += 1;
						room.latest = oneLine(redact(message.content), SNIPPET_CHARS);
					}
				}
				seen += page.length;
				const last = page.at(-1);
				if (last === undefined || page.length < PAGE) break;
				after = last.id;
			}
			if (seen >= ROOM_MESSAGE_CAP || (budgetCut && seen > 0)) room.capped = true;
		} catch (error) {
			// 실패 전에 읽은 건수는 버리지 않는다: 부분 집계에 실패 이유를 단다.
			room.unreadable = oneLine(redact(String(error)), 80);
		}
		if (!budgetCut || seen > 0) out.rooms.push(room);
	}
	return out;
}

function roomLine(room: AwayRoom): string {
	if (room.unreadable !== undefined) {
		const count =
			room.owner + room.others > 0
				? `남 ${room.others}건·오너 ${room.owner}건 (일부만 읽음: ${room.unreadable})`
				: `읽지 못함 (${room.unreadable})`;
		return `- <#${room.channelId}> ${count}`;
	}
	const count = `남 ${room.others}건·오너 ${room.owner}건${room.capped === true ? " 이상" : ""}`;
	return `- <#${room.channelId}> ${count}${room.latest === undefined ? "" : ` — ${room.latest}`}`;
}

/** 방 절에 줄이 있는가: 메시지가 있었거나, 읽지 못했거나, 상한으로 줄었다. */
function roomsHaveNews(report: AwayRoomsReport): boolean {
	return report.more || report.rooms.some((room) => room.unreadable !== undefined || room.owner + room.others > 0);
}

/** 브리핑 절과 방 절을 이은 알림 글. 보낼 것이 없으면 undefined. */
export function renderAwayDigest(brief: BriefReport, rooms: AwayRoomsReport, timezone: string): string | undefined {
	const hasBrief = brief.sections.length > 0;
	if (!hasBrief && !roomsHaveNews(rooms)) return undefined;
	const head = hasBrief
		? renderBrief(brief, timezone).replace("아침 브리핑", "자리비움 다이제스트")
		: "자리비움 다이제스트";
	if (!roomsHaveNews(rooms)) return head;
	const lines = rooms.rooms.map(roomLine);
	if (rooms.more) lines.push("- 더 있음 (읽기 상한)");
	return `${head}\n\n**Discord 방**\n${lines.join("\n")}`;
}
