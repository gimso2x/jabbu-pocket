import { cutCodePointSafe } from "../channel/text";
import { parseThreadRef, TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import { parseChatOrigin, platformOfConversationId } from "../core/origin-key";
import { redact } from "../redact";
import type { FollowupCloseReason } from "../store/followups";
import type { DaemonContext } from "./daemon-context";
import { settleThreads } from "./daemon-notify";
import type { DaemonStore } from "./daemon-store";
import { armTimer, listTimers } from "./daemon-timers";

/** Default and upper bound of `followup arm --ttl-min`. */
const DEFAULT_TTL_MIN = 360;
const MAX_TTL_MIN = 10_080;
const LABEL_MAX = 80;

/**
 * IPC `followup_arm`: an open row for a detached job in a server thread (a DM or a top-level post has no thread whose
 * title could wait). `origin` is the channel origin and `thread` the thread's message id, as `inject` takes them.
 */
async function arm(ctx: DaemonContext, request: Record<string, unknown>): Promise<unknown> {
	const store = ctx.store;
	if (store === undefined) return { ok: false, error: "daemon not started" };
	const { origin, thread, label, ttlMin } = request;
	if (typeof origin !== "string" || typeof label !== "string" || (thread !== undefined && typeof thread !== "string"))
		return { ok: false, error: "followup_arm needs origin and label strings (thread optional)" };
	const ref = parseChatOrigin(origin);
	if (ref?.platform !== "discord" || ref.threadId !== undefined)
		return { ok: false, error: `followup arm origin must be discord/ch/<id>: ${origin}` };
	if (ref.kind === "dm") return { ok: false, error: "followup arm needs a server thread: a DM has none" };
	if (thread === undefined || thread === TOP_LEVEL_TS)
		return { ok: false, error: "followup arm needs --thread: a top-level message has no thread to mark" };
	if (!/^\d{17,20}$/.test(thread)) return { ok: false, error: `followup arm thread is not a message id: ${thread}` };
	if (!ctx.adapters.has(ref.platform)) return { ok: false, error: `${ref.platform} is not configured` };
	// The thread must be a thread *of the origin channel*: a thread of another channel would store the row under
	// the wrong ref, so its `--close-on-peer-reply` timer and wait row would never close on a reply there (r74 F1).
	if ((await ctx.adapters.get(ref.platform)?.isThread?.(thread, ref.conversationId)) !== true)
		return { ok: false, error: `followup arm thread is not a thread of ${origin}: ${thread}` };
	const text = cutCodePointSafe(redact(label.replace(/\s+/g, " ").trim()), LABEL_MAX);
	if (text === "") return { ok: false, error: "followup arm needs a non-empty label" };
	const threadRef = threadRefOf(ref.conversationId, thread);
	if (request.in !== undefined || request.at !== undefined || request.cron !== undefined)
		return armTimer(ctx, request, { origin, threadRef, label: text });
	const minutes = ttlMin === undefined ? DEFAULT_TTL_MIN : ttlMin;
	if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TTL_MIN)
		return { ok: false, error: `followup arm ttl is 1..${MAX_TTL_MIN} minutes` };
	const id = store.followups.arm({
		origin,
		threadRef,
		label: text,
		now: ctx.clock.now(),
		ttlMs: minutes * 60_000,
	});
	ctx.log.info("followup_armed", { id, origin, thread });
	return { ok: true, id };
}

async function disarm(ctx: DaemonContext, request: Record<string, unknown>): Promise<unknown> {
	const id = request.id;
	if (ctx.store === undefined) return { ok: false, error: "daemon not started" };
	if (typeof id !== "number" || !Number.isInteger(id)) return { ok: false, error: "followup_disarm needs an id" };
	const row = ctx.store.followups.close(id, "disarmed", ctx.clock.now());
	if (row === undefined) return { ok: false, error: `followup ${id} is not open` };
	await settleThreads(ctx, [row.threadRef]);
	return { ok: true };
}

/**
 * `inject --followup-id` answers only a wait row of the thread it goes into. An open row that is a timer, or was armed
 * elsewhere, refuses the whole inject before anything is posted; an unknown or closed id still delivers.
 */
function refuseInject(ctx: DaemonContext, request: Record<string, unknown>): Promise<unknown> | undefined {
	const { followupId, origin, thread } = request;
	if (typeof followupId !== "number" || !Number.isInteger(followupId) || typeof origin !== "string") return undefined;
	const row = ctx.store?.followups.open(followupId);
	if (row === undefined) return undefined;
	if (row.setAt !== null)
		return Promise.resolve({
			ok: false,
			error: `followup ${followupId} is a timer and inject cannot close it: use followup disarm ${followupId}, or drop --followup-id`,
		});
	const armedThread = row.threadRef.slice(row.threadRef.indexOf(":") + 1);
	if (row.origin === origin && thread === armedThread) return undefined;
	return Promise.resolve({
		ok: false,
		error: `followup ${followupId} was armed in another thread: pass --origin ${row.origin} --thread ${armedThread}`,
	});
}

/** The `followup_*` IPC ops and the `inject --followup-id` refusal; `undefined` when the request goes on. */
export function followupIpc(ctx: DaemonContext, request: Record<string, unknown>): Promise<unknown> | undefined {
	if (request.op === "inject") return refuseInject(ctx, request);
	if (request.op === "followup_arm") return arm(ctx, request);
	if (request.op === "followup_disarm") return disarm(ctx, request);
	if (request.op === "followup_list") return Promise.resolve(listTimers(ctx, request));
	return undefined;
}

/** A peer bot's post in the thread closes its `--close-on-peer-reply` timers; the thread then settles (fire-and-forget). */
export function closeTimersOnPeerReply(ctx: DaemonContext, threadRef: string): void {
	if ((ctx.store?.followups.timers.closeOnPeerReply(threadRef, ctx.clock.now()) ?? []).length > 0)
		void settleThreads(ctx, [threadRef]);
}

/**
 * `inject --followup-id`: the owner message is in the ledger, so the row it answers closes (a turn opened now may arm
 * again). A turn that already finished before the close left `⏳`; settling moves only that mark on.
 */
export async function closeFollowupOnIngest(ctx: DaemonContext, id: number | undefined): Promise<void> {
	if (id === undefined) return;
	const row = ctx.store?.followups.close(id, "injected", ctx.clock.now());
	if (row !== undefined) await settleThreads(ctx, [row.threadRef]);
}

/**
 * The conversations a message of `threadRef` talks to: its thread's own session when there is one, else the DM or the
 * channel body. A lane thread has no chat conversation of its own, and never stands for its channel.
 */
function conversationsOf(store: DaemonStore, threadRef: string): string[] {
	const ref = parseThreadRef(threadRef);
	const platform = ref === undefined ? undefined : platformOfConversationId(ref.channel);
	if (ref === undefined || platform === undefined) return [];
	const bases = [`${platform}/dm/${ref.channel}`, `${platform}/ch/${ref.channel}`];
	const threads = bases.map((base) => `${base}/t/${ref.threadTs}`).filter((key) => store.getOrigin(key) !== undefined);
	if (threads.length > 0) return threads;
	return store.getLaneByThread(threadRef) === undefined ? bases : [];
}

/**
 * `/new` and `!stop` end the thread's waiting: every open wait row of it closes (timers survive), and so does every
 * unfinished promise of its conversation, so no wake reopens what the owner ended. `receivedAt` (a command run after
 * it was received, e.g. one a restart drain held): only rows registered at or before it close.
 */
export function closeThreadFollowups(
	ctx: DaemonContext,
	threadRef: string,
	reason: FollowupCloseReason,
	receivedAt?: number,
): void {
	const store = ctx.store;
	if (store === undefined) return;
	const now = ctx.clock.now();
	const conversations = conversationsOf(store, threadRef);
	for (const { id, origin } of store.promises.closeOrigins(conversations, "origin_reset", now, receivedAt))
		ctx.log.info("promise_closed", { id, origin, reason: "origin_reset" });
	if (store.followups.closeThread(threadRef, reason, now, receivedAt).length > 0) void settleThreads(ctx, [threadRef]);
}
