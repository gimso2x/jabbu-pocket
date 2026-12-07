import { cutCodePointSafe } from "../channel/text";
import { redact } from "../redact";
import type { InboundRow } from "../store/db-rows";
import { PLACE_NAME_MAX, PURPOSE_HEADER, TOPIC_MAX } from "./mailbox-thread-context";
import type { MailboxDeps } from "./mailbox-types";
import { parseChatOrigin } from "./origin-key";

/** The place lines (`자리: #<채널> › <스레드>`, `채널 설명: <토픽>`) from what the platform cached. */
export function placeLines(deps: MailboxDeps): string[] {
	const place = deps.conversationContext?.();
	if (place === undefined) return [];
	// Masked before cutting: a cut inside a PEM block would leave a BEGIN line without its END, which `redact` skips.
	const clean = (text: string, max: number): string => cutCodePointSafe(redact(text.replace(/\s+/gu, " ").trim()), max);
	const channel = place.channelName === undefined ? "" : clean(place.channelName, PLACE_NAME_MAX);
	const thread = place.threadName === undefined ? "" : clean(place.threadName, PLACE_NAME_MAX);
	const topic = place.topic === undefined ? "" : clean(place.topic, TOPIC_MAX);
	const where = [channel === "" ? "" : `#${channel}`, thread].filter((part) => part !== "").join(" › ");
	return [...(where === "" ? [] : [`자리: ${where}`]), ...(topic === "" ? [] : [`채널 설명: ${topic}`])];
}

/** Emits the place block on session reset or when the place lines changed since the previous turn. */
export function purposeMemo(): (deps: MailboxDeps, reset: boolean) => string | null {
	let last: string | null = null;
	return (deps, reset) => {
		const lines = placeLines(deps);
		const block = lines.length === 0 ? null : [PURPOSE_HEADER, ...lines].join("\n");
		if (!reset && block === last) return null;
		last = block;
		return block;
	};
}

/** `!home`: this conversation becomes the owner's notice home; answered at once, never sent to omp. */
export function setHome(deps: MailboxDeps, row: InboundRow): void {
	const { store, originKey, log } = deps;
	const opRef = `home:${row.platformMessageId}`;
	if (store.claimDispatched(row.platformMessageId, { opRef, entryCursor: null }) === undefined) return;
	const ref = parseChatOrigin(originKey);
	let text: string;
	if (ref === undefined) {
		text = "⚠️ `!home`은 채팅 대화에서만 쓸 수 있습니다.";
	} else {
		store.setOwnerHome({ platform: ref.platform, conversationId: ref.conversationId });
		log.info("owner_home_set", { origin: originKey, platform: ref.platform, conversation: ref.conversationId });
		text = "🏠 이 대화를 알림 받을 곳으로 정했습니다. 데몬 알림과 채널 없는 모니터 결과가 여기로 옵니다.";
	}
	store.recordAnswer({ originKey, opRef, threadRef: row.threadRef, parts: [text] });
}
