import type { ChannelPort, OutboundMessage } from "../channel/port";
import { parseThreadRef } from "../core/normalize";
import type { Logger } from "../log";

/**
 * A stored `channel:ts` card ref, threaded when the card lives in the asking thread: `channel:threadTs:ts`, so a
 * restart-emptied message cache still edits the card in its thread instead of 404ing on the parent channel. A
 * top-level card (`inThread` false) or a row with no thread keeps its plain ref.
 */
function threadCardRef(ref: string, originThreadRef: string | null | undefined, inThread: boolean): string {
	const threadTs = inThread ? parseThreadRef(originThreadRef ?? "")?.threadTs : undefined;
	if (threadTs === undefined) return ref;
	const [channel = "", ts = ""] = ref.split(":");
	return `${channel}:${threadTs}:${ts}`;
}

/**
 * The refs one ledger row's cards are rewritten by (`expireStale`, `redrawCards`): the card itself — threaded only
 * for a choice card, whose card lives in the asking thread (an approval's canonical card lives in its channel) —
 * then its mirror in the asking thread, then the clicked message when it is neither (threaded when it is the mirror).
 * Threaded refs survive the retry queue, so a later sweep still edits them in place.
 */
export function cardRefs(
	cardRef: string,
	mirrorRef: string | null | undefined,
	originThreadRef: string | null | undefined,
	cardInThread: boolean,
	clicked?: string | undefined,
): string[] {
	const refs = [threadCardRef(cardRef, originThreadRef, cardInThread)];
	if (mirrorRef !== null && mirrorRef !== undefined) refs.push(threadCardRef(mirrorRef, originThreadRef, true));
	if (clicked !== undefined) {
		const ref = clicked === mirrorRef ? threadCardRef(clicked, originThreadRef, true) : clicked;
		if (!refs.includes(ref)) refs.push(ref);
	}
	return refs;
}

/** Sweeps a card stays queued for after its expiry rewrite failed, before it is dropped. */
const MAX_EXPIRY_RETRIES = 10;

/**
 * Cards whose expiry rewrite failed: `expireStale` re-attempts them on every
 * later sweep, so a transient platform outage cannot leave a live-buttoned
 * card behind, and drops them after {@link MAX_EXPIRY_RETRIES} tries.
 */
export class ExpiryRetryQueue {
	readonly #failed = new Map<string, { message: OutboundMessage; attempts: number }>();

	/** Remember a card the expiry rewrite could not reach, for a later sweep to retry. */
	add(ref: string, message: OutboundMessage): void {
		this.#failed.set(ref, { message, attempts: 0 });
	}

	/** Re-attempts every remembered card; a card that succeeds — or exhausts its tries — leaves the queue. */
	async retry(edit: (ref: string, message: OutboundMessage) => Promise<boolean>, log: Logger): Promise<void> {
		for (const [ref, failed] of [...this.#failed]) {
			if (await edit(ref, failed.message)) {
				this.#failed.delete(ref);
				continue;
			}
			failed.attempts += 1;
			if (failed.attempts < MAX_EXPIRY_RETRIES) continue;
			this.#failed.delete(ref);
			const parts = ref.split(":");
			const channel = parts[0] ?? "";
			const ts = parts.at(-1) ?? "";
			log.warn("approval_expire_retry_dropped", { channel, ts, attempts: failed.attempts });
		}
	}
}

/**
 * Edits one card (`channel:ts`, or `channel:threadTs:ts` for a card in a thread); false (logged under `event`) when
 * the platform refuses it or the channel has no port — a bad ref is a per-card failure, never an aborted sweep. The
 * shared edit for the expiry sweep and for redraws, so a retry rewrites exactly what the sweep would have written.
 */
export async function editCardRef(
	portFor: (channel: string) => ChannelPort,
	log: Logger,
	ref: string,
	message: OutboundMessage,
	event = "approval_expire_card_failed",
): Promise<boolean> {
	// A threaded ref carries the thread the card lives in; a plain ref has none.
	const parts = ref.split(":");
	const channel = parts[0] ?? "";
	const ts = parts.at(-1) ?? "";
	const threadId = parts.length > 2 ? parts[1] : undefined;
	try {
		const port = portFor(channel);
		await port.edit(
			{
				platform: port.platform,
				conversationId: channel,
				messageId: ts,
				...(threadId === undefined ? {} : { threadId }),
			},
			message,
		);
		return true;
	} catch (error) {
		log.warn(event, { channel, ts, error: String(error) });
		return false;
	}
}
