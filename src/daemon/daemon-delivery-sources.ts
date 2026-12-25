import { cutMarked } from "../channel/text";
import type { DeliveryItem, DeliverySource, RowFate } from "../channel/types";
import { type JabbuConfig, primaryOwnerUserId } from "../config";
import type { ChatPlatform } from "../core/origin-key";
import { isLaneOrigin, isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { resolveOriginPreset } from "../core/presets";
import { COMMAND_OP_REF, CONTINUE_ID_PREFIX } from "../core/types";
import type { CrashPoint } from "../crash";
import { monitorRefreshButton, verbatimOpRefMonitor } from "../monitors/refresh-button";
import { AMBIGUOUS_NOTICE_OP_PREFIX, INTERIM_INFIX, LOG_COPY_SUFFIX, PEER_SILENCE_OP_PREFIX } from "../store/db";
import type { DeliveryRow } from "../store/db-rows";
import type { DaemonStore } from "./daemon-store";
import { isSideOpRef } from "./restart";

/** The row still waits for its turn, or its turn runs. */
const ACTIVE: ReadonlySet<string> = new Set(["pending", "sending", "dispatched"]);

/**
 * What delivery `deliveryId` means for the status of inbound row `rowId`. A row of another op goes on while it is active
 * or its own answer still has to be posted. A row the ledger does not know ends with whatever its thread's delivery is.
 */
function rowFate(store: DaemonStore, deliveryId: number, rowId: string): RowFate {
	const delivery = store.getDelivery(deliveryId);
	const row = store.getInbound(rowId);
	if (delivery === undefined || row === undefined) return "closed";
	const { opRef } = delivery;
	if (row.opRef === opRef) {
		const drops = opRef.startsWith("queue:") || opRef.startsWith("stop:");
		if (row.state === "discarded") return drops ? "cancelled" : "closed";
		// A `!stop` typed in the thread it stopped ends as that turn does; one that stopped nothing there is just done.
		const stopped =
			opRef.startsWith("stop:") && store.discardedThreadsOfOp(row.originKey, opRef).includes(row.threadRef);
		return stopped ? "cancelled" : "closed";
	}
	if (ACTIVE.has(row.state)) return "open";
	if (opRef === `uncertain:${rowId}`) return "closed";
	// A restart cut the row's turn: its resume row carries it on.
	if (ACTIVE.has(store.getInbound(`${CONTINUE_ID_PREFIX}${rowId}`)?.state ?? "")) return "open";
	const posting = (["pending", "inflight"] as const).some((state) =>
		store.listDeliveries({ originKey: row.originKey, state }).some((other) => other.opRef === row.opRef),
	);
	return posting ? "open" : "closed";
}

/** Each adapter takes only the deliveries whose thread ref is an id of its own platform. */
export function deliverySources(
	store: DaemonStore,
	configOrGet: JabbuConfig | (() => JabbuConfig),
	crash: (point: CrashPoint) => void,
): (platform: ChatPlatform) => DeliverySource {
	const getConfig = typeof configOrGet === "function" ? configOrGet : () => configOrGet;
	const itemOf = (row: DeliveryRow): DeliveryItem => {
		const config = getConfig();
		// A lane's own reports (no owner message behind them) must not stamp ✅ on its thread root, nor may a
		// `!restart` answer or an apply `notify` line (side posts in a thread whose turn may still run).
		const finishUntracked =
			!isLaneOrigin(row.originKey) &&
			!isTaskOrigin(row.originKey) &&
			!row.originKey.startsWith(MONITOR_ORIGIN_PREFIX) &&
			!row.opRef.endsWith(LOG_COPY_SUFFIX) &&
			!isSideOpRef(row.opRef);
		// Sent while its turn runs: the thread's ⏳ status and progress go on until the turn-end delivery. A peer
		// silence alert, a `!restart` answer and an apply `notify` line answer no turn, so they never finish the
		// thread's status either.
		const keepStatus =
			row.opRef.includes(INTERIM_INFIX) ||
			row.opRef.startsWith(PEER_SILENCE_OP_PREFIX) ||
			row.opRef.startsWith(AMBIGUOUS_NOTICE_OP_PREFIX) ||
			isSideOpRef(row.opRef);
		// The preset names the model behind an answer: a command's answer and a council's posts were not written by it.
		const preset =
			!keepStatus && finishUntracked && !COMMAND_OP_REF.test(row.opRef)
				? resolveOriginPreset(store, config.presets, row.originKey)
				: undefined;
		const presetFooter =
			preset === undefined ? undefined : `프리셋: ${cutMarked(preset.name, 20).replaceAll("_", "_")}`;
		const refreshMonitor = verbatimOpRefMonitor(row.opRef);
		const refreshButton =
			refreshMonitor !== undefined && store.monitors.getMonitor(refreshMonitor)?.refreshButton === true
				? monitorRefreshButton(refreshMonitor)
				: undefined;
		return {
			deliveryId: row.deliveryId,
			originKey: row.originKey,
			threadRef: row.threadRef,
			body: row.body,
			redelivered: row.redelivered,
			finishThreadRefs: store.threadsOfOp(row.originKey, row.opRef),
			// A `queue drop` and a `!stop` re-link their targets (the dropped row; the waiting rows and the stopped
			// turn's rows) to the command op: those threads end 🚫 취소됨, a `/new` keeps finishing its casualties ✅ 완료.
			cancelThreadRefs:
				row.opRef.startsWith("queue:") || row.opRef.startsWith("stop:")
					? store.discardedThreadsOfOp(row.originKey, row.opRef)
					: undefined,
			finishUntracked,
			keepStatus,
			sentParts: row.sentParts,
			replyTs: row.replyTs,
			autoResent: row.autoResent,
			...(presetFooter === undefined ? {} : { presetFooter }),
			...(refreshButton === undefined ? {} : { buttons: [refreshButton] }),
		};
	};
	return (platform: ChatPlatform): DeliverySource => ({
		claimDue: () => store.claimDue(undefined, platform).map(itemOf),
		releaseClaimed: (ids) => store.releaseClaimed(ids),
		repostIsIdempotent: platform === "web",
		takeExpired: () => store.takeExpired(platform).map(itemOf),
		hasHeld: (threadRef, beforeDeliveryId) => store.hasHeldDelivery(threadRef, beforeDeliveryId),
		rowFate: (deliveryId, rowId) => rowFate(store, deliveryId, rowId),
		hasEarlierPending: (threadRef, beforeDeliveryId) => store.hasEarlierPending(threadRef, beforeDeliveryId),
		confirm: (deliveryId) => {
			crash("after_post_before_confirm");
			store.confirmDelivery(deliveryId);
		},
		fail: (deliveryId, error, outcome, sentParts, replyTs) => {
			if (outcome === "ambiguous") {
				// The parts already posted stay on the row: an owner `jabbu-pocket deliveries resend` sends only the rest.
				// Hold and notice commit together: a notice failure leaves the row inflight for boot recovery to retry.
				store.markAmbiguousWithNotice(deliveryId, error, sentParts, replyTs, primaryOwnerUserId(getConfig().channels));
				return true;
			}
			return store.failDelivery(deliveryId, error).state === "expired";
		},
		recordAutoResend: (deliveryId, sentParts, replyTs) => {
			store.markAutoResend(deliveryId, sentParts, replyTs);
		},
		recordProgress: (deliveryId, sentParts, replyTs) => {
			store.markDeliveryProgress(deliveryId, sentParts, replyTs);
		},
		defer: (deliveryId, error, retry) => store.deferDelivery(deliveryId, error, retry).state === "expired",
	});
}
