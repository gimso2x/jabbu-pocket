import { describe, expect, test } from "bun:test";
import { sentAfterOf } from "../src/core/mailbox-stop";

const DM = "200000000000000001";

describe("sentAfterOf (r63 approval F1+F2+F4)", () => {
	const sentAt = (times: Record<string, number>) => (id: string) => times[id];
	const createdAt = (times: Record<string, number>) => (id: string) => times[id];

	test("a live-only row (web, lane steer, slash) falls back to its ingest time", () => {
		const stop = `${DM}:100000000000000001`;
		const after = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({}));
		for (const id of ["w_0123456789abcdef:1", "lane:work:steer:1", "slash:300000000000000001:abcdef"]) {
			expect(after(id)).toBe(false); // no ingest time recorded: unknown stays unknown
			const withIngest = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 200 }));
			expect(withIngest(id)).toBe(true); // ingested after the stop was sent: the stop is stale for it
			const before = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 50 }));
			expect(before(id)).toBe(false); // ingested before the stop was sent: the stop applies
		}
	});

	test("the stop's own time never falls back to ingest time (#1412 guard)", () => {
		// A web !stop arrived at 500, after the root was sent at 200 — but its send time is unknown, so the stop
		// applies. Falling back to the stop's arrival time would make it look fresh only when the root is older.
		const webStop = "w_0123456789abcdef:2";
		const root = `${DM}:100000000000000002`;
		const after = sentAfterOf(sentAt({ [root]: 600 }), webStop, createdAt({ [webStop]: 500 }));
		expect(after(root)).toBe(false);
		// The mirror: a root sent at 200, a web stop that arrived at 500 — still applies, for the same reason.
		const afterEarly = sentAfterOf(sentAt({ [root]: 200 }), webStop, createdAt({ [webStop]: 500 }));
		expect(afterEarly(root)).toBe(false);
	});

	test("a Discord-derived id without a send time never falls back", () => {
		const stop = `${DM}:100000000000000001`;
		for (const id of [
			`cut-${DM}:100000000000000002`,
			`${DM}:100000000000000002#edit:bad-time`,
			`${DM}:100000000000000002#handoff`,
		]) {
			const after = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 200 }));
			expect(after(id)).toBe(false);
		}
	});

	test("known send times behave as before: strictly later counts, equal or earlier does not", () => {
		const stop = `${DM}:100000000000000001`;
		const after = sentAfterOf(sentAt({ [stop]: 100 }), stop);
		const later = `${DM}:100000000000000002`;
		expect(sentAfterOf(sentAt({ [stop]: 100, [later]: 200 }), stop)(later)).toBe(true);
		expect(sentAfterOf(sentAt({ [stop]: 100, [later]: 100 }), stop)(later)).toBe(false);
		expect(sentAfterOf(sentAt({ [stop]: 100, [later]: 50 }), stop)(later)).toBe(false);
		expect(after(later)).toBe(false); // no send time at all: unknown stays unknown
	});
});
