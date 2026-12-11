import { expect, test } from "bun:test";
import { message } from "../src/dashboard/section";

const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test("a section error cut that lands inside an emoji drops the whole emoji, not half of it", () => {
	expect(message(new Error(`${"x".repeat(199)}😀tail`))).not.toMatch(LONE);
});
