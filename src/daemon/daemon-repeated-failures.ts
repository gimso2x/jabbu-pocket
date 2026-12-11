import { oneLine } from "../channel/text";
import type { LogFields, Logger } from "../log";
import { redact } from "../redact";
import type { Store } from "../store/db";
import { type DaemonContext, ownerTarget } from "./daemon-context";
import { postOwnerNotice } from "./daemon-owner-post";

/**
 * Background work that retries on its own and only logs a failure: the owner hears nothing while the same failure
 * piles up (12-10 oci2: `wiki_note_failed` 105 and `records_commit_failed` 48 in 22 hours, found by a nightly review).
 * The event name → what the owner reads.
 */
const WATCHED: Readonly<Record<string, string>> = {
	wiki_note_failed: "위키 세션 노트 쓰기",
	records_commit_failed: "[TASK] 기록 저장소 커밋",
};

/** Occurrences within `REPEAT_WINDOW_MS` that make a failure a standing one (a one-off retry failure stays quiet). */
export const REPEAT_THRESHOLD = 3;
export const REPEAT_WINDOW_MS = 3 * 60 * 60_000;

export interface RepeatedFailureDeps {
	store: () => Pick<Store, "recordAlertIncident" | "resolveAlertIncidents"> | undefined;
	clock: { now(): number };
	/** The un-watched logger: this class's own lines must not be observed again. */
	log: Logger;
	/** The owner notice poster, or undefined when no owner channel is routable now (nothing is recorded then). */
	post: () => ((scope: string, text: string) => void) | undefined;
}

/**
 * Counts watched warnings per event in a sliding window. From `REPEAT_THRESHOLD` within `REPEAT_WINDOW_MS` the owner is
 * told through the shared alert incident (`repeat:<event>`, 24h repeat suppression). A burst after a quiet window
 * resolves the old incident first, so a failure that comes back is told again.
 */
export class RepeatedFailureAlerts {
	readonly #deps: RepeatedFailureDeps;
	readonly #seen = new Map<string, number[]>();

	constructor(deps: RepeatedFailureDeps) {
		this.#deps = deps;
	}

	observe(event: string, fields: LogFields | undefined): void {
		if (!Object.hasOwn(WATCHED, event)) return;
		const label = WATCHED[event];
		const now = this.#deps.clock.now();
		const scope = `repeat:${event}`;
		const store = this.#deps.store();
		const previous = this.#seen.get(event) ?? [];
		const recent = previous.filter((at) => now - at < REPEAT_WINDOW_MS);
		recent.push(now);
		this.#seen.set(event, recent);
		try {
			if (recent.length === 1 && previous.length > 0) store?.resolveAlertIncidents(scope);
			if (recent.length < REPEAT_THRESHOLD || store === undefined) return;
			const post = this.#deps.post();
			if (post === undefined) return;
			const incident = store.recordAlertIncident(scope, event, now);
			if (!incident.notify) return;
			this.#deps.log.warn("repeated_failure_notified", { event, recent: recent.length, count: incident.count });
			const error = typeof fields?.error === "string" ? oneLine(redact(fields.error), 160) : "알 수 없음";
			const again = incident.count > 1 ? ` (24시간 넘게 이어짐, ${incident.count}번째 알림)` : "";
			post(
				scope,
				`⚠️ [자가보고] ${label}이(가) 최근 ${REPEAT_WINDOW_MS / 3_600_000}시간에 ${recent.length}번 실패했습니다${again}. ` +
					`스스로 다시 시도하지만 같은 실패가 이어지고 있습니다. 로그 이벤트 \`${event}\`\n마지막 오류: ${error}`,
			);
		} catch (error) {
			this.#deps.log.warn("repeated_failure_incident_failed", { event, error: String(error) });
		}
	}
}

/** The daemon's logger: `inner`, with its watched warnings counted toward an owner notice. */
export function watchRepeatedFailures(ctx: DaemonContext, inner: Logger): Logger {
	const alerts = new RepeatedFailureAlerts({
		store: () => ctx.store,
		clock: ctx.clock,
		log: inner,
		post: () => {
			const owner = ownerTarget(ctx, "repeated_failure");
			return owner && ((scope, text) => void postOwnerNotice(ctx, owner, scope, text));
		},
	});
	return watchWarnings(inner, (event, fields) => alerts.observe(event, fields));
}

/** `inner` with every `warn` also shown to `observe` (after it is written). */
export function watchWarnings(inner: Logger, observe: (event: string, fields: LogFields | undefined) => void): Logger {
	return {
		debug: (event, fields) => inner.debug(event, fields),
		info: (event, fields) => inner.info(event, fields),
		error: (event, fields) => inner.error(event, fields),
		warn: (event, fields) => {
			inner.warn(event, fields);
			observe(event, fields);
		},
	};
}
