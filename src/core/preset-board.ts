// Each channel's preset card: one message that shows the preset in force, every block it can switch to and how to
// switch. The daemon edits that one message whenever a preset changes, so switches never pile up as new posts; the
// message id lives in the ledger under `preset_board:<conversationId>`.

import type { PresetConfig } from "../config-presets";
import type { Store } from "../store/db";
import { chatOriginKey, parseChatOrigin } from "./origin-key";
import { presetDetail, presetListLines, presetTitle, resolveOriginPreset } from "./presets";

/** Cursor key prefix of a channel's card message id (`preset_board:<conversationId>`). */
export const PRESET_BOARD_CURSOR_PREFIX = "preset_board:";

/** The ledger key of the channel's card message id. */
export const presetBoardCursorKey = (conversationId: string): string =>
	`${PRESET_BOARD_CURSOR_PREFIX}${conversationId}`;

/**
 * The suffix line a freshly posted card carries: pinning needs the PIN_MESSAGES permission the bot's role may not
 * have, so the card asks the owner to pin it once by hand.
 */
export const PRESET_BOARD_PIN_LINE = "📌 이 글을 채널에 고정해 두면 상단에서 항상 보입니다.";

/** One line under the card's list: a thread's own preset is not the channel's. */
const THREAD_NOTE = "스레드에서 따로 바꾼 프리셋은 그 스레드에서 `!preset`으로 확인합니다.";

/** The channel a card belongs to: a thread's card is its parent channel's, shared with the channel. */
export interface PresetBoardChannel {
	conversationId: string;
	/** The channel's own origin key (`<platform>/<kind>/<conversationId>`), where its preset cursor lives. */
	originKey: string;
}

/** The channel `originKey` belongs to; `undefined` for an origin that is no chat (a monitor, a lane). */
export function boardChannelOf(originKey: string): PresetBoardChannel | undefined {
	const ref = parseChatOrigin(originKey);
	if (ref === undefined) return undefined;
	return {
		conversationId: ref.conversationId,
		originKey: chatOriginKey({ ...ref, threadId: undefined }),
	};
}

/**
 * The card body: the preset in force with its settings, every configured preset (the one in force marked), how to
 * switch, and the thread note. `undefined` when the config defines no preset, so such a conversation has no card.
 */
export function presetBoardText(
	presets: Record<string, PresetConfig> | undefined,
	store: Pick<Store, "getCursor">,
	channel: PresetBoardChannel,
): string | undefined {
	if (presets === undefined || Object.keys(presets).length === 0) return undefined;
	const current = resolveOriginPreset(store, presets, channel.originKey);
	const detail = current === undefined ? "" : presetDetail(current.preset);
	const heading =
		current === undefined
			? "현재 프리셋: 없음 (config 기본 설정)"
			: `현재 프리셋: ${presetTitle(current.name, current.preset)}${detail === "" ? "" : ` — ${detail}`}`;
	// The list's own current line (first) is replaced by the heading: same preset, with its settings spelled out.
	return [heading, ...presetListLines(presets, store, channel.originKey).slice(1), THREAD_NOTE].join("\n");
}
