import { failureNoticeBody } from "./failure-notice";
import type { DeliveryItem } from "./types";

/**
 * The footer an answer carries in place of its thread's `⏳` status message: none for an interim delivery (the status
 * keeps running) or a thread the same op cancelled, otherwise the platform's own `footerOf` for the answer's thread.
 */
export function answerFooter(
	delivery: DeliveryItem,
	footerOf: (threadRef: string, originKey: string, outcome: "done" | "failed") => string | undefined,
): string | undefined {
	if (delivery.keepStatus === true || (delivery.cancelThreadRefs ?? []).includes(delivery.threadRef)) return undefined;
	const status = footerOf(delivery.threadRef, delivery.originKey, failureNoticeBody(delivery.body) ? "failed" : "done");
	if (status !== undefined && delivery.presetFooter !== undefined) return `${status} · ${delivery.presetFooter}`;
	return status ?? delivery.presetFooter;
}
