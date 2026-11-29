import { describe, expect, test } from "bun:test";
import { maskPersonal } from "../src/redact";

// The shapes as one global alternation (address, resident number, mobile, landline), the reference the scan must equal.
const REFERENCE = new RegExp(
	[
		String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+`,
		String.raw`(?<!\d)\d{6}-[1-4]\d{6}(?!\d)`,
		String.raw`(?<!\d)01[016789][- ]?\d{3,4}[- ]?\d{4}(?!\d)`,
		String.raw`(?<!\d)0[2-6]\d?[- ]\d{3,4}[- ]\d{4}(?!\d)`,
	].join("|"),
	"g",
);
const reference = (text: string): string => text.replace(REFERENCE, "[PII]");

describe("maskPersonal", () => {
	test("an address that starts where the previous match ended is still masked", () => {
		expect(maskPersonal("x@a.com+y@b.com")).toBe("[PII][PII]");
		expect(maskPersonal("a@b.c_d@e.f")).toBe("[PII][PII]");
		expect(maskPersonal("01012345678@a.bc")).toBe("[PII]");
		expect(maskPersonal("900101-1234567x@a.bc 010-1234-5678")).toBe("[PII] [PII]");
	});

	test("a long local part is masked whole, and a long run with no address is left as it is", () => {
		const local = "a".repeat(5000);
		expect(maskPersonal(`${local}@host.io`)).toBe("[PII]");
		expect(maskPersonal(`${local}@`)).toBe(`${local}@`);
		expect(maskPersonal(`${local} x@y.zz`)).toBe(`${local} [PII]`);
	});

	test("matches the one-alternation reference on seeded random text", () => {
		const pieces = [
			..."aZ01._%+-@ /\n한9é０",
			"x@y.zz",
			"01012345678",
			"010-1234-5678",
			"02-123-4567",
			"900101-1234567",
			"a@b.c",
			"@@",
			".com",
			"1234",
		];
		let seed = 151;
		const next = (): number => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};
		for (let i = 0; i < 20000; i++) {
			let text = "";
			for (let k = 1 + Math.floor(next() * 40); k > 0; k--) text += pieces[Math.floor(next() * pieces.length)];
			expect(maskPersonal(text)).toBe(reference(text));
		}
	});

	test("a long unbroken run takes linear time", () => {
		const started = performance.now();
		for (const text of ["a".repeat(300_000), `${"1".repeat(300_000)}@`, "-.".repeat(150_000), "a@".repeat(150_000)]) {
			expect(maskPersonal(text)).toBe(text);
		}
		// The regex it replaced took about 6s for the first input alone on this size class.
		expect(performance.now() - started).toBeLessThan(3000);
	});
});
