import { randomBytes } from "node:crypto";
import { cutCodePointSafe, errorFields } from "../channel/text";
import type { CoreSink } from "../channel/types";
import { readQueuedModel } from "../core/mailbox-model-hold";
import { isCancelledByWatermark, isExemptFromCancelWatermark, readCancelWatermark } from "../core/mailbox-stop";
import { isAutoFollowupRow } from "../core/mailbox-types";
import { isThreadOrigin, parseThreadRef, TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import { sessionDirFor } from "../core/origin";
import { parseChatOrigin } from "../core/origin-key";
import { isLaneOrigin } from "../core/origin-prefixes";
import { COMMAND_TEXT, isHomeCommand, parseCommand } from "../core/types";
import { discordSentAt } from "../discord/backfill";
import { isRemovedTaskButton, TASK_REMOVED_NOTICE } from "../dispatch/removed-args";
import { borrowThreadOf, chatStartReplyFor } from "../lanes/borrow-thread";
import { classifyLaneControl, isConversationStopPhrase } from "../lanes/control";
import type { LaneManager } from "../lanes/manager";
import { LaneInputError } from "../lanes/manager-constants";
import { parseReservationActionId, type ReservationAction } from "../lanes/reservations";
import { resumesAfterTerminal } from "../lanes/status";
import {
	buildClosedLaneQuestion,
	type ClosedLaneMessage,
	isClosedLaneQuestion,
	type LaneTrigger,
	notDoneLaneCommand,
	parsePrCommand,
	parsePrWatchCommand,
} from "../lanes/trigger";
import { assertNoSpacedPath } from "../lanes/trigger-format";
import { triggerWorkflow } from "../lanes/workflow";
import { parseMonitorRefreshActionId } from "../monitors/refresh-button";
import { parseReleaseUpdateActionId } from "../ops/release-notice";
import { redact } from "../redact";
import { parseApprovalRetryActionId } from "../safety/approval";
import { DISCORD_LANE_CHANNEL_MISSING } from "../safety/floors-text";
import type { InboundRow } from "../store/db-rows";
import type { LaneRow } from "../store/lane-rows";
import { ApprovalRetryClicks } from "./daemon-approval-retry";
import {
	DRAIN_CONTROL_NOTICE_KEY,
	DRAIN_CONTROL_REFUSED_TEXT,
	DRAIN_DEFERRED_COMMAND_TEXT,
	PEER_HOP_NOTICE_CURSOR,
	PEER_HOP_RESET_CURSOR,
} from "./daemon-constants";
import { approvalOf, type DaemonContext, dispatchPending, postThreadNotices, startedStore } from "./daemon-context";
import { closeThreadFollowups, closeTimersOnPeerReply } from "./daemon-followups";
import type { ReleaseUpdateClick } from "./daemon-release-notice";
import type { DaemonStore } from "./daemon-store";
import type { PendingDispatchSweep } from "./daemon-sweeps";
import { isOwnerAction, routeLaneButtonAction } from "./lane-button-handler";
import { type LaneTriggerLine, laneInbound, laneTriggerLine } from "./lane-sibling";
import { inlineBorrowThreadRef, laneChannelOf, WEB_LANE_REFUSED } from "./thread-target";

/** The session command an ordinary-conversation stop phrase is handled as. */
const CONVERSATION_STOP_COMMAND = "!stop";

/** The controls of the removed command picker: its cards are still in the chat. */
const REMOVED_PICKER_PREFIX = "jabbu:picker:";
const EXPIRED_PICKER_TEXT = "⌛ 만료된 버튼입니다. 명령을 다시 보내세요.";

/** What the core sink needs beyond the daemon context: the boot's ledger and the state other daemon parts share. */
export interface CoreSinkDeps {
	store: DaemonStore;
	sessionsRoot: string;
	/** Threads told "재시작 뒤에 처리" for an owner message held by the current drain: once per thread per drain. */
	drainDeferNoticed: Set<string>;
	pending: PendingDispatchSweep;
	/** The release notice's update button (`parseReleaseUpdateActionId`); absent = the click is ignored. */
	releaseUpdate?: (click: ReleaseUpdateClick) => Promise<void>;
	/** A `refreshButton` monitor's 새로고침 button: fires that monitor by hand and tells the owner (ephemeral) how it went; absent = the click is ignored. */
	monitorRefresh?: (monitorId: string, replyEphemeral: ((text: string) => Promise<void>) | undefined) => Promise<void>;
	statusText: (originKey: string) => Promise<string>;
}

/** Inbound side of the daemon: core sink and lane commands settled without an omp session. */
export class DaemonInbound {
	readonly #ctx: DaemonContext;
	readonly #approvalRetry: ApprovalRetryClicks;
	/** Held-notice keys whose post is still in flight (the cursor is spent only once it lands). */
	readonly #heldNoticePending = new Set<string>();

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
		this.#approvalRetry = new ApprovalRetryClicks(ctx);
	}

	get #lanes(): LaneManager | undefined {
		return this.#ctx.lanes;
	}

	/** The core side of every chat adapter: owner and peer messages, slash commands, card replies and buttons. */
	coreSink(deps: CoreSinkDeps): CoreSink {
		const ctx = this.#ctx;
		const store = deps.store;
		const log = ctx.log;
		const sessionsRoot = deps.sessionsRoot;
		const core: CoreSink = {
			onInbound: (message) => {
				// Lane-thread messages go to the lane origin (closed-lane questions get the answer-only prefix); a `작업:` line opens a sibling lane.
				const threadLane = store.getLaneByThread(message.threadRef);
				const routed = laneInbound(threadLane, message.text);
				const { closedAs, sibling, holdsLand } = routed;
				// Only the verified owner's typed messages can stop a conversation: this sink never sees peer bots
				// (`onPeerInbound`) and an `injected` row (`jabbu-pocket inject`, automatic reports) is no owner stop.
				// Attachment notes and edit markers break the whole-message match; edits are also rejected by their `#edit:` id.
				const typed = message.injected !== true && !message.platformMessageId.includes("#edit:");
				// In an ordinary conversation (not a lane thread) a whole-message stop phrase is `!stop` while the origin has
				// a running turn, also when it holds a borrowed thread's requested merge; the other pause phrases (`잠깐`)
				// hold only the merge. A redelivered converted row keeps its stored command identity, but only under the
				// same origin.
				const stopPhrase =
					typed && (holdsLand !== undefined || routed.lane === undefined) && isConversationStopPhrase(message.text);
				const storedRow = typed ? store.getInbound(message.platformMessageId) : undefined;
				const stopAsCommand =
					storedRow === undefined
						? stopPhrase && ctx.router?.hasRunningTurn(message.originKey) === true
						: storedRow.originKey === message.originKey &&
							storedRow.textRef === CONVERSATION_STOP_COMMAND &&
							classifyLaneControl(message.text) === "pause";
				// The stop goes to the conversation; the lane's merge is held beside it.
				const lane = stopAsCommand ? undefined : routed.lane;
				const originKey =
					lane?.originKey ??
					(threadLane?.meta.borrowedThread === true &&
					store.getInbound(message.platformMessageId)?.originKey === threadLane.originKey
						? threadLane.originKey
						: message.originKey);
				store.ensureOrigin(originKey, lane?.sessionDir ?? sessionDirFor(sessionsRoot, originKey, 1));
				// An injected `[자동 후속` report is the bot's own work, never the owner speaking (I18/D20).
				const auto = isAutoFollowupRow({ injected: message.injected === true, textRef: message.text });
				const textRef = stopAsCommand
					? CONVERSATION_STOP_COMMAND
					: closedAs === "question"
						? buildClosedLaneQuestion(message.text, auto)
						: message.text;
				// The store cannot strip a notice behind the follow-up head: compare a re-received one framed like its row.
				const prior = auto ? store.getInbound(message.platformMessageId)?.textRef : undefined;
				const framed = prior !== undefined && isClosedLaneQuestion(prior);
				const { inserted, row } = store.recordInbound({
					originKey,
					platformMessageId: message.platformMessageId,
					textRef,
					identityText: stopAsCommand
						? CONVERSATION_STOP_COMMAND
						: framed
							? buildClosedLaneQuestion(message.text, true)
							: message.text,
					threadRef: message.threadRef,
					injected: message.injected === true,
				});
				if (!inserted) return { duplicate: true };
				const cancelWm = readCancelWatermark(store, originKey);
				if (
					cancelWm !== undefined &&
					!stopAsCommand &&
					!isExemptFromCancelWatermark(message.text) &&
					isCancelledByWatermark(discordSentAt, cancelWm, row.platformMessageId)
				) {
					store.discard(row.platformMessageId, cancelWm.opRef);
					log.info("inbound_cancelled_pre_admission", {
						origin: originKey,
						id: row.platformMessageId,
						cancelOpRef: cancelWm.opRef,
					});
					return { held: true };
				}
				if (stopAsCommand) log.info("conversation_stop", { origin: originKey, id: row.platformMessageId });
				// An owner message lets a peer-capped thread continue (the cap counts peer rows after it).
				if (!auto && store.countPeerInboundSince(message.threadRef, 0) > 0)
					store.setCursor(`${PEER_HOP_RESET_CURSOR}${message.threadRef}`, String(ctx.clock.now()));
				const kind = parseCommand(stopAsCommand ? CONVERSATION_STOP_COMMAND : message.text)?.kind;
				if (kind === "restart" || (kind === "status" && ctx.router?.draining === true)) {
					// Ahead of every lane and drain branch: `!restart` and the read-only `!status` mid-drain answer at once.
					dispatchPending(ctx, originKey);
					return {};
				}
				if (ctx.router?.draining === true) {
					// Restart drain, ahead of every lane and prwatch branch: nothing here may change state.
					if (holdsLand !== undefined || this.#isCoreControl(message, lane, closedAs, sibling)) {
						// A control the core would settle: refused for good (a pending row would reach omp after the restart).
						log.info("drain_control_refused", { origin: originKey, id: row.platformMessageId });
						store.discard(row.platformMessageId);
						const noticeKey = `${DRAIN_CONTROL_NOTICE_KEY}${message.threadRef}`;
						if (!row.platformMessageId.startsWith("slash:") && !deps.drainDeferNoticed.has(noticeKey)) {
							deps.drainDeferNoticed.add(noticeKey);
							postThreadNotices(ctx, [message.threadRef], DRAIN_CONTROL_REFUSED_TEXT);
						}
						return { held: true };
					}
					// The row stays pending for the next process (or the cancel) to dispatch. The owner hears
					// so once per thread, or a held message looks ignored (independent of `restartNotice`). A slash command
					// answers with the same text itself (onCommand).
					const defer = (): { held: true } => {
						log.info("drain_deferred", { origin: originKey, id: row.platformMessageId });
						if (!row.platformMessageId.startsWith("slash:") && !deps.drainDeferNoticed.has(message.threadRef)) {
							deps.drainDeferNoticed.add(message.threadRef);
							postThreadNotices(ctx, [message.threadRef], DRAIN_DEFERRED_COMMAND_TEXT);
						}
						return { held: true };
					};
					// The drain waits for the running turn, so its open question card must still get its answer: the mailbox
					// decides, and only a message it left waiting is told so.
					if (approvalOf(ctx).openDialogs(originKey) > 0) {
						return ctx.router
							.mailbox(originKey)
							.resumePending()
							.catch((error: unknown) =>
								log.error("dispatch_pending_failed", { origin: originKey, ...errorFields(error) }),
							)
							.then(() => {
								const state = store.getInbound(row.platformMessageId)?.state;
								// `answered`: the card took it with no turn running.
								return state === "dispatched" || state === "answered" ? {} : defer();
							});
					}
					// Without a card the mailbox still sees the message, so that a card opened later does not take it.
					if (ctx.router.hasRunningTurn(originKey)) dispatchPending(ctx, originKey);
					return defer();
				}
				if (kind === "new" || kind === "stop") closeThreadFollowups(ctx, message.threadRef, "reset");
				// `!prwatch off <레인>` stops a published PR's tracking; the core settles it, no lane session sees it.
				const prWatch = parsePrWatchCommand(message.text);
				if (prWatch !== undefined) {
					void this.#settleLaneCommand(
						row,
						"problem" in prWatch ? "-" : prWatch.lane,
						"problem" in prWatch
							? { kind: "refused", text: prWatch.problem }
							: { kind: "prwatch-off", lane: prWatch.lane },
					);
					return {};
				}
				if (lane) {
					// A `작업:` line opens a sibling of this lane: answered here, the lane session never sees it.
					if (sibling !== undefined) {
						this.#settleLaneTrigger(row, sibling);
						return {};
					}
					// `멈춰`/`계속` (the whole message) are the lane's hold and release, settled by the core before any closed-lane reading.
					const control = classifyLaneControl(message.text);
					// A resume phrase settles only when a hold exists (paused lane or closed auto-merge); in a working lane it reaches omp.
					if (control !== undefined && (control === "pause" || lane.status === "paused" || closedAs !== undefined)) {
						void this.#settleLaneControl(row, lane.name, control);
						return {};
					}
					if (lane.status === "paused") this.#heldLaneNotice(lane);
					// The core settles these itself; they never reach the lane's omp session.
					const refusal = closedAs === "reopen" ? ctx.lanes?.reopenRefusal(lane) : undefined;
					const laneCommand =
						closedAs === "land" || closedAs === "discard" ? closedAs : notDoneLaneCommand(lane.status, message.text);
					if (laneCommand !== undefined) {
						void this.#settleLaneCommand(row, lane.name, { kind: laneCommand });
						return {};
					}
					// `!pr …` marks the closed lane's work as a GitHub PR; the lane session never sees it.
					const prCommand = closedAs === "pr" ? parsePrCommand(message.text) : undefined;
					if (prCommand !== undefined) {
						void this.#settleLaneCommand(
							row,
							lane.name,
							"problem" in prCommand ? { kind: "refused", text: prCommand.problem } : { kind: "pr", ...prCommand },
						);
						return {};
					}
					if (refusal !== undefined) {
						void this.#settleLaneCommand(row, lane.name, { kind: "refused", text: refusal });
						return {};
					}
					if (!auto) ctx.lanes?.onOwnerMessage(lane, message.text);
				} else {
					const own = laneTriggerLine(message.text);
					if (own !== undefined) {
						this.#settleLaneTrigger(row, own);
						return {};
					}
				}
				// Judged and written before anything awaits, so the merge cannot begin in between.
				if (stopAsCommand && holdsLand !== undefined) void this.#holdBorrowedLand(message.threadRef, holdsLand.name);
				// Judged before the dispatch, which may close the question card or take the queued `!model` at once.
				const waits = !stopAsCommand && this.#waitsForQuota(originKey, message.text);
				// Recorded durably first; dispatch (which may start omp) must not delay the 👀 acknowledgement.
				dispatchPending(ctx, originKey);
				// A paused lane keeps the row for `계속`: no turn runs, so no ⏳ status that nothing would finish.
				if (lane?.status === "paused") return { held: true };
				if (!waits) return {};
				if (!auto) ctx.onQuotaHeldMessage?.(originKey, message.threadRef);
				return { held: "quota" };
			},
			onPeerArrived: (threadRef) => closeTimersOnPeerReply(ctx, threadRef),
			onPeerInbound: (message, hop) => {
				// Never the owner paths: a peer reply is an answer even when its turn is dropped, so its timers close here, before the gates below.
				if (store.getInbound(message.platformMessageId) !== undefined) return { duplicate: true };
				closeTimersOnPeerReply(ctx, message.threadRef);
				const lane = store.getLaneByThread(message.threadRef);
				if (lane !== undefined && lane.meta.borrowedThread !== true) return { dropped: "peer_in_lane_thread" };
				const resetAt = store.getCursor(`${PEER_HOP_RESET_CURSOR}${message.threadRef}`);
				const since = Math.max(ctx.clock.now() - hop.windowMs, resetAt === undefined ? 0 : Number(resetAt) + 1);
				if (store.countPeerInboundSince(message.threadRef, since) >= hop.turns) {
					// One notice per cap episode: the marker is the owner-reset moment it was posted under.
					const marker = resetAt ?? "0";
					const noticeKey = `${PEER_HOP_NOTICE_CURSOR}${message.threadRef}`;
					const notice = store.getCursor(noticeKey) !== marker;
					if (notice) store.setCursor(noticeKey, marker);
					return { dropped: "peer_hop_cap", notice };
				}
				store.ensureOrigin(message.originKey, sessionDirFor(sessionsRoot, message.originKey, 1));
				const { inserted, row } = store.recordInbound({
					originKey: message.originKey,
					platformMessageId: message.platformMessageId,
					textRef: message.text,
					threadRef: message.threadRef,
					peerUserId: message.peer.userId,
				});
				if (!inserted) return { duplicate: true };
				if (ctx.frozen() !== undefined) {
					// Recorded only: the mailbox holds autonomous rows while frozen, the first sweep after the unfreeze runs it.
					log.info("frozen_deferred", { origin: message.originKey, id: row.platformMessageId });
					deps.pending.frozenHeldOrigins.add(message.originKey);
					return { held: "frozen" };
				}
				if (ctx.router?.draining === true) {
					log.info("drain_deferred", { origin: message.originKey, id: row.platformMessageId });
					return {};
				}
				dispatchPending(ctx, message.originKey);
				return {};
			},
			onPeerNoticeFailed: (threadRef) => {
				// The cap notice post failed after the cursor said "told": clear it so the next capped message retries.
				store.deleteCursor(`${PEER_HOP_NOTICE_CURSOR}${threadRef}`);
			},
			onPeerSeen: (seen) => void store.notePeerSeen(seen),
			onCommand: ({ command, arg, originKey, channel }) => {
				if (command === "status") return deps.statusText(originKey);
				// Slash commands run at the conversation top level with no placeholder root post.
				core.onInbound({
					platformMessageId: `slash:${channel}:${randomBytes(6).toString("hex")}`,
					originKey,
					ownerVerified: true,
					text: arg === "" ? COMMAND_TEXT[command] : `${COMMAND_TEXT[command]} ${arg}`,
					threadRef: threadRefOf(channel, TOP_LEVEL_TS),
				});
				// Commands during drain run after restart except `!restart` (already settled on ledger).
				return ctx.router?.draining === true && command !== "restart" ? DRAIN_DEFERRED_COMMAND_TEXT : undefined;
			},
			knowsThread: (threadRef) => store.getLaneByThread(threadRef) !== undefined || store.hasInboundThread(threadRef),
			hasInbound: (platformMessageId) => store.getInbound(platformMessageId) !== undefined,
			inboundText: (platformMessageId) => store.getInbound(platformMessageId)?.textRef,
			inboundOrigin: (platformMessageId) => store.getInbound(platformMessageId)?.originKey,
			isDraining: () => ctx.router?.draining === true,
			// The thread of an approval card is `<card channel>:<card ts>` — the ledger's approval id.
			onCardReply: ({ threadRef, platformMessageId, text, files, injected }) => {
				const ts = parseThreadRef(platformMessageId)?.threadTs ?? platformMessageId;
				const result = approvalOf(ctx).handleCardReply({ approvalId: threadRef, ts, text, files, injected });
				if (result?.kind !== "route") return result;
				// A closed card asked in a thread (a lane's too) is answered in that thread, not where the card stands; one
				// asked in a DM or a channel body keeps the card's thread.
				if (!isThreadOrigin(result.originKey) && !isLaneOrigin(result.originKey)) return result;
				return { ...result, threadRef: result.threadRef ?? store.getApproval(threadRef)?.originThreadRef ?? undefined };
			},
			onAction: ({ actionId, value, userId, channel, messageTs, interactionId, replyEphemeral }) => {
				if (approvalOf(ctx).handleAction({ actionId, userId, answerId: interactionId })) return;
				const retry = parseApprovalRetryActionId(actionId);
				if (retry !== undefined) return this.#approvalRetry.handle(`${retry.channel}:${retry.ts}`, channel, messageTs);
				if (isRemovedTaskButton(actionId)) {
					if (!isOwnerAction(ctx, userId)) {
						log.info("task_button_non_owner_ignored", { action: actionId, user: userId });
						replyEphemeral?.("오너만 이 버튼을 누를 수 있습니다.");
						return;
					}
					log.info("task_button_removed", { action: actionId, user: userId });
					replyEphemeral?.(TASK_REMOVED_NOTICE);
					return;
				}
				const releaseUpdate = parseReleaseUpdateActionId(actionId);
				if (releaseUpdate !== undefined) {
					if (!isOwnerAction(ctx, userId)) {
						log.info("release_update_non_owner_ignored", { user: userId });
						replyEphemeral?.("오너만 이 버튼을 누를 수 있습니다.");
						return;
					}
					return deps.releaseUpdate?.({ channel, messageTs, value, tag: releaseUpdate.tag, replyEphemeral });
				}
				const refreshMonitor = parseMonitorRefreshActionId(actionId);
				if (refreshMonitor !== undefined) {
					if (!isOwnerAction(ctx, userId)) {
						log.info("monitor_refresh_non_owner_ignored", { user: userId });
						replyEphemeral?.("오너만 이 버튼을 누를 수 있습니다.");
						return;
					}
					return deps.monitorRefresh?.(refreshMonitor, replyEphemeral);
				}
				const reservationAction = parseReservationActionId(actionId);
				if (reservationAction !== undefined)
					return this.#handleReservationButton(reservationAction, channel, messageTs);
				const laneHandled = routeLaneButtonAction(ctx, { actionId, userId, channel, messageTs, replyEphemeral });
				if (laneHandled !== undefined) return laneHandled;
				log.info("action_ignored", { action: actionId, user: userId });
				// Only the picker's: a settled approval card clicked twice also ends here, and its command must not be sent again.
				if (actionId.startsWith(REMOVED_PICKER_PREFIX)) return replyEphemeral?.(EXPIRED_PICKER_TEXT);
			},
		};
		return core;
	}

	/** Whether the mailbox leaves `text` waiting behind a provider limit: a turn's text no open question or `!model` takes. */
	#waitsForQuota(originKey: string, text: string): boolean {
		const ctx = this.#ctx;
		if (ctx.isQuotaHeld?.(originKey) !== true || isHomeCommand(text)) return false;
		const command = parseCommand(text);
		if (command !== undefined && (command.kind !== "followup" || command.arg === "")) return false;
		// The one open question takes a plain message ahead of the hold; with more the message stays a turn's text.
		if (command === undefined && approvalOf(ctx).openDialogs(originKey) === 1) return false;
		// A queued `!model` is judged by the next turn, not by this hold (`OriginMailbox`).
		const store = startedStore(ctx);
		return ctx.router?.hasRunningTurn(originKey) === true || readQueuedModel(store, originKey) === undefined;
	}

	/** Whether the lane branches of `onInbound` would settle `message` themselves (a control or command, not conversation). */
	#isCoreControl(
		message: { text: string; threadRef: string },
		lane: LaneRow | undefined,
		closedAs: ClosedLaneMessage | undefined,
		sibling: LaneTriggerLine | undefined,
	): boolean {
		if (parsePrWatchCommand(message.text) !== undefined) return true;
		if (lane) {
			if (sibling !== undefined) return true;
			const control = classifyLaneControl(message.text);
			if (control !== undefined && (control === "pause" || lane.status === "paused" || closedAs !== undefined))
				return true;
			if (closedAs === "reopen" || closedAs === "land" || closedAs === "discard") return true;
			if (closedAs === "pr" && parsePrCommand(message.text) !== undefined) return true;
			return notDoneLaneCommand(lane.status, message.text) !== undefined;
		}
		return laneTriggerLine(message.text) !== undefined;
	}

	/** `작업: <제목> @<경로>`: settled with its own answer (the lane's thread is the real output), never sent to omp. */
	async #startLane(row: InboundRow, trigger: LaneTrigger): Promise<void> {
		await this.#settleOwn("lane", "lane_start", row, async () => {
			const channel = laneChannelOf(this.#ctx, row.originKey, parseThreadRef(row.threadRef)?.channel);
			try {
				const platform = parseChatOrigin(row.originKey)?.platform;
				if (platform === "web") throw new LaneInputError(WEB_LANE_REFUSED);
				if (channel === undefined && platform === "discord") throw new LaneInputError(DISCORD_LANE_CHANNEL_MISSING);
				const lanes = this.#lanes;
				if (!lanes || channel === undefined) throw new Error("lanes unavailable");
				assertNoSpacedPath(trigger.cwd, trigger.brief);
				// Only a workflow call at the very start of the brief is a choice; the call is cut from the brief.
				const called = triggerWorkflow(trigger.brief);
				const lane = await lanes.start({
					...trigger,
					...(called === undefined ? {} : { brief: called.brief, workflow: called.choice }),
					channel,
					parentOrigin: row.originKey,
					reuseOpen: true,
					...borrowThreadOf(row.originKey, inlineBorrowThreadRef(this.#ctx, row.originKey, row.threadRef)),
				});
				return chatStartReplyFor(lane, row.threadRef, () => lanes.threadLink(lane));
			} catch (error) {
				if (error instanceof LaneInputError) return `⚠️ 작업 레인을 시작하지 못했습니다: ${error.message}`;
				this.#ctx.log.error("lane_start_failed", { id: row.platformMessageId, ...errorFields(error) });
				return "⚠️ 작업 레인을 시작하지 못했습니다. 로그를 확인하세요.";
			}
		});
	}

	/**
	 * A `작업:` line, settled with its own answer (never sent to omp): a trigger starts a lane — in a lane's thread a
	 * sibling of it; a `~` or relative path is refused with the format notice. (During a restart drain the line never
	 * gets here: `onInbound` discards it.)
	 */
	#settleLaneTrigger(row: InboundRow, line: LaneTriggerLine): void {
		if (line.kind === "refused") void this.#settleLaneCommand(row, "-", line);
		else void this.#startLane(row, line.trigger);
	}

	/**
	 * A message the core answers itself (`<kind>:<id>` op ref): settled with the text `answer` makes, never sent to the
	 * conversation's omp session. A throw anywhere settles it as failed (`failedAs`).
	 */
	async #settleOwn(kind: "lane", failedAs: string, row: InboundRow, answer: () => Promise<string>): Promise<void> {
		try {
			const opRef = `${kind}:${row.platformMessageId}`;
			startedStore(this.#ctx).markDispatched(row.platformMessageId, { opRef, entryCursor: null });
			startedStore(this.#ctx).recordAnswer({
				originKey: row.originKey,
				opRef,
				threadRef: row.threadRef,
				parts: [await answer()],
			});
		} catch (error) {
			this.#settleFailed(failedAs, row, error);
		}
	}

	/**
	 * `머지해` / `폐기해` in a closed lane's thread, `닫아` / `폐기해` in a `not-done` lane's thread (or a `!reopen` the lane
	 * cannot take: `refusal`): settled with the core's own answer like a lane start — the lane's omp session never
	 * sees it. The answer is recorded once the landing ended; a landing cut off by a restart is finished by the lane
	 * tick and shown on the lane's card.
	 */
	async #settleLaneCommand(
		row: InboundRow,
		name: string,
		command:
			| { kind: "land" | "discard" | "accept" }
			| { kind: "refused"; text: string }
			| { kind: "pr"; repo?: string; prNumber?: number }
			| { kind: "prwatch-off"; lane: string },
	): Promise<void> {
		await this.#settleOwn("lane", "lane_command", row, async () => {
			try {
				const lanes = this.#ctx.lanes;
				if (!lanes) throw new Error("lanes unavailable");
				if (command.kind === "refused") return `⚠️ ${command.text}`;
				if (command.kind === "accept") return (await lanes.acceptByOwner(name)).text;
				if (command.kind === "pr") {
					const { kind: _pr, ...given } = command;
					const outcome = await lanes.attachExternalPr(name, given);
					return outcome.handled ? outcome.text : `⚠️ ${outcome.text}`;
				}
				if (command.kind === "prwatch-off") {
					const outcome = await lanes.stopPrWatch(command.lane);
					return outcome.handled ? outcome.text : `⚠️ ${outcome.text}`;
				}
				return (command.kind === "land" ? await lanes.requestLand(name, "owner") : await lanes.discard(name)).text;
			} catch (error) {
				this.#ctx.log.error("lane_command_failed", { lane: name, command: command.kind, ...errorFields(error) });
				return "⚠️ 처리하지 못했습니다. 로그를 확인하세요.";
			}
		});
	}

	/**
	 * `멈춰` / `계속` in a lane's thread (the whole message, judged by `classifyLaneControl`): settled with the
	 * core's own answer like a lane start — the lane's omp session never sees it. The answer is whatever the
	 * manager re-read after stopping (or resuming) the lane.
	 */
	async #settleLaneControl(row: InboundRow, name: string, control: "pause" | "resume"): Promise<void> {
		await this.#settleOwn("lane", "lane_control", row, async () => {
			try {
				const lanes = this.#ctx.lanes;
				if (!lanes) throw new Error("lanes unavailable");
				return (
					control === "pause" ? await lanes.pause(name, "owner-message") : await lanes.resume(name, "owner-message")
				).text;
			} catch (error) {
				this.#ctx.log.error("lane_control_failed", { lane: name, control, ...errorFields(error) });
				return "⚠️ 처리하지 못했습니다. 로그를 확인하세요.";
			}
		});
	}

	/**
	 * `멈춰` that stops a borrowed thread's conversation turn: the lane's requested merge is held beside it and the
	 * outcome told in the thread (the message itself is the conversation's `!stop`).
	 */
	async #holdBorrowedLand(threadRef: string, name: string): Promise<void> {
		let text: string;
		try {
			const lanes = this.#ctx.lanes;
			if (!lanes) throw new Error("lanes unavailable");
			text = (await lanes.pause(name, "owner-message")).text;
		} catch (error) {
			this.#ctx.log.error("lane_control_failed", { lane: name, control: "pause", ...errorFields(error) });
			text = `⚠️ 머지를 보류하지 못했습니다: ${cutCodePointSafe(redact(String(error)), 200)}`;
		}
		await postThreadNotices(this.#ctx, [threadRef], text);
	}

	/**
	 * A core-settled message whose store write threw (its callers fire and forget it): logged, and a row already
	 * marked dispatched is discarded — left dispatched it would trip `inbound_starved` and get the restart's
	 * interrupted notice for a turn that never ran.
	 */
	#settleFailed(kind: string, row: InboundRow, error: unknown): void {
		this.#ctx.log.error("lane_settle_failed", { kind, id: row.platformMessageId, ...errorFields(error) });
		try {
			if (startedStore(this.#ctx).getInbound(row.platformMessageId)?.state === "dispatched") {
				startedStore(this.#ctx).discard(row.platformMessageId);
			}
		} catch (discardError) {
			this.#ctx.log.error("lane_settle_discard_failed", {
				kind,
				id: row.platformMessageId,
				...errorFields(discardError),
			});
		}
	}

	/** One notice per pause (keyed by `pausedAt`) that held thread messages wait: the row stays pending, `계속` delivers it. */
	#heldLaneNotice(lane: LaneRow): void {
		const store = startedStore(this.#ctx);
		// A terminal hand-over says so once per attach; a plain pause once per pause.
		const attach = lane.meta.attach;
		const prefix = attach === undefined ? "lane_held_notice" : "lane_attach_notice";
		const key = `${prefix}:${lane.name}:${attach === undefined ? (lane.meta.pausedAt ?? 0) : attach.at}`;
		// The cursor is spent only once the post lands: a failed post (or no route yet) must not consume the notice.
		if (store.getCursor(key) !== undefined || this.#heldNoticePending.has(key)) return;
		const route = this.#ctx.channels.forThreadRef(lane.threadRef);
		if (route === undefined) return;
		const text =
			attach === undefined
				? "⏸ 멈춘 상태라 전달하지 않았습니다 — `계속`이라고 쓰면 전달합니다."
				: `🖥 오너가 터미널에서 작업 중이라 전달하지 않았습니다 — ${resumesAfterTerminal(lane.meta) ? "터미널 omp를 끝내면 전달합니다." : "레인이 멈춘 상태라, 터미널 omp를 끝낸 뒤 `계속`이라고 쓰면 전달합니다."}`;
		this.#heldNoticePending.add(key);
		void route.port
			.post(route.target, { text })
			.then(() => store.setCursor(key, String(this.#ctx.clock.now())))
			.catch((error: unknown) =>
				this.#ctx.log.warn("lane_held_notice_failed", { lane: lane.name, error: String(error) }),
			)
			.finally(() => this.#heldNoticePending.delete(key));
	}

	/**
	 * A `▶ 시작` / `✖ 취소` click on a lane reservation card (the adapter already refused every user but the owner). The
	 * card is redrawn without buttons once the reservation has left `waiting`/`ready`; a refusal that leaves it standing
	 * is told in its thread.
	 */
	async #handleReservationButton(
		action: ReservationAction,
		channel: string | undefined,
		messageTs: string | undefined,
	): Promise<void> {
		const lanes = this.#ctx.lanes;
		const store = this.#ctx.store;
		if (lanes === undefined || store === undefined) return;
		const outcome =
			action.kind === "start" ? await lanes.startReservation(action.id) : lanes.cancelReservation(action.id);
		this.#ctx.log.info(
			outcome.handled ? `lane_reservation_${action.kind}` : `lane_reservation_${action.kind}_ignored`,
			{
				reservation: action.id,
			},
		);
		const standing = ["waiting", "ready"].includes(store.getLaneReservation(action.id)?.state ?? "");
		const port = channel === undefined ? undefined : this.#ctx.channels.forConversation(channel)?.port;
		if (!standing && port !== undefined && channel !== undefined && messageTs !== undefined) {
			await port
				.edit(
					{ platform: port.platform, conversationId: channel, messageId: messageTs },
					{ text: outcome.handled ? outcome.text : `⚠️ ${outcome.text}`, buttons: [] },
				)
				.catch((error: unknown) =>
					this.#ctx.log.warn("lane_reservation_card_edit_failed", { reservation: action.id, error: String(error) }),
				);
			return;
		}
		if (outcome.handled) return;
		const reservation = store.getLaneReservation(action.id);
		const route = reservation === undefined ? undefined : this.#ctx.channels.forThreadRef(reservation.threadRef);
		if (route === undefined) return;
		await route.port
			.post(route.target, { text: `⚠️ ${outcome.text}` })
			.catch((error: unknown) =>
				this.#ctx.log.warn("lane_reservation_reply_failed", { reservation: action.id, error: String(error) }),
			);
	}
}
