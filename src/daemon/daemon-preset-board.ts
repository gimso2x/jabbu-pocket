// Keeps each channel's preset card current: a preset change edits the one message (`preset_board:<conversationId>`)
// instead of posting another, and a card that is gone (deleted message) is forgotten and posted again. Best effort:
// a card failure is one warn line and never blocks the preset change itself.

import { DiscordCallError } from "../channel/discord-errors";
import type { ChannelPort, MessageRef } from "../channel/port";
import { errorText } from "../channel/text";
import {
	boardChannelOf,
	PRESET_BOARD_PIN_LINE,
	type PresetBoardChannel,
	presetBoardCursorKey,
	presetBoardText,
} from "../core/preset-board";
import type { DaemonContext } from "./daemon-context";

/** One refresh per channel at a time: two quick switches must not both post a first card. */
const inFlight = new Map<string, Promise<void>>();

/** Refreshes the channel's card after `originKey` changed or listed its preset; never throws. */
export async function refreshPresetBoard(ctx: DaemonContext, originKey: string): Promise<void> {
	const channel = boardChannelOf(originKey);
	if (channel === undefined) return;
	const queued = inFlight.get(channel.conversationId) ?? Promise.resolve();
	const run = queued.then(() => refreshOnce(ctx, channel));
	inFlight.set(channel.conversationId, run);
	try {
		await run;
	} finally {
		if (inFlight.get(channel.conversationId) === run) inFlight.delete(channel.conversationId);
	}
}

async function refreshOnce(ctx: DaemonContext, channel: PresetBoardChannel): Promise<void> {
	const store = ctx.store;
	if (store === undefined) return;
	const text = presetBoardText(ctx.options.config.presets, store, channel);
	if (text === undefined) return;
	const route = ctx.channels.forConversation(channel.conversationId);
	if (route === undefined) {
		ctx.log.warn("preset_board_unroutable", { channel: channel.conversationId });
		return;
	}
	const { port } = route;
	const cursorKey = presetBoardCursorKey(channel.conversationId);
	const messageId = store.getCursor(cursorKey);
	if (messageId !== undefined) {
		try {
			await port.edit({ platform: port.platform, conversationId: channel.conversationId, messageId }, { text });
			return;
		} catch (error) {
			// A refusal without an answer (timeout, 5xx) may land later: this edit is dropped, the next change retries.
			if (!(error instanceof DiscordCallError && error.kind === "definitive")) {
				ctx.log.warn("preset_board_edit_failed", { channel: channel.conversationId, error: errorText(error) });
				return;
			}
			// Discord refused for good (unknown message, no access): the stored id is not a card to edit any more.
			store.deleteCursor(cursorKey);
		}
	}
	const pin = port.pin?.bind(port);
	try {
		const posted = await port.post(
			{ conversationId: channel.conversationId },
			{ text: pin === undefined ? `${text}\n${PRESET_BOARD_PIN_LINE}` : text },
		);
		store.setCursor(cursorKey, posted.messageId);
		if (pin !== undefined) await pinCard(ctx, port, posted, text, channel.conversationId, pin);
	} catch (error) {
		ctx.log.warn("preset_board_post_failed", { channel: channel.conversationId, error: errorText(error) });
	}
}

/** Pins a freshly posted card once (never on an edit); a refusal falls back to the manual-pin line, edit included. */
async function pinCard(
	ctx: DaemonContext,
	port: ChannelPort,
	ref: MessageRef,
	text: string,
	channel: string,
	pin: (ref: MessageRef) => Promise<void>,
): Promise<void> {
	try {
		await pin(ref);
	} catch (error) {
		ctx.log.warn("preset_board_pin_failed", { channel, error: errorText(error) });
		try {
			await port.edit(ref, { text: `${text}\n${PRESET_BOARD_PIN_LINE}` });
		} catch (editError) {
			ctx.log.warn("preset_board_edit_failed", { channel, error: errorText(editError) });
		}
	}
}
