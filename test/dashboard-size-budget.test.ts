import { describe, expect, test } from "bun:test";
import { PAGE_CSS } from "../src/dashboard/assets";
import { SCRIPT } from "../src/dashboard/html";

// Budgets and their measured baseline live in docs/performance.md. Raise a budget only by editing that page in the same change.
const KIB = 1024;
// 2026-11-26 T-20261126-01: raised for headless TASK panel (12/64 -> 12.5/68 KiB).
// 2026-11-27 UX benchmark (P0-P2): raised to 13.5 / 70 KiB (no docs/performance.md in repo).
// 2026-11-27 ops UX: raised script budget to 74 KiB for idle inbox pulse, peer health/alerts, bot filters, channel names.
// 2026-11-27 P0 upgrade: raised budgets to 14.5 / 77.5 KiB for host metrics rail, quota grid, and active turns cards.
// 2026-11-28 channel strip + lane board: raised script budget to 79.5 KiB for persistent channel strip, lane-only cards, land badges, and peer TASK/lane views.
// 2026-12-02 dashboard UI/UX: raised script budget to 80 KiB for the folded flow card's TASK-title hint (the folded summary now names what the chain did).
// 2026-12-02 Pulso visual refresh: raised style budget to 15.5 KiB for hero KPI contour glows, floating mobile pill dock, and thick meter polish.
// 2026-12-04 inbox conversations: raised script budget to 80.5 KiB for the conversation rows (unread signature, turn-detail opening, stack link).
// 2026-12-07 live rail worker pool: raised script budget to 81 KiB for multi-host dispatch pool nodes in the live status rail.
// 2026-12-08 UP-11 2차 fswatch: raised script budget to 81.5 KiB for monitor checkError badge and monitor-model helpers.
const STYLE_GZIP_BUDGET = 15.5 * KIB;
const SCRIPT_GZIP_BUDGET = 81.5 * KIB;

describe("dashboard size budget", () => {
	// The page's script and style ship as cached assets, but a first load still pays for them, so they carry the budget.
	test("the page style stays within its gzip budget", () => {
		expect(Bun.gzipSync(PAGE_CSS).length).toBeLessThanOrEqual(STYLE_GZIP_BUDGET);
	});

	test("the page script stays within its gzip budget", () => {
		expect(Bun.gzipSync(SCRIPT).length).toBeLessThanOrEqual(SCRIPT_GZIP_BUDGET);
	});
});
