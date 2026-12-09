import { describe, expect, test } from "bun:test";
import { PAGE_CSS } from "../src/dashboard/assets";
import { SCRIPT } from "../src/dashboard/html";
import { SCRIPT_GZIP_BUDGET, STYLE_GZIP_BUDGET } from "./helpers/dashboard-budget";

describe("dashboard size budget", () => {
	// The page's script and style ship as cached assets, but a first load still pays for them, so they carry the budget.
	test("the page style stays within its gzip budget", () => {
		expect(Bun.gzipSync(PAGE_CSS).length).toBeLessThanOrEqual(STYLE_GZIP_BUDGET);
	});

	test("the page script stays within its gzip budget", () => {
		expect(Bun.gzipSync(SCRIPT).length).toBeLessThanOrEqual(SCRIPT_GZIP_BUDGET);
	});
});
