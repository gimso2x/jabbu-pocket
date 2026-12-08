import { type DaemonContext, postThreadNotices } from "./daemon-context";
import { RESTART_NOTICE_STALE_MS, RESTART_NOTICE_TEXT, takeRestartMarker } from "./restart-notice";

/**
 * Consumes the drain marker: "back" at the next start (a marker older than {@link RESTART_NOTICE_STALE_MS} is an
 * unrelated leftover and is dropped silently), "cancelled" when the drain ends without a restart. Split out of
 * `daemon.ts`, which is at its LOC limit.
 */
export function announceRestartMarker(ctx: DaemonContext, kind: "back" | "cancelled"): void {
	const { config } = ctx.options;
	const marker = takeRestartMarker(config.homeDir, (reason) =>
		ctx.log.info("restart_notice_dropped", { kind, reason }),
	);
	if (marker === undefined) return;
	const age = ctx.clock.now() - marker.at;
	if (config.restartNotice === false || age > RESTART_NOTICE_STALE_MS) {
		ctx.log.info("restart_notice_dropped", { kind, age_ms: age });
		return;
	}
	ctx.log.info("restart_notice", { kind, threads: marker.threads.length });
	postThreadNotices(ctx, marker.threads, RESTART_NOTICE_TEXT[kind]);
}
