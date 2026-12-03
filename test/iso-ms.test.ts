import { expect, test } from "bun:test";
import { parseIsoMs } from "../src/tasks/iso-ms";

// Engines normalize impossible ISO dates (2026-02-31 → 3월 3일); parseIsoMs must reject them (a382).
test("parseIsoMs rejects impossible and non-ISO dates", () => {
	expect(parseIsoMs("2026-02-31T10:00:00Z")).toBeUndefined();
	expect(parseIsoMs("2026-02-30T10:00:00Z")).toBeUndefined();
	expect(parseIsoMs("2026-02-29T10:00:00Z")).toBeUndefined();
	expect(parseIsoMs("2024-02-30T10:00:00Z")).toBeUndefined();
	expect(parseIsoMs("2026-13-01T00:00:00Z")).toBeUndefined();
	expect(parseIsoMs("June 5 2026")).toBeUndefined();
	expect(parseIsoMs("")).toBeUndefined();
});

test("parseIsoMs keeps valid ISO timestamps", () => {
	expect(parseIsoMs("2026-11-27T04:30:00Z")).toBe(Date.UTC(2026, 10, 27, 4, 30));
	expect(parseIsoMs("2024-02-29T10:00:00Z")).toBe(Date.UTC(2024, 1, 29, 10));
	expect(parseIsoMs("2026-11-27")).toBe(Date.UTC(2026, 10, 27));
	expect(parseIsoMs("2026-10-26T15:35:00+09:00")).toBe(Date.parse("2026-10-26T15:35:00+09:00"));
});
