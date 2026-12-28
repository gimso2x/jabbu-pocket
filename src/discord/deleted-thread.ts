// A delivery for a thread the ledger knows that Discord no longer has is a deleted thread, not a not-yet-created
// one: fail it instead of replying in the parent channel, where the thread-scoped answer would leak into the
// channel body. Tombstones (`DiscordChannel.noteDeleted`) cover deletions seen while running; this covers a restart
// in between, when the tombstones are gone but the ledger still knows the thread.
import { DiscordCallError } from "../channel/discord-errors";
import type { CoreSink } from "../channel/types";
import { isThreadOrigin, parseThreadRef, threadRefOf } from "../core/normalize";
import { isLaneOrigin } from "../core/origin-prefixes";
import type { DiscordChannel } from "./channel";

/**
 * Throws a definitive error when the delivery's thread is one the ledger knows that Discord no longer has. Only a
 * thread origin counts: a channel-origin delivery (a root command, an inline root, a DM) never opened a thread, so
 * its message id legitimately 404s and is left to the reply fallback.
 */
export async function throwIfThreadDeleted(
	port: DiscordChannel,
	core: CoreSink,
	target: { channel: string; threadTs: string },
	originKey: string,
): Promise<void> {
	if (!isThreadOrigin(originKey)) return;
	if (core.knowsThread?.(threadRefOf(target.channel, target.threadTs)) !== true) return;
	if ((await port.channelInfo(target.threadTs, false)) === undefined)
		throw new DiscordCallError("definitive", `discord thread deleted: ${target.threadTs}`, 404);
}

/**
 * Whether an answer of `originKey` into `threadRef` would fail as a deleted thread's. A lookup that failed for now says
 * nothing, and a conversation in a channel body or a DM has no thread to lose (its message id legitimately 404s).
 */
export async function isThreadGone(
	port: DiscordChannel,
	core: CoreSink,
	threadRef: string,
	originKey: string,
): Promise<boolean> {
	const target = parseThreadRef(threadRef);
	if (target === undefined || (!isThreadOrigin(originKey) && !isLaneOrigin(originKey))) return false;
	try {
		await throwIfThreadDeleted(port, core, target, originKey);
		await port.destination(target.channel, target.threadTs);
		return false;
	} catch (err) {
		return err instanceof DiscordCallError && err.kind === "definitive" && err.status === 404;
	}
}

/**
 * Whether the ledger knows `threadRef` as a thread (not as a channel-root message): a lane, or an inbound row
 * recorded under a thread origin. A root command's row shares the thread-ref shape (`<channel>:<message id>`) but
 * its origin is the channel, so it must keep the reply fallback — that is the AC-5 shape. Without `inboundOrigin`
 * the two cannot be told apart, so the answer is false and the caller keeps the old fallback.
 */
export function isLedgerKnownThread(core: CoreSink, threadRef: string): boolean {
	if (core.knowsThread?.(threadRef) !== true || core.inboundOrigin === undefined) return false;
	const origin = core.inboundOrigin(threadRef);
	return origin === undefined || isThreadOrigin(origin);
}

/**
 * Whether `threadRef` is a thread that existed: the ledger knows it, a lane owned it
 * (`wasManagedThread` / `isManagedThread`), or a followup row — open or closed — is recorded for it.
 */
export function isKnownThread(
	core: CoreSink,
	threadRef: string,
	checks?: {
		wasManagedThread?: (threadRef: string) => boolean;
		isManagedThread?: (threadRef: string) => boolean;
		openFollowups?: (threadRef: string) => number;
		hasFollowups?: (threadRef: string) => boolean;
	},
): boolean {
	return (
		isLedgerKnownThread(core, threadRef) ||
		checks?.wasManagedThread?.(threadRef) === true ||
		checks?.isManagedThread?.(threadRef) === true ||
		(checks?.openFollowups?.(threadRef) ?? 0) > 0 ||
		checks?.hasFollowups?.(threadRef) === true
	);
}
