import { errorFields } from "../channel/text";
import { type JabbuConfig, peerSilenceMinutes } from "../config";
// Registers the ledger constructors Store calls; without it opening a store fails.
import "../monitors/store-ledgers";
import { MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { COMMAND_OP_REF, type MailboxClock } from "../core/types";
import type { CrashPoint } from "../crash";
import type { Logger } from "../log";
import { redact } from "../redact";
import { type LogChannels, type PeerCallPolicy, Store } from "../store/db";
import type { DeliveryRow, InboundRow } from "../store/db-rows";
import { conflictLogFields } from "../store/inbound-conflict";
import { registerPromises } from "./daemon-promises";

/** The peer call policy of a config: Discord peer bots with `peerSilenceAlert` on; `undefined` (off) otherwise. */
export function peerCallPolicyOf(config: JabbuConfig): PeerCallPolicy | undefined {
	const discord = config.channels.discord;
	if (!discord?.peerBots?.length || peerSilenceMinutes(config) === 0) return undefined;
	return {
		peers: discord.peerBots,
		skipConversations: [discord.logChannelId].filter((id) => id !== undefined),
		ownerUserId: discord.ownerUserId,
		silenceMs: peerSilenceMinutes(config) * 60_000,
	};
}

/** The ledger with the crash hooks and a delivery nudge wired into the state changes that matter. */
export class DaemonStore extends Store {
	constructor(
		path: string,
		private readonly wall: MailboxClock,
		private readonly crash: (point: CrashPoint) => void,
		private readonly nudge: () => void,
		private readonly log: Logger,
		logChannel: LogChannels,
		private readonly timezone: string,
	) {
		super({
			path,
			clock: wall,
			timezone,
			redact,
			logChannel,
			hooks: {
				afterInboundAnswered: () => crash("after_final_before_answered"),
				onDeliveryState: ({ deliveryId, from, to }) => log.info("delivery_state", { id: deliveryId, from, to }),
				onDeliveryConflict: (conflict) => log.warn("delivery_conflict", { ...conflict }),
				onInboundConflict: (conflict) => log.warn("inbound_identity_conflict", conflictLogFields(conflict)),
				onOwnerNoticeUnroutable: ({ originKey, opRef }) =>
					log.warn("owner_notice_unroutable", { origin: originKey, op: opRef }),
				onExpiredDropped: (dropped) => log.warn("expired_dropped", { ids: dropped.map((r) => r.deliveryId) }),
			},
		});
	}

	override markDispatched(...args: Parameters<Store["markDispatched"]>): InboundRow {
		const row = super.markDispatched(...args);
		if (!COMMAND_OP_REF.test(args[1].opRef)) this.crash("after_dispatch"); // a real prompt or steer only
		return row;
	}
	override claimDispatched(...args: Parameters<Store["claimDispatched"]>): InboundRow | undefined {
		const row = super.claimDispatched(...args);
		if (row !== undefined && !COMMAND_OP_REF.test(args[1].opRef)) this.crash("after_dispatch");
		return row;
	}

	override recordAnswer(...args: Parameters<Store["recordAnswer"]>): DeliveryRow[] {
		const rows = super.recordAnswer(...args);
		// A completed real turn ends the origin's failure run and any open provider:limit incident (chat commands and monitor events are not turn successes).
		if (!COMMAND_OP_REF.test(args[0].opRef) && !args[0].originKey.startsWith(MONITOR_ORIGIN_PREFIX)) {
			this.resolveAlertIncidents(`turns:${args[0].originKey}`);
			this.resolveAlertIncidents("provider:limit");
		}
		this.crash("after_answered");
		this.nudge();
		return rows;
	}

	/**
	 * The send was confirmed: a promise in the answer's text ("30분 뒤에 알려드릴게요") is read now, at the instant the
	 * owner has it. Only the first confirm of a row reads it. The read is bookkeeping beside the ledger's confirm
	 * (which the pump already treats as done), so a failure is logged and never fails the confirm.
	 */
	override confirmDelivery(...args: Parameters<Store["confirmDelivery"]>): DeliveryRow {
		const before = this.getDelivery(args[0]);
		const row = super.confirmDelivery(...args);
		if (before !== undefined && before.state !== "confirmed" && row.state === "confirmed") {
			try {
				registerPromises(this, row, this.wall.now(), this.timezone, this.log);
			} catch (error) {
				this.log.warn("promise_register_failed", { id: row.deliveryId, ...errorFields(error) });
			}
		}
		return row;
	}

	/** A running turn's text goes out right away; whether the turn succeeded is judged at its end (no incident reset). */
	override recordInterim(...args: Parameters<Store["recordInterim"]>): DeliveryRow {
		const row = super.recordInterim(...args);
		this.nudge();
		return row;
	}

	override recordTurnFailure(...args: Parameters<Store["recordTurnFailure"]>): DeliveryRow | undefined {
		const row = super.recordTurnFailure(...args);
		if (row) this.nudge();
		return row;
	}
}
