/**
 * P0–P2 UX benchmark styles layered after `STYLE` and `TASK_WORK_STYLE` in `assets.ts`.
 * Reuses `--c-*` light/dark WCAG AA tokens and keeps all animations gated by `prefers-reduced-motion`.
 */
export const UX_STYLE = `
[hidden] { display: none !important; }
.status-pop { position: relative; flex: 1 1 0; min-width: 0; display: flex; align-items: center; }
.status-summary {
  display: inline-flex; align-items: center; gap: var(--sp-1); height: 28px;
  padding: 0 var(--sp-2); border: 1px solid var(--c-line); border-radius: var(--r-pill);
  background: var(--c-bg); font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-2);
  cursor: pointer; list-style: none; white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis;
}
.status-summary::-webkit-details-marker { display: none; }
.status-summary:hover { border-color: var(--c-line-strong); color: var(--c-text-1); }
.status-summary.is-warn { background: var(--c-warning-tint); color: var(--c-warning-tint-text); border-color: transparent; }
.status-summary.is-danger { background: var(--c-danger-tint); color: var(--c-danger-tint-text); border-color: transparent; }
.status-pop > .status-chips { display: none; }
.status-pop[open] > .status-chips {
  display: flex; flex: 0 0 auto; flex-wrap: wrap; gap: var(--sp-1);
  position: absolute; top: calc(100% + 6px); left: 0; z-index: 28;
  min-width: 240px; max-width: min(440px, calc(100vw - 2 * var(--page-x)));
  padding: var(--sp-2); border: 1px solid var(--c-line-strong); border-radius: var(--r-l);
  background: var(--c-surface); box-shadow: 0 8px 24px rgb(0 0 0 / 0.18);
}

.nav-foot {
  margin-top: auto; padding-top: var(--sp-2); border-top: 1px solid var(--c-line);
  display: flex; flex-direction: column; gap: var(--sp-2);
}
.nav-foot .seg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); width: 100%; }
.nav-foot .seg-item { justify-content: center; padding: 0 var(--sp-1); }
.nav-help {
  display: inline-flex; align-items: center; justify-content: space-between; width: 100%;
  height: 28px; padding: 0 var(--sp-2); border: 1px solid var(--c-line); border-radius: var(--r-m);
  background: var(--c-bg); font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-2);
}
.nav-help:hover { border-color: var(--c-line-strong); color: var(--c-text-1); }
.nav-sheet { display: contents; }
.nav-more-btn { display: none; }

.group-sum { gap: var(--sp-1); padding-bottom: var(--sp-1); border-bottom: 1px solid var(--c-line); }
.group-sum .chip {
  height: 24px; padding: 0 var(--sp-2); border: 0; border-radius: var(--r-s);
  background: transparent; font-size: var(--fs-caption); color: var(--c-text-3);
}
.group-sum .chip:hover { background: var(--c-hover); color: var(--c-text-1); }
.group-sum .chip b { color: var(--c-text-2); }
.host-ok {
  display: inline-flex; align-items: center; gap: var(--sp-1);
  padding: 0 var(--sp-1); font-size: var(--fs-caption); color: var(--c-text-3); white-space: nowrap;
}
a.bot-pill { border-radius: var(--r-s); text-decoration: none; } a.bot-pill:hover { background: var(--c-hover); color: var(--c-text-1); }
.flow-title small .meter { width: 56px; margin-right: var(--sp-1); }
.grp[data-empty] .col-head { color: var(--c-text-3); }
.card.trow.is-mine { border-left: 3px solid var(--c-warning-tint-text); }
.card.trow.is-done { color: var(--c-text-2); }
.card.trow.is-done .t1 { font-weight: 500; }

.toast-act { padding: 1px var(--sp-2); border: 1px solid currentColor; border-radius: var(--r-s); font-size: var(--fs-caption); font-weight: 700; }
.toast-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: currentColor; opacity: 0.65; transform-origin: 0 50%; animation: toast-shrink 5s linear forwards; }
@keyframes toast-shrink { from { transform: scaleX(1); } to { transform: scaleX(0); } }

.flow-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--sp-2); }
.flow-fold-sum { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--sp-1) var(--sp-3); cursor: pointer; list-style: none; }
.flow-fold-sum::-webkit-details-marker { display: none; }
.flow-fold-sum .flow-title::before { content: "▸"; margin-right: var(--sp-1); color: var(--c-text-3); }
.flow-fold[open] > .flow-fold-sum .flow-title::before { content: "▾"; }
.flow-fold[open] > .flow-fold-sum { margin-bottom: var(--sp-2); }
.flow-group:has(> .flow-box:nth-of-type(3)) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.flow-group:has(> .flow-box:nth-of-type(3)) > .flow-gh { grid-column: 1 / -1; }
.flow-group:has(> .flow-box:nth-of-type(3)) > .flow-box { width: 192px; }

.say-options button { padding: var(--sp-1) var(--sp-2); border: 1px solid var(--c-line-strong); border-radius: var(--r-m); background: var(--c-bg); font-size: var(--fs-sub); text-align: left; }
.say-options button:hover { border-color: var(--c-focus); background: var(--c-hover); }
.appr-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-2); margin: 0; }
.appr-cell { padding: var(--sp-2) var(--sp-3); border: 1px solid var(--c-line); border-radius: var(--r-m); background: var(--c-bg); font-size: var(--fs-sub); }
.appr-cell dt { font-size: var(--fs-caption); font-weight: 700; color: var(--c-text-3); margin-bottom: 2px; }
.appr-cell dd { overflow-wrap: anywhere; }
.appr-cell.is-action dd { font-family: var(--mono); font-size: var(--fs-caption); }
.appr-cell.is-impact { border-left: 3px solid var(--c-warning-tint-text); }
.appr-cell.is-rollback { border-color: var(--c-danger); background: var(--c-danger-tint); color: var(--c-danger-tint-text); }
@container (max-width: 440px) { .appr-grid { grid-template-columns: minmax(0, 1fr); } }

.tw-filters { flex-basis: 100%; gap: var(--sp-1); }
.tw-filters .chip { height: 24px; padding: 0 var(--sp-2); font-size: var(--fs-caption); }
.tw-tok { display: flex; flex-direction: column; gap: var(--sp-1); }
.tw-tok-bar { display: flex; height: 8px; border-radius: var(--r-pill); overflow: hidden; background: var(--c-bg); }
.tk-in { background: var(--c-brand-text); }
.tk-cr { background: var(--c-success-tint-text); }
.tk-cw { background: var(--c-warning-tint-text); }
.tk-out { background: var(--c-tw-llm); }
.tw-tok-leg { display: flex; flex-wrap: wrap; align-items: center; gap: 2px var(--sp-1); }
.tk-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 3px; }
.tw-payload-body { display: flex; flex-direction: column; gap: var(--sp-1); }
.tw-pre { margin: 0; max-height: 160px; overflow: auto; font-family: var(--mono); font-size: var(--fs-caption); white-space: pre-wrap; overflow-wrap: anywhere; }

.diff-nav { border: 1px solid var(--c-line); border-radius: var(--r-m); background: var(--c-bg); padding: var(--sp-2); }
.diff-nav-head { display: flex; align-items: center; justify-content: space-between; font-size: var(--fs-caption); font-weight: 700; color: var(--c-text-2); margin-bottom: var(--sp-1); }
.diff-nav-list { display: flex; flex-direction: column; max-height: 180px; overflow-y: auto; }
.diff-nav-item { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); padding: 2px var(--sp-1); border-radius: var(--r-s); font-size: var(--fs-caption); }
.diff-nav-item:hover { background: var(--c-hover); }
.diff-nav-item .diff-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.diff-stat { flex: none; font-variant-numeric: tabular-nums; }

.sys-strip { justify-content: space-between; }
.sys-strip .button { margin-left: auto; }
.sys-grid { align-items: start; }
.sys-card.is-bad { order: -3; border-left: 3px solid var(--c-danger); }
.sys-card.is-warn { order: -2; border-left: 3px solid var(--c-warning-tint-text); }
.sys-card[data-card="cost"] { order: -1; }
.sys-card.is-ok .sys-head .status-pill.is-success { background: transparent; color: var(--c-text-3); padding: 0; border-color: transparent; }
.sys-grid.is-compact-ok .sys-card.is-ok:not([data-card="cost"]) > :not(.sys-head) { display: none; }
.sys-expand { display: none; padding: 0 var(--sp-1); border-radius: var(--r-s); font-size: var(--fs-caption); color: var(--c-text-3); }
.sys-grid.is-compact-ok .sys-card.is-ok:not([data-card="cost"]) .sys-head { cursor: pointer; }
.sys-grid.is-compact-ok .sys-card.is-ok:not([data-card="cost"]) .sys-expand { display: inline-flex; align-items: center; }
@media (min-width: 1440px) {
  .limit-chip .lc-full { display: inline-flex; align-items: baseline; gap: 2px; }
}
.limit-chip .lc-full small { margin: 0 1px 0 4px; }
.limit-chip .lc-full small:first-child { margin-left: 0; }
.limit-chip .lc-full .roll-n::after { content: "%"; font-weight: 500; opacity: 0.78; }
.host-off { padding: 0 var(--sp-1); font-size: var(--fs-caption); color: var(--c-text-3); white-space: nowrap; }
.groups.is-idle-inbox { display: none; }
.inbox-pulse, .pulse-sec { display: flex; flex-direction: column; gap: var(--sp-2); }
.pulse-kpi { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--sp-2); }
.pulse-stat {
  position: relative; overflow: hidden; display: flex; flex-direction: column; gap: 6px;
  padding: 14px 16px; border: 1px solid var(--c-line); border-radius: var(--r-l);
  background: var(--c-surface); box-shadow: var(--p-shadow);
  transition: transform var(--dur-fast) var(--ease-spring), border-color var(--dur-fast) ease, background-color var(--dur-fast) ease;
}
.pulse-stat::after { content: ""; position: absolute; inset: 0; pointer-events: none; }
.pulse-stat:nth-child(1)::after { background: radial-gradient(circle at 96% 8%, rgb(212 242 104 / 0.24) 0%, rgb(212 242 104 / 0.08) 38%, transparent 64%); }
.pulse-stat:nth-child(2).is-warn { border-color: var(--p-tangerine); }
.pulse-stat:nth-child(2).is-warn::after { background: radial-gradient(circle at 96% 8%, rgb(232 123 62 / 0.30) 0%, rgb(232 123 62 / 0.10) 40%, transparent 66%); }
.pulse-stat:nth-child(3)::after { background: radial-gradient(circle at 96% 8%, rgb(110 231 183 / 0.16) 0%, transparent 62%); }
.pulse-stat:nth-child(4)::after { background: radial-gradient(circle at 96% 8%, rgb(232 123 62 / 0.12) 0%, transparent 62%); }
.pulse-stat:hover { transform: translateY(-2px); border-color: var(--c-line-strong); background: var(--c-hover); }
.pulse-stat span { position: relative; z-index: 1; font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-3); }
.pulse-stat b { position: relative; z-index: 1; font-size: 22px; font-weight: 800; letter-spacing: -0.03em; line-height: 1.2; color: var(--c-text-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pulse-stat:nth-child(4) b { font-size: 15px; font-weight: 700; letter-spacing: -0.015em; }
.pulse-closed { border: 1px solid var(--c-line); border-radius: var(--r-l); background: var(--c-surface); padding: 0 var(--sp-3); box-shadow: var(--p-shadow); }
.pulse-closed .closed-row:first-child, .pulse-closed .closed { border-top: 0; }
.pulse-closed .closed { padding: var(--sp-1) 0; }
.turn-filters { gap: var(--sp-1); }
.turn-filters .chip { height: 24px; padding: 0 var(--sp-2); font-size: var(--fs-caption); }
.turn-filters .chip.is-warn[aria-pressed="true"] { border-color: var(--p-tangerine); background: var(--p-tangerine); color: var(--p-ink); }
.mon-chip.is-danger { background: var(--c-danger-tint); color: var(--c-danger-tint-text); border-color: transparent; }
.ctx-hi { height: 16px; padding: 0 var(--sp-1); font-size: 10.5px; }
.peer-list { display: flex; flex-direction: column; gap: var(--sp-2); }
.peer-row + .peer-row { padding-top: var(--sp-2); border-top: 1px solid var(--c-line); }
.peer-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); }
@container (max-width: 639px) {
  .pulse-kpi { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (min-width: 640px) {
  .inbox:has(> #col-attention[data-empty]) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .inbox:has(> #col-attention[data-empty]) > #col-attention { grid-column: 1 / -1; flex-direction: row; align-items: center; justify-content: space-between; padding: var(--sp-1) var(--sp-3); }
  .inbox:has(> #col-attention[data-empty]) > #col-attention :is(.col-head, .col-empty-wrap) { padding: 0; }
  .inbox:has(> #col-attention[data-empty]) > #col-attention .col-empty { font-size: var(--fs-caption); font-weight: 400; color: var(--c-text-3); }
  .inbox:has(> #col-attention[data-empty]) > #col-attention .col-empty-sub { display: none; }
}

[data-card="cost"] .limit-row { width: 100%; text-align: left; padding: 5px 10px; border-radius: var(--r-pill); }
@media (pointer: coarse) { .chip, .seg-item, .group-sum .chip, .tw-filters .chip, .turn-filters .chip, .diff-nav-item { min-height: 36px; } }
[data-card="cost"] .limit-row:hover { background: var(--c-hover); }
[data-card="cost"] .limit-row.is-active { background: var(--p-lime); color: var(--p-ink); }
[data-card="cost"] .limit-row.is-active .limit-pct { background: var(--p-ink); color: var(--p-lime); padding: 1px 8px; border-radius: var(--r-pill); }
[data-card="cost"] .limit-row.is-active .meter { background: rgb(20 21 19 / 0.16); }
[data-card="cost"] .limit-row.is-active .meter i { background: var(--p-ink); }
[data-card="cost"] .meter { position: relative; overflow: visible; height: 11px; background: var(--c-bg); }
[data-card="cost"] .meter i { border-radius: inherit; }
.cost-avg { position: absolute; top: -2px; bottom: -2px; width: 0; border-left: 1.5px dashed var(--c-text-2); pointer-events: none; }
.cost-meta { display: flex; align-items: center; justify-content: space-between; font-size: var(--fs-caption); color: var(--c-text-3); }

@media (max-width: 1023px) {
  .hint-bar { display: none; }
  .toast, .stale { bottom: calc(74px + env(safe-area-inset-bottom)); }
  .event-stack { bottom: calc(126px + env(safe-area-inset-bottom)); }
  .topbar { gap: var(--sp-2); padding: var(--sp-2) var(--sp-3); }
  .crumbs { order: 1; }
  .top-tools { order: 2; margin-left: auto; }
  .status-pop { order: 3; flex: 0 1 auto; position: static; }
  .limits-pop { order: 4; margin-left: auto; }
  .topbar { position: relative; }
  .status-pop[open] > .status-chips {
    position: absolute; top: calc(100% - 4px); left: var(--sp-3); right: var(--sp-3); max-width: none;
  }
  .view { padding-bottom: calc(82px + env(safe-area-inset-bottom)); }
  .sidenav {
    position: fixed; left: 10px; right: 10px; bottom: max(10px, env(safe-area-inset-bottom)); z-index: 25;
    display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 4px;
    padding: 5px; border: 1px solid var(--c-line-strong); border-radius: var(--r-pill);
    background: color-mix(in srgb, var(--c-surface) 92%, transparent);
    backdrop-filter: blur(14px); box-shadow: var(--p-shadow), 0 10px 24px rgb(0 0 0 / 0.18);
  }
  body.detail-open .sidenav { display: none; }
  .sidenav > .nav-item {
    position: relative; flex-direction: column; justify-content: center; gap: 2px;
    height: 46px; padding: 4px 2px; border: 0; border-radius: var(--r-pill);
    background: transparent; font-size: 11px; line-height: 1.15;
  }
  .sidenav > .nav-item > span:first-of-type { flex: 0 0 auto; }
  .sidenav > .nav-item[aria-current="page"] { background: var(--c-text-1); color: var(--c-surface); }
  .sidenav > .nav-item .nav-count {
    position: absolute; top: 4px; right: 10px; min-width: 15px; height: 15px; padding: 0 3px; font-size: 10px;
  }
  .nav-sheet { display: none; }
  .nav-more-btn { display: inline-flex; }
  .sidenav.is-more-open .nav-sheet {
    position: fixed; left: var(--sp-2); right: var(--sp-2); z-index: 26;
    bottom: calc(74px + env(safe-area-inset-bottom));
    display: flex; flex-direction: column; gap: var(--sp-1); padding: var(--sp-2);
    border: 1px solid var(--c-line-strong); border-radius: var(--r-l);
    background: var(--c-surface); box-shadow: 0 8px 24px rgb(0 0 0 / 0.18);
  }
  .nav-sheet .nav-item { justify-content: space-between; height: 38px; padding: 0 var(--sp-3); border-radius: var(--r-pill); }
  .nav-sheet .nav-foot { margin-top: var(--sp-1); padding-top: var(--sp-2); border-top: 1px solid var(--c-line); }
  .nav-sheet .nav-help { display: none; }
}
@media (min-width: 1024px) and (max-width: 1279px) {
  body.detail-open .shell, body.detail-open.detail-trace .shell {
    grid-template-columns: var(--nav-w) minmax(0, 1fr);
    grid-template-areas: "top top" "nav view" "hint hint";
  }
  .detail {
    position: fixed; top: 48px; right: 0; bottom: 0; left: auto; z-index: 24;
    width: min(560px, calc(100vw - var(--nav-w)));
    box-shadow: -8px 0 24px rgb(0 0 0 / 0.18);
  }
  body.detail-open.detail-trace .detail { width: min(720px, calc(100vw - var(--nav-w))); }
}

.dash-home, .dash-main, .dash-rail { display: flex; flex-direction: column; gap: var(--stack-m); min-width: 0; }
@container (min-width: 1120px) {
  .dash-home.has-rail { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: var(--stack-m); align-items: start; }
  .dash-rail { position: sticky; top: 0; }
}
.rail-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); font-size: var(--fs-caption); font-weight: 700; color: var(--c-text-2); }
.rail-live { display: inline-flex; align-items: center; gap: var(--sp-1); color: var(--c-text-3); font-variant-numeric: tabular-nums; }
.rail-card, .quota-card, .active-card { display: flex; flex-direction: column; gap: var(--sp-2); min-width: 0; padding: var(--sp-2) var(--sp-3); border: 1px solid var(--c-line); border-radius: var(--r-l); background: var(--c-surface); box-shadow: var(--p-shadow); }
.rail-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); font-size: var(--fs-sub); }
.rail-link { font-size: var(--fs-caption); font-weight: 600; color: var(--c-brand-text); }
.rail-link:hover { text-decoration: underline; }
.rail-peers { display: flex; flex-direction: column; gap: var(--sp-1); }
.rail-peer { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); font-size: var(--fs-caption); }
.rail-peer-name { display: inline-flex; align-items: center; gap: var(--sp-1); white-space: nowrap; }
.rail-peer-meta { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-text-3); }
.res-list { display: flex; flex-direction: column; gap: var(--sp-2); }
.res-item { display: flex; flex-direction: column; gap: 3px; }
.res-top { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); font-size: var(--fs-caption); color: var(--c-text-2); font-variant-numeric: tabular-nums; }
.res-top b { color: var(--c-text-1); }
.res-item .meter { width: 100%; max-width: none; height: 8px; border-radius: var(--r-pill); background: var(--c-bg); box-shadow: inset 0 0 0 1px var(--c-line); }
.res-item.is-warn .meter i { background: var(--p-tangerine); }
.res-item.is-danger .meter i { background: var(--c-danger); }
.res-sub { font-size: var(--fs-caption); color: var(--c-text-3); font-variant-numeric: tabular-nums; }
.active-sec { display: flex; flex-direction: column; gap: var(--sp-2); }
.quota-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: var(--sp-2); }
.quota-card { border-left: 3px solid var(--c-success-tint-text); gap: var(--sp-1); }
.quota-card.is-warn { border-left-color: var(--p-tangerine); }
.quota-card.is-danger { border-left-color: var(--c-danger); }
.quota-card.is-failed { border-left-color: var(--c-line-strong); color: var(--c-text-3); }
.quota-head { display: flex; align-items: center; gap: var(--sp-1); font-size: var(--fs-sub); min-width: 0; }
.quota-head b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.quota-tag { margin-left: auto; padding: 0 var(--sp-1); border-radius: var(--r-pill); background: var(--c-bg); color: var(--c-text-3); font-size: 10.5px; }
.quota-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 2px var(--sp-1); font-size: var(--fs-caption); font-variant-numeric: tabular-nums; }
.quota-row .quota-name { grid-area: 1 / 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-text-2); }
.quota-row .quota-pct { grid-area: 1 / 2; }
.quota-row .quota-reset { grid-area: 1 / 3; }
.quota-row .meter { grid-area: 2 / 1 / 3 / -1; max-width: none; height: 8px; border-radius: var(--r-pill); background: var(--c-bg); box-shadow: inset 0 0 0 1px var(--c-line); }
.quota-row.is-warn .meter i { background: var(--p-tangerine); }
.quota-row.is-danger .meter i { background: var(--c-danger); }
.quota-pct { text-align: right; }
.quota-row.is-warn .quota-pct { color: var(--c-warning-tint-text); }
.quota-row.is-danger .quota-pct { color: var(--c-danger); }
.quota-reset { text-align: right; color: var(--c-text-3); white-space: nowrap; }
.active-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-2); }
@container (max-width: 639px) { .active-grid { grid-template-columns: minmax(0, 1fr); } }
.active-card { gap: var(--sp-1); transition: transform var(--dur-fast) var(--ease-spring), border-color var(--dur-fast) ease, background-color var(--dur-fast) ease; }
.active-card:hover { transform: translateY(-1px); border-color: var(--c-line-strong); background: var(--c-hover); }
.active-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); }
.active-age { display: inline-flex; align-items: center; gap: var(--sp-1); flex: none; }
.active-age .card-time { padding: 2px 8px; border: 1px solid var(--c-line); border-radius: var(--r-pill); background: var(--c-bg); font-weight: 700; color: var(--c-text-1); }
.active-title { font-size: var(--fs-strong); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.active-ctx { display: flex; align-items: center; gap: var(--sp-2); margin-top: 2px; font-variant-numeric: tabular-nums; }
.active-ctx .meter { flex: 1; max-width: none; height: 8px; border-radius: var(--r-pill); background: var(--c-bg); box-shadow: inset 0 0 0 1px var(--c-line); }
.active-ctx.is-warn .meter i { background: var(--p-tangerine); }
.active-ctx.is-danger .meter i { background: var(--c-danger); }
.ctx-ratio { flex: none; font-size: var(--fs-caption); font-weight: 600; color: var(--c-text-2); white-space: nowrap; }
.ch-strip { display: flex; flex-direction: column; gap: var(--sp-2); margin-bottom: var(--sp-2); }
.ch-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: var(--sp-2); }
.card-channel.is-live-ch { border-left: 3px solid var(--c-brand-text); }
.card-channel.is-attn-ch { border-left: 3px solid var(--p-tangerine); }
.ch-recent { font-size: var(--fs-caption); color: var(--c-text-3); white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.card-title { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.rail-link { display: inline-flex; align-items: center; min-height: 28px; padding: 0 var(--sp-1); border-radius: var(--r-s); }
.closed summary, .hint-btn, .sys-expand, [data-card="cost"] .limit-row { align-items: center; min-height: 28px; }
.closed summary, [data-card="cost"] .limit-row { width: 100%; }
.rail-link:hover, .hint-btn:hover, .sys-expand:hover { background: var(--c-hover); }
.flow-fold-sum { min-height: 32px; padding: var(--sp-1) var(--sp-2); margin: 0 calc(-1 * var(--sp-2)); border-radius: var(--r-m); transition: background-color var(--dur-fast) ease; }
.flow-fold-sum:hover { background: var(--c-hover); }
.flow-fold-sum:focus-visible { outline: 2px solid var(--c-focus); outline-offset: 1px; }
.flow-tasks { flex-basis: 100%; min-width: 0; font-size: var(--fs-caption); line-height: var(--lh-caption); color: var(--c-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.flow-card.is-closed:has(> .flow-fold[open]) { opacity: 1; }
@media (pointer: coarse) {
  .rail-link, .closed summary, .hint-btn, .sys-expand, [data-card="cost"] .limit-row, .flow-fold-sum { min-height: 36px; }
}

.topbar, .hint-bar { background: var(--c-bg); }
.detail { background: var(--c-surface); }
.search input { height: 34px; border-radius: var(--r-pill); background: var(--c-surface); }
.cmd-trigger { height: 30px; padding: 0 var(--sp-3); border-radius: var(--r-pill); background: var(--c-surface); }
.seg { border-radius: var(--r-pill); padding: 3px; }
.seg-item, .status-pill, .badge, .nav-help, .limit-chip { border-radius: var(--r-pill); }
.status-pill, .badge { padding: 0 var(--sp-2); }
.col { background: color-mix(in srgb, var(--c-surface) 52%, var(--c-bg)); border-radius: var(--r-l); }
.card, .sys-card, .rows { border-radius: var(--r-l); box-shadow: var(--p-shadow); }
.chip { background: var(--c-surface); }
.chip[aria-pressed="true"], .turn-filters .chip[aria-pressed="true"] { background: var(--p-lime); color: var(--p-ink); border-color: var(--p-lime); }
.chip[aria-pressed="true"] b { color: var(--p-ink); }
.meter i { border-radius: var(--r-pill); background: linear-gradient(90deg, var(--c-success-tint-text), var(--p-lime)); }
.limit-row.is-warn .meter i { background: var(--p-tangerine); }
@media (min-width: 1024px) {
  .sidenav { background: var(--c-bg); gap: 4px; padding: var(--sp-3) var(--sp-2); }
  .sidenav .nav-item { height: 36px; border-radius: var(--r-pill); padding: 0 var(--sp-3); }
  .sidenav .nav-item[aria-current="page"] { background: var(--c-text-1); color: var(--c-surface); border-color: transparent; box-shadow: var(--p-shadow); }
  .sidenav .nav-item[aria-current="page"] .nav-count { background: color-mix(in srgb, var(--c-surface) 20%, transparent); color: inherit; }
  .sidenav .nav-item[aria-current="page"] .nav-count.is-warn { background: var(--p-tangerine); color: var(--p-ink); }
}
.card.is-dim, .card.trow.is-dim { opacity: 1; background: var(--c-bg); color: var(--c-text-3); }
.card.is-dim .t1, .card.is-dim .t2 { color: var(--c-text-3); }
.search input { border-color: #767A70; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .search input { border-color: #70766A; } }
:root[data-theme="dark"] .search input { border-color: #70766A; }
.card-sum { display: block; -webkit-line-clamp: unset; overflow: visible; }
@media (max-width: 420px) { .t2 { flex-wrap: wrap; white-space: normal; overflow: visible; } .t2 > span:last-of-type { flex: 0 1 auto; } }
@media (pointer: coarse) {
  .detail-close, .tab, .status-summary, .cmd-trigger, .limits-trigger, .search input, .chip, .seg-item, .group-sum .chip, .tw-filters .chip, .turn-filters .chip, .diff-nav-item, .rail-link, .closed summary, .hint-btn, .sys-expand, [data-card="cost"] .limit-row, .flow-fold-sum { min-height: 40px; }
  .seg-item { min-width: 40px; justify-content: center; }
}
`;
