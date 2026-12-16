import type { ThreadActivity } from "../channel/port";
import { THREAD_ARCHIVE_SWEEP_MS } from "./daemon-constants";
import type { DaemonContext } from "./daemon-context";

/**
 * 유휴 Discord 스레드 자동 보관 스윕(`channels.discord.idleThreadArchive`). 보관만 하고 잠그거나 지우지 않는다.
 *
 * `ask` 카드·비밀 모달은 따로 보지 않는다: 둘 다 턴이 도는 동안에만 기다리므로 보호 (a)(대기·진행 중 inbound, mailbox busy)가
 * 덮고, 카드를 올리는 일 자체가 새 메시지라 활동 시각을 갱신한다.
 * 수명 상한은 두지 않는다: 멈춘 행이 보호를 계속 유지해도 최악은 Discord의 24시간 자동 보관(지금 동작과 같음)이다.
 */
export class DaemonThreadArchiveSweep {
	readonly #ctx: DaemonContext;
	#lastSweepAt: number | undefined;
	#inFlight: Promise<void> | undefined;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	maybeSweep(): Promise<void> {
		// A previous sweep is still running: skip this tick instead of waiting on it.
		if (this.#inFlight !== undefined) return Promise.resolve();
		const cfg = this.#ctx.options.config.channels.discord?.idleThreadArchive;
		if (cfg === undefined) return Promise.resolve();
		const now = this.#ctx.clock.now();
		if (this.#lastSweepAt !== undefined && now - this.#lastSweepAt < THREAD_ARCHIVE_SWEEP_MS) return Promise.resolve();
		this.#lastSweepAt = now;
		const run: Promise<void> = this.#sweep(now, cfg)
			.catch((error: unknown) => this.#ctx.log.warn("idle_thread_archive_sweep_failed", { error: String(error) }))
			.finally(() => {
				if (this.#inFlight === run) this.#inFlight = undefined;
			});
		this.#inFlight = run;
		return run;
	}

	async #sweep(now: number, cfg: { hours: number; dryRun?: boolean }): Promise<void> {
		const ctx = this.#ctx;
		const store = ctx.store;
		if (store === undefined || !ctx.adapters.has("discord")) return;
		const port = ctx.channels.get("discord");
		if (port.idleThreadCandidates === undefined) return;
		let candidates: ThreadActivity[];
		try {
			candidates = await port.idleThreadCandidates();
		} catch (error) {
			ctx.log.warn("idle_thread_archive_sweep_failed", { error: String(error) });
			return;
		}
		const hoursMs = cfg.hours * 3_600_000;
		let archived = 0;
		for (const candidate of candidates) {
			const facts = store.threadArchiveActivity(candidate.threadRef);
			const lastActivity = Math.max(
				candidate.activityAt,
				facts.lastInboundAt ?? Number.NEGATIVE_INFINITY,
				facts.lastDeliveryAt ?? Number.NEGATIVE_INFINITY,
			);
			if (now - lastActivity < hoursMs) continue;
			if (this.#isProtected(candidate, facts)) continue;
			if (cfg.dryRun === true) {
				ctx.log.info("idle_thread_archive_candidate", {
					thread_id: candidate.ref.messageId,
					idle_minutes: Math.floor((now - lastActivity) / 60_000),
				});
				continue;
			}
			if (port.threadActivity === undefined || port.archiveThread === undefined) continue;
			// Re-check right before the PATCH: the list is stale by now (a new message, a manual unarchive, new work).
			let current: ThreadActivity | undefined;
			try {
				current = await port.threadActivity(candidate.ref);
			} catch (error) {
				ctx.log.warn("idle_thread_archive_recheck_failed", {
					thread_id: candidate.ref.messageId,
					error: String(error),
				});
				continue;
			}
			if (current === undefined) continue;
			if (current.lastMessageId !== candidate.lastMessageId || current.archiveTimestamp !== candidate.archiveTimestamp)
				continue;
			if (this.#isProtected(candidate, store.threadArchiveActivity(candidate.threadRef))) continue;
			try {
				await port.archiveThread(candidate.ref);
				archived++;
			} catch (error) {
				ctx.log.warn("idle_thread_archive_failed", { thread_id: candidate.ref.messageId, error: String(error) });
			}
		}
		if (archived > 0) ctx.log.info("idle_threads_archived", { count: archived });
	}

	/** Any live work or open button keeps the thread: the worst case of over-protecting is Discord's own 24h archive. */
	#isProtected(
		candidate: ThreadActivity,
		facts: { activeInbound: boolean; activeDelivery: boolean; originKeys: string[] },
	): boolean {
		const store = this.#ctx.store;
		if (store === undefined) return true;
		const busy = new Set(this.#ctx.router?.busyOrigins() ?? []);
		if (facts.activeInbound || facts.originKeys.some((key) => busy.has(key))) return true;
		if (facts.activeDelivery) return true;
		const lane = store.getLaneByThread(candidate.threadRef);
		if (lane !== undefined) {
			if (lane.status !== "closed") return true;
			// A closed lane keeps its Outcome/merge buttons alive until it landed or was discarded and posted its card.
			const land = lane.meta.land;
			if (land === undefined || (land.state !== "landed" && land.state !== "discarded") || land.cardTs === undefined)
				return true;
		}
		if (store.tasks.getByThread(candidate.threadRef).some((row) => row.status !== "done")) return true;
		if (store.followups.openCount(candidate.threadRef) > 0) return true;
		return store.hasPendingApprovalForThread(candidate.threadRef, candidate.ref.threadId ?? candidate.ref.messageId);
	}
}
