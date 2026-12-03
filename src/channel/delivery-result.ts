// One delivery send's result, and the failed-send block every adapter's send returns on a post error.
import { errorText } from "./text";
import type { DeliveryRetry } from "./types";

export type DeliverySendResult =
	| { kind: "sent"; parts: number; path?: string }
	| { kind: "deferred"; error: unknown; retry: DeliveryRetry }
	/** `sentParts`: messages already posted before the failure; `replyTs`: a top-level answer's part 1, kept for a resend. */
	| { kind: "failed"; error: string; outcome: "definitive" | "ambiguous"; sentParts: number; replyTs?: string };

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
