// One delivery send's result, and the failed-send block every adapter's send returns on a post error.
import { errorText } from "./text";
import type { DeliveryRetry } from "./types";

/** What the platform tried to post when a send failed ambiguously, for a channel-history check. */
export interface DeliveryAttempt {
	channelId: string;
	/** The exact rendered content of the part whose post failed. */
	content: string;
	/** Embeds of that part (a card), none for a text part. */
	embeds?: readonly unknown[] | undefined;
	/** The message the failed post replied to; absent for a plain post. */
	replyToMessageId?: string | undefined;
	/** Total parts of the rendered answer. */
	parts: number;
	/** Epoch ms when the failed post was attempted (the history scan's floor is minus clock skew). */
	attemptedAt: number;
	/** Bot user id used for the attempt; a different current id holds instead of checking. */
	botUserId?: string | undefined;
	/** Top-level answer (part 1 sets the reply anchor for later parts). */
	topLevel: boolean;
	/** Earlier rendered parts of this answer with the same exact content already posted before this attempt (the history check holds then). */
	priorSameContent?: number | undefined;
}

export type DeliverySendResult =
	| { kind: "sent"; parts: number; path?: string }
	| { kind: "deferred"; error: unknown; retry: DeliveryRetry }
	/** `sentParts`: messages already posted before the failure; `replyTs`: a top-level answer's part 1, kept for a resend. */
	| {
			kind: "failed";
			error: string;
			outcome: "definitive" | "ambiguous";
			sentParts: number;
			replyTs?: string;
			attempt?: DeliveryAttempt;
	  };

/** What a channel-history check concluded about an ambiguously failed post. */
export type DeliveryResolution =
	| { kind: "posted"; sentParts: number; parts: number; replyTs?: string }
	| { kind: "absent" }
	| { kind: "unknown"; reason: string };

/**
 * The failed-send block every adapter's send returns on a post error: the outcome is `definitive` only when nothing
 * of the answer is out yet (`sent === 0`) and the platform's own error test (`isDefinitive`: its CallError class with
 * `kind === "definitive"`, default none) calls the refusal definitive — anything else may have left a partial answer, so it is
 * never resent blindly.
 */
export function failedDelivery(
	err: unknown,
	sent: number,
	isDefinitive: (err: unknown) => boolean = () => false,
	replyTs?: string,
): Extract<DeliverySendResult, { kind: "failed" }> {
	return {
		kind: "failed",
		error: errorText(err),
		outcome: sent === 0 && isDefinitive(err) ? "definitive" : "ambiguous",
		sentParts: sent,
		...(replyTs === undefined ? {} : { replyTs }),
	};
}
