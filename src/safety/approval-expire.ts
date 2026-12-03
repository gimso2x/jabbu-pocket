import type { ChannelPort, OutboundMessage } from "../channel/port";
import type { Logger } from "../log";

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
			const [channel = "", ts = ""] = ref.split(":");
			log.warn("approval_expire_retry_dropped", { channel, ts, attempts: failed.attempts });
		}
	}
}

/**
 * Edits one card (`channel:ts`); false (logged under `event`) when the platform refuses it or the channel has no
 * port — a bad ref is a per-card failure, never an aborted sweep. The shared edit for the expiry sweep and for
 * redraws, so a retry rewrites exactly what the sweep would have written.
 */
export async function editCardRef(
	portFor: (channel: string) => ChannelPort,
	log: Logger,
	ref: string,
	message: OutboundMessage,
	event = "approval_expire_card_failed",
): Promise<boolean> {
	const [channel = "", ts = ""] = ref.split(":");
	try {
		const port = portFor(channel);
		await port.edit({ platform: port.platform, conversationId: channel, messageId: ts }, message);
		return true;
	} catch (error) {
		log.warn(event, { channel, ts, error: String(error) });
		return false;
	}
}
