/** The `timezone`, `now` and `contextMap` fields of a task prompt, from the dispatch deps. */
export function promptClockOf(deps: { timezone: string; now(): number; contextMap?: string }) {
	return {
		timezone: deps.timezone,
		now: deps.now(),
		...(deps.contextMap === undefined ? {} : { contextMap: deps.contextMap }),
	};
}
