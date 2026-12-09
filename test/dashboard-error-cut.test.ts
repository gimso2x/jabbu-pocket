import { expect, test } from "bun:test";
import { cleanError } from "../src/dashboard/section-cache";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test("a card error cut that lands inside an emoji drops the whole emoji, not half of it", () => {
	expect(cleanError(`${"x".repeat(199)}😀tail`)).not.toMatch(LONE);
});
