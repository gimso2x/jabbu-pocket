import type { DiscordChannelInfo } from "./transport";

/** 채널의 `permission_overwrites` 한 항목: 대상 id, 종별(type 0 역할·1 멤버), 허용·거부 비트 문자열. */
export interface ChannelOverwrite {
	id: string;
	type: number;
	allow: string;
	deny: string;
}

/** 응답의 `permission_overwrites`를 걸러 담는다. 배열이 아니면 undefined이고, 항목 가운데 id가 문자열이고
 * type이 숫자이며 allow·deny가 문자열인 것만 남긴다. 빈 배열은 그대로 [] — 막는 대상이 없다는 뜻이다. */
export function parseOverwrites(value: unknown): ChannelOverwrite[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const parsed: ChannelOverwrite[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as Record<string, unknown>;
		if (typeof entry.id !== "string" || typeof entry.type !== "number") continue;
		if (typeof entry.allow !== "string" || typeof entry.deny !== "string") continue;
		parsed.push({ id: entry.id, type: entry.type, allow: entry.allow, deny: entry.deny });
	}
	return parsed;
}

/** 두 오버라이트 집합이 같은 공개 범위인지. 한쪽만 undefined면 거짓(한쪽만 알 때)이고, 둘 다 있으면
 * (type,id,allow,deny)로 정렬한 뒤 순서를 무관하게 비교한다. */
export function overwritesMatch(
	a: readonly ChannelOverwrite[] | undefined,
	b: readonly ChannelOverwrite[] | undefined,
): boolean {
	if (a === undefined || b === undefined) return a === b;
	const canon = (list: readonly ChannelOverwrite[]): string[] =>
		list.map((item) => [item.type, item.id, item.allow, item.deny].join("\u0000")).sort();
	const left = canon(a);
	const right = canon(b);
	return left.length === right.length && left.every((line, index) => line === right[index]);
}

/** The overwrites that actually apply to a channel: its category's, with the channel's own entries winning per
 * (type, id). A channel without a category parent just uses its own. */
export function effectiveOverwrites(
	info: DiscordChannelInfo,
	parent: DiscordChannelInfo | undefined,
): readonly ChannelOverwrite[] | undefined {
	const base = parent?.permissionOverwrites;
	const own = info.permissionOverwrites;
	if (base === undefined) return own;
	if (own === undefined) return base;
	const merged = new Map<string, ChannelOverwrite>();
	for (const item of base) merged.set([item.type, item.id].join("\u0000"), item);
	for (const item of own) merged.set([item.type, item.id].join("\u0000"), item);
	return [...merged.values()];
}

/** 포럼이 원본 채널과 공개 범위가 다른지: 카테고리 부모까지 포함한 실효 오버라이트 집합이 하나라도 다르면 참이다. */
export function forumAudienceMismatch(
	forum: DiscordChannelInfo,
	origin: DiscordChannelInfo,
	forumParent?: DiscordChannelInfo | undefined,
	originParent?: DiscordChannelInfo | undefined,
): boolean {
	return !overwritesMatch(effectiveOverwrites(forum, forumParent), effectiveOverwrites(origin, originParent));
}
