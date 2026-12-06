import { expect, test } from "bun:test";
import { usd } from "../src/turn/turn-cap";

// Tiny positive amounts below 1e-6 rendered as "$0." (toFixed(6) then trailing-zero strip) (a268).
test("usd renders tiny sub-cent amounts without a bare $0.", () => {
	expect(usd(4e-7)).toBe("$4.0e-7");
	expect(usd(1e-9)).toBe("$1.0e-9");
	expect(usd(0)).toBe("$0.00");
	expect(usd(0.000001)).toBe("$0.000001");
	expect(usd(0.5)).toBe("$0.50");
	expect(usd(12.345)).toBe("$12.35");
});
