// The dashboard's usage log: one line per page or detail read; snapshot polls, which repeat every few seconds per
// open tab, are counted per kind and view and written as one summary line by `flush` (hourly and at stop).

export const POLL_SUMMARY_MS = 60 * 60_000;

export interface RequestLog {
	/** Usage count only: the kind and a view name, never the origin, id or card of the request. */
	heard(kind: string, view?: string): void;
	/** Writes the polls counted since the last flush (nothing when there were none) and starts a new window. */
	flush(): void;
}

export function requestLog(write: (line: string) => void, now: () => number): RequestLog {
	const polls = new Map<string, number>();
	let since = now();
	return {
		heard(kind, view) {
			const shown = view === undefined ? undefined : /^[a-z_-]{1,32}$/.test(view) ? view : "other";
			if (kind === "snapshot" || kind === "snapshot_hidden") {
				const key = `${kind}:${shown ?? "-"}`;
				polls.set(key, (polls.get(key) ?? 0) + 1);
				return;
			}
			write(`dashboard_request kind=${kind}${shown === undefined ? "" : ` view=${shown}`}\n`);
		},
		flush() {
			if (polls.size > 0) {
				const counts = [...polls].map(([key, count]) => `${key}=${count}`).join(" ");
				write(`dashboard_request_summary window_s=${Math.round((now() - since) / 1000)} ${counts}\n`);
				polls.clear();
			}
			since = now();
		},
	};
}
