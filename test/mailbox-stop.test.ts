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
