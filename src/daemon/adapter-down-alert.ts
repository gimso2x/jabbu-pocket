// Edge-triggered owner alert for a chat adapter that stays disconnected: one line once `down`/`connecting` has
// held for 5 minutes, one recovery line when it comes back — the recovery line only if the down line actually went
// out. Shorter reconnects stay silent. The state machine is pure (fake-clock testable); delivery lives in
// daemon/feature-health.ts.

/** A connection must stay disconnected this long before the down alert fires. */
export const ADAPTER_DOWN_ALERT_MS = 300_000;

/** The heartbeat connection stamp (`stampDiscordState`). */
interface ConnectionStamp {
	state: "up" | "down" | "connecting";
	since: number;
}

/** The next owed alert with its one-line owner text; undefined when nothing is owed. */
export interface AdapterDownNotice {
	kind: "down" | "recovered";
	text: string;
}

/**
 * Pure state machine over the heartbeat stamp: remembers whether the down line went out and when the outage began,
 * so the recovery line names the outage length even after the stamp has flipped to "up". Only a posted line flips
 * the edge; a failed post leaves the same kind owed, so delivery retries without duplicating.
 */
export class AdapterDownAlert {
	#notified = false;
	#downSince: number | undefined;

	/** Judges one beat: fires "down" once past the threshold, "recovered" once after an announced outage. */
	beats(stamp: ConnectionStamp, now: number): AdapterDownNotice | undefined {
		if (stamp.state === "up") {
			if (!this.#notified || this.#downSince === undefined) return undefined;
			return {
				kind: "recovered",
				text: `[복구] 어댑터 연결 ${Math.max(1, Math.round((now - this.#downSince) / 60_000))}분 만에 복구됨`,
			};
		}
		this.#downSince = stamp.since;
		const silentMs = now - stamp.since;
		if (this.#notified || silentMs < ADAPTER_DOWN_ALERT_MS) return undefined;
		return {
			kind: "down",
			text: `[ALERT] 어댑터 연결 ${Math.max(1, Math.round(silentMs / 60_000))}분째 끊김 (${stamp.state}) — 복구 시 1회 알림`,
		};
	}

	/** Settles a delivery attempt: a posted down arms recovery, a posted recovery re-arms a fresh outage. */
	settle(kind: AdapterDownNotice["kind"], posted: boolean): void {
		if (!posted) return;
		if (kind === "down") this.#notified = true;
		else {
			this.#notified = false;
			this.#downSince = undefined;
		}
	}
}
