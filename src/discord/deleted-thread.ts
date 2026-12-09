// A delivery for a thread the ledger knows that Discord no longer has is a deleted thread, not a not-yet-created
// one: fail it instead of replying in the parent channel, where the thread-scoped answer would leak into the
// channel body. Tombstones (`DiscordChannel.noteDeleted`) cover deletions seen while running; this covers a restart
// in between, when the tombstones are gone but the ledger still knows the thread.
import type { CoreSink } from "../channel/types";
import { isThreadOrigin, threadRefOf } from "../core/normalize";
import type { DiscordChannel } from "./channel";
import { DiscordCallError } from "./transport";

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
 * Whether the ledger knows `threadRef` as a thread (not as a channel-root message): a lane, or an inbound row
 * recorded under a thread origin. A root command's row shares the thread-ref shape (`<channel>:<message id>`) but
 * its origin is the channel, so it must keep the reply fallback — that is the AC-5 shape. Without `inboundOrigin`
 * the two cannot be told apart, so the answer is false and the caller keeps the old fallback.
 */
export function isLedgerKnownThread(core: CoreSink, threadRef: string): boolean {
	if (core.knowsThread?.(threadRef) !== true) return false;
	if (core.inboundOrigin === undefined) return false;
	const origin = core.inboundOrigin(threadRef);
	return origin === undefined || isThreadOrigin(origin);
}

/**
 * The port's known-thread predicate: the ledger's answer, or a thread the adapter's own options prove existed —
 * a live lane or [TASK] thread (`isManagedThread`), or a thread with an open timer/followup row (`openFollowups`).
 * Either proves the thread existed when the lane started or the timer was armed, so a 404 after a restart is a
 * deleted thread, not a not-yet-created one — even when the trigger row was recorded under a channel origin (an
 * inline root's lane thread, a timer armed in a thread the bot never recorded inbound in). Without these the
 * channel-origin veto above misfires for both shapes and the answer leaks into the parent channel.
 */
export function knownThreadPredicate(
	core: CoreSink,
	isManagedThread: ((threadRef: string) => boolean) | undefined,
	openFollowups: ((threadRef: string) => number) | undefined,
): (threadRef: string) => boolean {
	return (threadRef) =>
		isLedgerKnownThread(core, threadRef) ||
		isManagedThread?.(threadRef) === true ||
		(openFollowups?.(threadRef) ?? 0) > 0;
}
