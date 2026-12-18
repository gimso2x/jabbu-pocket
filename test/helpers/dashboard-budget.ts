// The dashboard's shipped-asset gzip budgets, in one place: `test/dashboard-size-budget.test.ts` and
// `test/dashboard-assets.test.ts` measure the same strings, so a second copy of these numbers drifts and fails on
// the stale side. Raise a budget only together with a dated line here saying what it bought.
const KIB = 1024;

// 2026-11-26 T-20261126-01: raised for headless TASK panel (12/64 -> 12.5/68 KiB).
// 2026-11-27 UX benchmark (P0-P2): raised to 13.5 / 70 KiB.
// 2026-11-27 ops UX: raised script budget to 74 KiB for idle inbox pulse, peer health/alerts, bot filters, channel names.
// 2026-11-27 P0 upgrade: raised budgets to 14.5 / 77.5 KiB for host metrics rail, quota grid, and active turns cards.
// 2026-11-28 channel strip + lane board: raised script budget to 79.5 KiB for persistent channel strip, lane-only cards, land badges, and peer TASK/lane views.
// 2026-12-02 dashboard UI/UX: raised script budget to 80 KiB for the folded flow card's TASK-title hint.
// 2026-12-02 Pulso visual refresh: raised style budget to 15.5 KiB for hero KPI contour glows, floating mobile pill dock, and thick meter polish.
// 2026-12-04 inbox conversations: raised script budget to 80.5 KiB for the conversation rows (unread signature, turn-detail opening, stack link).
// 2026-12-07 live rail worker pool: raised script budget to 81 KiB for multi-host dispatch pool nodes in the live status rail.
// 2026-12-08 UP-11 2차: raised script budget to 81.5 KiB for monitor checkError badge and monitor-model helpers.
// 2026-12-10 dashboard direct approval actions: the approval panel's live buttons, CSRF fetch and text reply client
//   fit under the existing 81.5 KiB (served asset 82,158 B at gzip level 9), so the budget stays put.
// 2026-12-10 flow meter + inbox bot strip: the inbox head's per-bot state pills (shared peerState) and the open
//   flow card's progress meter (+272 B) fit under the 2026-12-11 OpenBoard budget below.
// 2026-12-11 OpenBoard upgrade: raised the style budget to 17 KiB for space accents, the space rail, pinned list,
//   view toolbar, collapsed sidebar, compact density, kanban grids and the history timeline; the script to 84.5 KiB
//   for the openboard client (spaces, pins, density, layout, keys) and the shipped timeline/kanban renderers.
// 2026-12-18 TASK path removal: the TASK/flow views left the page, so the budgets drop to the measured sizes
//   (style 14.92 KiB, script 66.21 KiB at gzip level 6) plus a small margin.
export const STYLE_GZIP_BUDGET = 15 * KIB;
export const SCRIPT_GZIP_BUDGET = 66.5 * KIB;
