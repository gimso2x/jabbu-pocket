/**
 * OpenBoard-style layer of the page stylesheet: space accents (WCAG AA in light and dark), the space rail, pinned list,
 * view toolbar, collapsed sidebar, compact density, inbox/lane kanban grids, the status-history timeline, and the
 * narrow-screen rules that turn those rails back into one scrolling row. Appended to `PAGE_CSS` (assets.ts).
 */

/** `--ob-accent`/`--ob-accent-soft` per space, light and dark: each pair clears 4.5:1 on its own surface. */
const LIGHT_ACCENTS: Record<string, [string, string]> = {
	all: ["#3E4239", "#F5F5F1"],
	self: ["#456000", "#ECFCCB"],
	indigo: ["#3730A3", "#E0E7FF"],
	amber: ["#92400E", "#FFEDD5"],
	teal: ["#115E59", "#CCFBF1"],
	rose: ["#9F1239", "#FFE4E6"],
};

const DARK_ACCENTS: Record<string, [string, string]> = {
	all: ["#C5C8BE", "#21241E"],
	self: ["#D4F268", "#212B14"],
	indigo: ["#A5B4FC", "#1E1B4B"],
	amber: ["#FCD34D", "#351E10"],
	teal: ["#5EEAD4", "#042F2E"],
	rose: ["#FDA4AF", "#3B0A1E"],
};

/**
 * The six space rules of one palette, rooted at `scope`. The page's chosen theme has to carry the whole palette, so the
 * dark one is written twice — once for a dark system, once for a forced `data-theme="dark"` on a light system — and
 * both roots outrank the light `:root[data-space=…]` rules by that extra attribute.
 */
const paletteRules = (scope: string, accents: Record<string, [string, string]>): string =>
	Object.entries(accents)
		.map(([space, [accent, soft]]) => `${scope}[data-space="${space}"]{--ob-accent:${accent};--ob-accent-soft:${soft}}`)
		.join("\n");

export const OPENBOARD_STYLE = `
:root{--ob-accent:#456000;--ob-accent-soft:#ECFCCB}
${paletteRules(":root", LIGHT_ACCENTS)}
@media (prefers-color-scheme: dark) {
:root:not([data-theme="light"]){--ob-accent:#D4F268;--ob-accent-soft:#212B14}
${paletteRules(':root:not([data-theme="light"])', DARK_ACCENTS)}
}
:root[data-theme="dark"]{--ob-accent:#D4F268;--ob-accent-soft:#212B14}
${paletteRules(':root[data-theme="dark"]', DARK_ACCENTS)}

/* Space rail, pins and the view toolbar: the same geometry as a nav item, one accent per space. */
.ob-spaces { display: flex; flex-wrap: wrap; gap: var(--sp-half); padding: var(--sp-half) 0 var(--sp-2); }
.ob-space { display: flex; align-items: center; gap: var(--sp-2); flex: 1 1 100%; min-width: 0; height: 28px; padding: 0 var(--sp-2); border: 1px solid transparent; border-radius: var(--r-m); background: none; color: var(--c-text-2); font-size: var(--fs-sub); font-weight: 600; text-align: left; }
.ob-space:hover { background: var(--c-hover); }
.ob-space[aria-pressed="true"] { border-color: var(--ob-accent); background: var(--ob-accent-soft); color: var(--ob-accent); }
.ob-space-key { display: inline-flex; align-items: center; justify-content: center; flex: none; min-width: 16px; height: 16px; border: 1px solid var(--c-line); border-radius: var(--r-xs); background: var(--c-bg); font-size: var(--fs-caption); font-variant-numeric: tabular-nums; color: var(--c-text-3); }
.ob-space-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ob-space-n { flex: none; font-size: var(--fs-caption); font-variant-numeric: tabular-nums; color: var(--c-text-3); }
.ob-space-n.is-warn { color: var(--c-warning-tint-text); font-weight: 700; }
.ob-pins { display: flex; flex-direction: column; gap: var(--sp-half); padding: 0 0 var(--sp-2); }
.ob-pins-head { display: flex; align-items: center; gap: var(--sp-1); padding: 0 var(--sp-2); font-size: var(--fs-caption); font-weight: 700; color: var(--c-text-3); }
.ob-pin { display: flex; align-items: center; gap: var(--sp-1); min-width: 0; border-radius: var(--r-s); }
.ob-pin:hover { background: var(--c-hover); }
.ob-pin-open { flex: 1 1 auto; min-width: 0; height: 26px; padding: 0 var(--sp-1); line-height: 26px; font-size: var(--fs-caption); color: var(--c-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ob-pin-x { flex: none; width: 20px; height: 20px; border-radius: var(--r-xs); color: var(--c-text-3); line-height: 1; }
.ob-pin-x:hover { background: var(--c-hover); color: var(--c-text-1); }
.ob-toolbar { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--sp-1); margin-left: auto; }
.ob-seg { height: 26px; padding: 0 var(--sp-2); border: 1px solid var(--c-line); border-radius: var(--r-pill); background: var(--c-bg); font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-2); }
.ob-seg:hover { background: var(--c-hover); }
.ob-seg[aria-pressed="true"] { border-color: var(--ob-accent); background: var(--ob-accent-soft); color: var(--ob-accent); }
.ob-tool-sep { width: 1px; height: 18px; background: var(--c-line-strong); }
.ob-space-chip { display: inline-flex; align-items: center; gap: var(--sp-1); height: 26px; padding: 0 var(--sp-1) 0 var(--sp-2); border-radius: var(--r-pill); background: var(--ob-accent-soft); color: var(--ob-accent); font-size: var(--fs-caption); font-weight: 700; }
.ob-chip-x { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: var(--r-pill); line-height: 1; color: inherit; }
.ob-side-toggle { display: inline-flex; align-items: center; gap: var(--sp-1); height: 28px; padding: 0 var(--sp-2); border: 1px solid var(--c-line); border-radius: var(--r-m); background: var(--c-bg); font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-2); }
.ob-side-toggle { width: 100%; margin-bottom: var(--sp-1); justify-content: space-between; }
.pin-btn { display: inline-flex; align-items: center; gap: var(--sp-1); height: 28px; padding: 0 var(--sp-2); border: 1px solid var(--c-line); border-radius: var(--r-m); background: var(--c-bg); font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-2); }
.pin-btn[aria-pressed="true"] { border-color: var(--ob-accent); background: var(--ob-accent-soft); color: var(--ob-accent); }

/* Collapsed sidebar: icons and counts stay, labels fold away; the top bar keeps a way back. */
@media (min-width: 1024px) {
  .topbar .ob-side-toggle { display: none; }
  body.sidebar-collapsed .shell { grid-template-columns: 60px minmax(0, 1fr); }
  body.sidebar-collapsed.detail-open .shell { grid-template-columns: 60px minmax(0, 1fr) minmax(380px, 34%); }
  body.sidebar-collapsed.detail-open.detail-trace .shell { grid-template-columns: 60px minmax(0, 1fr) minmax(560px, 52%); }
  body.sidebar-collapsed .sidenav { padding: var(--sp-2) var(--sp-1); }
  body.sidebar-collapsed .nav-item { justify-content: center; padding: 0; }
  body.sidebar-collapsed .nav-item > span:first-child, body.sidebar-collapsed .ob-spaces, body.sidebar-collapsed .ob-pins,
  body.sidebar-collapsed .sidenav .ob-side-toggle > span, body.sidebar-collapsed .sidenav .ob-side-toggle > kbd, body.sidebar-collapsed .nav-foot { display: none; }
  body.sidebar-collapsed .sidenav .ob-side-toggle { justify-content: center; padding: 0; }
}
@media (max-width: 1023px) {
  .sidenav .ob-side-toggle, .topbar .ob-side-toggle > kbd { display: none; }
  body.sidebar-collapsed .sidenav { display: none; }
  .ob-spaces { flex-wrap: nowrap; overflow-x: auto; padding-bottom: var(--sp-1); }
  .ob-space { flex: none; height: 26px; }
}

/* Compact density: the same rows with the secondary line trimmed and tighter padding. */
body.density-compact .card.trow { padding: 3px var(--sp-2); gap: var(--sp-half); }
body.density-compact .card.trow .t2 { font-size: var(--fs-caption); }
body.density-compact .card.trow .t2 small, body.density-compact .card.trow .card-time { display: none; }
body.density-compact .row { padding: var(--sp-1) var(--sp-2); }
body.density-compact .ob-kcard { padding: var(--sp-1) var(--sp-2); }
body.density-compact .closed summary, body.density-compact details.closed summary { min-height: 24px; }

/* Inbox as a kanban board: each group is a column that keeps its own scroll. */
.groups.is-kanban { display: grid; grid-template-columns: repeat(auto-fit, minmax(232px, 1fr)); align-items: start; gap: var(--stack-m); }
.groups.is-kanban .grp { min-width: 0; padding: var(--stack-s); border: 1px solid var(--c-line); border-radius: var(--r-l); background: var(--c-surface); }
.groups.is-kanban .grp .card.trow { background: var(--c-bg); }
.groups.is-kanban .grp .col-head { border-bottom: 2px solid var(--ob-accent); padding-bottom: var(--sp-1); }
.groups.is-kanban .grp[data-empty] { border-style: dashed; }

/* Lane view as a three-column board (확인 필요 / 진행 중 / 완료·반영). */
.ob-lane-kanban { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--stack-m); align-items: start; }
.ob-kcol { display: flex; flex-direction: column; gap: var(--stack-s); min-width: 0; padding: var(--stack-s); border: 1px solid var(--c-line); border-radius: var(--r-l); background: var(--c-surface); }
.ob-kcol-head { display: flex; align-items: center; gap: var(--sp-2); padding-bottom: var(--sp-1); border-bottom: 2px solid var(--ob-accent); font-size: var(--fs-caption); font-weight: 700; color: var(--c-text-3); }
.ob-kempty { font-size: var(--fs-caption); color: var(--c-text-3); }
.ob-kcard { position: relative; display: flex; flex-direction: column; gap: var(--sp-1); min-width: 0; padding: var(--sp-2) var(--sp-3); border: 1px solid var(--c-line); border-left: 3px solid var(--ob-accent); border-radius: var(--r-m); background: var(--c-bg); color: var(--c-text-1); }
.ob-kcard:hover { background: var(--c-hover); }
.ob-kcard.is-selected { box-shadow: inset 0 0 0 2px var(--ob-accent); }
.ob-ktitle { font-size: var(--fs-sub); font-weight: 600; line-height: var(--lh-sub); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.ob-kmeta { font-size: var(--fs-caption); color: var(--c-text-3); }
.ob-kpr { font-size: var(--fs-caption); font-weight: 600; color: var(--ob-accent); }
@media (max-width: 1023px) { .ob-lane-kanban { grid-template-columns: minmax(0, 1fr); } }

/* Status history: one timeline per detail panel, dots on a rule, times only where the snapshot carries them. */
.ob-history { display: flex; flex-direction: column; gap: var(--sp-2); margin-top: var(--stack-m); padding-top: var(--stack-m); border-top: 1px solid var(--c-line); }
.ob-history-note { font-size: var(--fs-caption); color: var(--c-text-3); }
.ob-h-list { position: relative; display: flex; flex-direction: column; gap: var(--sp-2); list-style: none; margin: 0; padding: 0 0 0 var(--sp-4); }
.ob-h-list::before { content: ""; position: absolute; left: 4px; top: 6px; bottom: 6px; width: 1px; background: var(--c-line-strong); }
.ob-h { position: relative; display: grid; grid-template-columns: 5.4em minmax(0, 1fr); gap: 0 var(--sp-2); font-size: var(--fs-sub); line-height: var(--lh-sub); }
.ob-h::before { content: ""; position: absolute; left: calc(-1 * var(--sp-4) + 1px); top: 5px; width: 7px; height: 7px; border-radius: 50%; background: var(--c-line-strong); }
.ob-h.is-info::before { background: var(--ob-accent); }
.ob-h.is-warning::before { background: var(--c-warning-tint-text); }
.ob-h.is-success::before { background: var(--c-success-tint-text); }
.ob-h.is-danger::before { background: var(--c-danger); }
.ob-h-at { font-size: var(--fs-caption); color: var(--c-text-3); font-variant-numeric: tabular-nums; }
.ob-h-what { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.ob-h-text { grid-column: 2; font-size: var(--fs-caption); color: var(--c-text-2); overflow-wrap: anywhere; }
`;
