import { describe, expect, test } from "bun:test";
import { sentAfterOf } from "../src/core/mailbox-stop";

// `sentAfterOf`의 단위 테스트(r68 F3): 같은 밀리초에 온 두 메시지는 잘린 ms로는
// 동등해 보이지만 스노우플레이크 하위 비트가 순서를 가른다.

/** `<channel>:<snowflake>` 형태의 id. 하위 22비트만 다른 두 스노우플레이크는 같은 ms다. */
const id = (flake: bigint): string => `300000000000000001:${flake}`;
const STOP_FLAKE = 1190000000000000000n;
const STOP_MS = Number((STOP_FLAKE >> 22n) + 1_420_070_400_000n);

describe("sentAfterOf", () => {
	test("같은 ms라도 스노우플레이크가 더 크면 stop 이후로 본다 (r68 F3)", () => {
		const sentAt = (): number | undefined => STOP_MS;
		const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
		expect(afterStop(id(STOP_FLAKE + 1n))).toBe(true);
		expect(afterStop(id(STOP_FLAKE))).toBe(false);
		expect(afterStop(id(STOP_FLAKE - 1n))).toBe(false);
	});

	test("ms가 다르면 기존처럼 ms로 비교한다", () => {
		const sentAt = (pid: string): number | undefined =>
			pid === id(STOP_FLAKE) ? STOP_MS : pid === id(STOP_FLAKE + 1n) ? STOP_MS + 1 : STOP_MS - 1;
		const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
		expect(afterStop(id(STOP_FLAKE + 1n))).toBe(true);
		expect(afterStop(id(STOP_FLAKE - 1n))).toBe(false);
	});

	test("편집된 행(#edit:)은 스노우플레이크가 아니라 편집 시각(ms)으로 비교한다", () => {
		const edited = `${id(STOP_FLAKE + 1n)}#edit:2026-12-08T00:00:00.000Z`;
		const sentAt = (pid: string): number | undefined =>
			pid === id(STOP_FLAKE) ? STOP_MS : pid === edited ? STOP_MS + 5000 : undefined;
		const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
		expect(afterStop(edited)).toBe(true);
		const editedBefore = `${id(STOP_FLAKE + 1n)}#edit:2026-12-07T00:00:00.000Z`;
		const sentAtBefore = (pid: string): number | undefined =>
			pid === id(STOP_FLAKE) ? STOP_MS : pid === editedBefore ? STOP_MS - 5000 : undefined;
		expect(sentAfterOf(sentAtBefore, id(STOP_FLAKE))(editedBefore)).toBe(false);
	});

	test("Discord id가 아닌 쪽은 ms 비교로 떨어진다", () => {
		const sentAt = (pid: string): number | undefined => (pid === "m1" ? STOP_MS + 1 : STOP_MS);
		const afterStop = sentAfterOf(sentAt, id(STOP_FLAKE));
		expect(afterStop("m1")).toBe(true);
		expect(afterStop("m2")).toBe(false);
	});

	test("stop 시각을 모르면 어느 쪽도 이후가 아니다", () => {
		const afterStop = sentAfterOf(undefined, id(STOP_FLAKE));
		expect(afterStop(id(STOP_FLAKE + 1n))).toBe(true);
		const unknownStop = sentAfterOf(() => undefined, id(STOP_FLAKE));
		expect(unknownStop(id(STOP_FLAKE + 1n))).toBe(true);
		const noFlake = sentAfterOf(() => undefined, "m1");
		expect(noFlake("m2")).toBe(false);
	});
});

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
		// A `cut-` row is ordered by its original snowflake (r68 F3), so the row kept from the fallback is the one before the stop.
		for (const id of [
			`cut-${DM}:100000000000000000`,
			`${DM}:100000000000000002#edit:bad-time`,
			`${DM}:100000000000000002#handoff`,
		]) {
			const after = sentAfterOf(sentAt({ [stop]: 100 }), stop, createdAt({ [id]: 200 }));
			expect(after(id)).toBe(false);
		}
	});

	test("known send times behave as before: strictly later counts, equal or earlier does not", () => {
		const stop = `${DM}:100000000000000001`;
		const later = `${DM}:100000000000000002`;
		const after = sentAfterOf(sentAt({ [stop]: 100 }), stop);
		expect(sentAfterOf(sentAt({ [stop]: 100, [later]: 200 }), stop)(later)).toBe(true);
		// Main orders two plain Discord ids by snowflake, ms included (r68 F3): equal or earlier needs the ms path.
		const equal = `${later}#edit:2026-12-08T00:00:00.000Z`;
		const earlier = `${later}#edit:2026-12-07T00:00:00.000Z`;
		expect(sentAfterOf(sentAt({ [stop]: 100, [equal]: 100 }), stop)(equal)).toBe(false);
		expect(sentAfterOf(sentAt({ [stop]: 100, [earlier]: 50 }), stop)(earlier)).toBe(false);
		expect(after(`${later}#handoff`)).toBe(false); // no send time at all: unknown stays unknown
	});
});
