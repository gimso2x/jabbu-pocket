import type { Section } from "../ops/section";
import type { CostLedgerInfo } from "./cost-ledger";
import { esc } from "./text";
import type { UsageLimitsInfo } from "./usage-limits";

/*
 * The two small renderers of the turn board's context bar and the system view's 7-day cost card. Both are shipped
 * to the page as source (`html.ts` SCRIPT) next to `renderDashboardMain`, so they are self-contained: no module-level
 * names but the shipped `esc`, and every look comes from classes the page already styles (`.limit-row`, `.meter`).
 */

/**
 * The thread card's context bar: `.limit-row` colours the bar and the share (none under 80%, `is-warn` from 80%,
 * `is-danger` from 90%), `200k+` once the session passed 200k tokens. Nothing for an unknown use or `done` cards.
 */
export function contextBar(
	context: { percent: number; tokens: number; tokensOnly?: true } | undefined,
	column?: string,
): string {
	if (context === undefined) return "";
	const k = Math.round(context.tokens / 1000);
	if (context.tokensOnly === true) {
		if (column === "done" && context.tokens <= 200_000) return "";
		const tone = context.tokens >= 300_000 ? "is-danger" : context.tokens >= 200_000 ? "is-warning" : "";
		const label =
			context.tokens >= 1000 ? `${(context.tokens / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(context.tokens);
		return `<span class="badge${tone ? ` ${tone}` : ""} ctx-hi" title="컨텍스트 ${k}k 토큰">${label}</span>`;
	}
	if (column === "done") {
		if (context.tokens <= 200_000) return "";
		const tone = context.tokens >= 300_000 ? "is-danger" : "is-warning";
		return `<span class="badge ${tone} ctx-hi" title="컨텍스트 ${k}k 토큰 — 새 스레드 분리 권장">${k}k</span>`;
	}
	const pct = Math.round(context.percent);
	const tone = context.percent >= 90 ? " is-danger" : context.percent >= 80 ? " is-warn" : "";
	return `<span class="limit-row${tone}" title="컨텍스트 ${k}k 토큰"><span class="meter" role="img" aria-label="컨텍스트 ${pct}%"><i style="width:${Math.min(100, pct)}%"></i></span><b class="limit-pct">${pct}%${
		context.tokens > 200_000 ? " · 200k+" : ""
	}</b></span>`;
}

/** The body of the "7일 비용" card: daily bars with average marker, day drilldown lists, top sessions and cache share. */
export function costCardBody(cost: Section<CostLedgerInfo>): string {
	if (!cost.ok) return `<p class="note">${esc(`읽지 못했어요: ${cost.error}`)}</p>`;
	const usd = (amount: number): string => `$${amount.toFixed(amount >= 100 ? 0 : 2)}`;
	const peak = Math.max(0.01, ...cost.days.map((day) => day.cost));
	const avg = cost.days.length > 0 ? cost.total / cost.days.length : 0;
	const avgPct = cost.total > 0 ? Math.min(100, Math.round((avg / peak) * 100)) : 0;
	const marker = avgPct > 0 ? `<em class="cost-avg" style="left:${avgPct}%"></em>` : "";
	const days = cost.days
		.map(
			(day) =>
				`<button type="button" class="limit-row" data-day="${esc(day.day)}" aria-pressed="false"><span class="limit-name">${esc(day.day)}</span><span class="meter" role="img" aria-label="${esc(day.day)} ${usd(day.cost)}"><i style="width:${Math.round((day.cost / peak) * 100)}%"></i>${marker}</span><b class="limit-pct">${usd(day.cost)}</b></button>`,
		)
		.join("");
	const row = (session: { kind: string; title: string; cost: number }): string =>
		`<li class="gate-row"><span class="sys-dot" aria-hidden="true"></span><span class="gate-word">${esc(session.kind)}</span><span class="gate-label">${esc(session.title)}</span><code class="gate-detail">${usd(session.cost)}</code></li>`;
	const top = cost.top.map(row).join("");
	const dayLists = Object.entries(cost.dayTop ?? {})
		.map(([d, list]) => `<ul class="gate-list" data-cost-day="${esc(d)}" hidden>${list.map(row).join("")}</ul>`)
		.join("");
	const meta =
		cost.total > 0
			? `<div class="cost-meta"><span>일평균 ${usd(avg)} · 날짜 클릭 시 상세</span><button type="button" class="button is-ghost is-sm" data-cost-day-reset hidden>전체 7일</button></div>`
			: "";
	return `${days}${meta}${top === "" ? "" : `<ul class="gate-list" data-cost-all>${top}</ul>`}${dayLists}${
		cost.total > 0 ? '<p class="note-sub" data-cost-day-empty hidden>선택한 날짜에 집계된 세션 비용이 없어요</p>' : ""
	}<p class="note">7일 합계 ${usd(cost.total)} · 캐시 쓰기 ${cost.cacheWritePct}% · 이 기기 세션만 집계 (원격 호스트 제외)</p>`;
}

/** `warn` under 20% remaining, `danger` under 5%; serialized into the page script, so it stays self-contained. */
export function usageLevel(remainingPct: number): "ok" | "warn" | "danger" {
	return remainingPct < 5 ? "danger" : remainingPct < 20 ? "warn" : "ok";
}

/** A limit row's model group: the label's `(…)`, or for Antigravity the label without ` models`. Self-contained. */
export function limitGroup(label: string, sourceName: string): string {
	const paren = /\(([^)]+)\)/.exec(label);
	if (paren) return paren[1] ?? "";
	if (sourceName !== "Antigravity") return "";
	return label.replace(/\s+models$/i, "").replace(/\s+and\s+/i, "·");
}

/**
 * Limit rows in display order with their model group (shipped `limitGroup`): `other` windows only when nothing else is
 * there, groups in first-seen order, `5h` first within a group.
 */
export function limitRows<T extends { label: string; window: string }>(
	rawRows: T[],
	sourceName: string,
): { row: T; group: string }[] {
	const picked = rawRows.filter((row) => row.window !== "other");
	const rows = (picked.length === 0 ? rawRows : picked).map((row) => ({
		row,
		group: limitGroup(row.label, sourceName),
	}));
	const order = [...new Set(rows.map((r) => r.group))];
	rows.sort(
		(a, b) =>
			order.indexOf(a.group) - order.indexOf(b.group) ||
			(a.row.window === "5h" ? 0 : 1) - (b.row.window === "5h" ? 0 : 1),
	);
	return rows;
}

/** `5시간`, `주간` or the source's window label, after the model group when there is one. Self-contained. */
export function limitName(row: { window: string; windowLabel: string }, group: string): string {
	const win = row.window === "5h" ? "5시간" : row.window === "weekly" ? "주간" : row.windowLabel;
	return group === "" ? win : `${group} ${win}`;
}

/** The worst shipped `usageLevel` among the rows, starting from `floor`. */
export function worstLevel(
	rows: readonly { row: { remainingPct: number } }[],
	floor: "ok" | "danger" = "ok",
): "ok" | "warn" | "danger" {
	let worst: "ok" | "warn" | "danger" = floor;
	for (const { row } of rows) {
		const tone = usageLevel(row.remainingPct);
		if (tone === "danger" || (tone === "warn" && worst === "ok")) worst = tone;
	}
	return worst;
}

/** Time until a reset as `1h46m`, `4d6h`, `12m`; empty once it has passed. Self-contained for the page script. */
export function resetIn(resetsAt: number | undefined, now: number): string {
	if (resetsAt === undefined || resetsAt <= now) return "";
	const minutes = Math.floor((resetsAt - now) / 60_000);
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
	return hours >= 1 ? `${hours}h${minutes % 60}m` : `${minutes}m`;
}

/**
 * Top-bar model-limit chips and popover panel (`dashboard.usageLimits`). Self-contained for the page script:
 * keeps the active account on the chip while expanding per-account rows when `source.accounts` is populated.
 */
export function renderLimitsPop(
	usage: Section<UsageLimitsInfo> | undefined,
	clock: number,
	roll: (key: string, value: number | string, bad: string) => string,
): string {
	if (usage === undefined) return "";
	const wrap = (chips: string, tiles: string): string =>
		`<div class="limits-pop"><button type="button" class="limits-trigger" title="모델 한도 자세히" aria-expanded="false">${chips}</button><div class="limits-panel" role="region" aria-label="모델 한도 상세">${tiles}</div></div>`;
	if (!usage.ok) {
		return wrap(
			`<span class="limit-chip is-muted"><i class="dot is-muted" aria-hidden="true"></i>한도 ?</span>`,
			`<div class="limit-tile is-failed"><div class="limit-head"><b>모델 한도</b></div><p class="limit-error">읽지 못했어요: ${esc(usage.error)}</p></div>`,
		);
	}
	const best = { label: "", pct: 101 };
	const parts = usage.sources.map((source) => {
		const shortName = source.name === "Antigravity" ? "AG" : source.name;
		const accounts = source.accounts;
		const hasAccounts = accounts !== undefined && accounts.length > 0;
		const acctBadge = hasAccounts
			? source.account === undefined
				? `${accounts.length}계정`
				: `${source.account} · ${accounts.length}계정`
			: source.account;
		const headOf = (tone: string): string =>
			`<div class="limit-head"><i class="dot is-${tone}" aria-hidden="true"></i><b>${esc(source.name)}</b>${
				acctBadge === undefined ? "" : `<span class="limit-acct">${esc(acctBadge)}</span>`
			}</div>`;
		const acctsHtml = !hasAccounts
			? ""
			: `<div class="limit-accts"><div class="limit-acct-head"><span>계정</span><span>5시간</span><span>주간</span><span>초기화</span></div>${accounts
					.map((acct) => {
						const activeCls = acct.active ? " is-active" : "";
						const blkUntil = acct.blockedUntil;
						const blkLeft = blkUntil !== undefined && blkUntil > clock ? resetIn(blkUntil, clock) : "";
						if (!acct.ok) {
							const errText = blkLeft === "" ? acct.error : `차단 ${blkLeft} · ${acct.error}`;
							return `<div class="limit-acct-row is-failed${activeCls}" data-account="${esc(acct.name)}"><span class="limit-acct-name"><i class="dot ${blkLeft === "" ? "is-muted" : "is-danger"}" aria-hidden="true"></i>${esc(acct.name)}</span><span class="limit-acct-err" title="${esc(errText)}">${esc(errText)}</span></div>`;
						}
						const filtered = acct.rows.filter((row) => row.window !== "other");
						const acctPicked = filtered.length === 0 ? acct.rows : filtered;
						let fiveH: (typeof acctPicked)[number] | undefined;
						let weekly: (typeof acctPicked)[number] | undefined;
						for (const row of acctPicked) {
							if (row.window === "5h" && (fiveH === undefined || row.remainingPct < fiveH.remainingPct)) fiveH = row;
							if (row.window === "weekly" && (weekly === undefined || row.remainingPct < weekly.remainingPct))
								weekly = row;
						}
						const t5 = fiveH === undefined ? "ok" : usageLevel(fiveH.remainingPct);
						const tw = weekly === undefined ? "ok" : usageLevel(weekly.remainingPct);
						const rowTone =
							blkLeft !== "" || t5 === "danger" || tw === "danger"
								? "danger"
								: t5 === "warn" || tw === "warn"
									? "warn"
									: "ok";
						const fiveHLeft = fiveH === undefined ? "" : resetIn(fiveH.resetsAt, clock);
						const resetRow =
							fiveH !== undefined && fiveH.remainingPct < 20 && fiveHLeft !== ""
								? fiveH
								: weekly !== undefined && weekly.remainingPct < 20
									? weekly
									: fiveH !== undefined && fiveH.remainingPct < 100 && fiveHLeft !== ""
										? fiveH
										: (weekly ?? fiveH);
						const left = resetRow === undefined ? "" : resetIn(resetRow.resetsAt, clock);
						const resetText = blkLeft !== "" ? `차단 ${blkLeft}` : left === "" ? "-" : left;
						const detailTitle = `${acctPicked
							.map((row) => {
								const rLeft = resetIn(row.resetsAt, clock);
								return `${limitName(row, limitGroup(row.label, source.name))} ${row.remainingPct}%${rLeft === "" ? "" : ` (${rLeft})`}`;
							})
							.join(", ")}${blkLeft === "" ? "" : `, 차단 해제까지 ${blkLeft}`}`;
						return `<div class="limit-acct-row is-${rowTone}${activeCls}" data-account="${esc(acct.name)}" title="${esc(detailTitle)}"><span class="limit-acct-name"><i class="dot is-${rowTone}" aria-hidden="true"></i>${esc(acct.name)}</span><b class="limit-pct is-${t5}">${fiveH === undefined ? "-" : `${fiveH.remainingPct}%`}</b><b class="limit-pct is-${tw}">${weekly === undefined ? "-" : `${weekly.remainingPct}%`}</b><span class="limit-reset">${esc(resetText)}</span></div>`;
					})
					.join("")}</div>`;
		if (!source.ok) {
			return {
				chip: `<span class="limit-chip is-muted" data-source="${esc(source.name)}"><i class="dot is-muted" aria-hidden="true"></i>${esc(source.name)} ?</span>`,
				tile: `<div class="limit-tile is-failed" data-source="${esc(source.name)}">${headOf("muted")}<p class="limit-error">${esc(source.error)}</p>${acctsHtml}</div>`,
				tone: "muted",
			};
		}
		const rows = limitRows(source.rows, source.name);
		const worst = worstLevel(rows);
		const lines = hasAccounts
			? []
			: rows.map(({ row, group }) => {
					const left = resetIn(row.resetsAt, clock);
					return `<div class="limit-row is-${usageLevel(row.remainingPct)}" data-window="${row.window}"><span class="limit-name">${esc(limitName(row, group))}</span><span class="meter" role="img" aria-label="남은 ${row.remainingPct}%"><i style="width:${row.remainingPct}%"></i></span><b class="limit-pct">${row.remainingPct}%</b><span class="limit-reset"${
						left === "" ? "" : ` title="${esc(`${left} 뒤 초기화`)}"`
					}>${esc(left)}</span></div>`;
				});
		const lowest = (window: string): string => {
			const pcts = rows.filter((r) => r.row.window === window).map((r) => r.row.remainingPct);
			return pcts.length === 0 ? "" : String(Math.min(...pcts));
		};
		const short = lowest("5h");
		const week = lowest("weekly");
		const least = Math.min(...rows.map((r) => r.row.remainingPct));
		if (rows.length > 0 && least < best.pct) Object.assign(best, { label: shortName, pct: least });
		return {
			chip: `<span class="limit-chip is-${worst}" data-source="${esc(source.name)}"><i class="dot is-${worst}" aria-hidden="true"></i><b>${esc(shortName)}</b><span class="lc-full">${short === "" ? "" : `<small>5시간</small>${roll(`lim:${source.name}:5h`, short, "down")}`}${
				week === "" ? "" : `<small>주간</small>${roll(`lim:${source.name}:week`, week, "down")}`
			}</span><span class="lc-min">${rows.length === 0 ? "" : `${roll(`lim:${source.name}:min`, least, "down")}%`}</span></span>`,
			tile: `<div class="limit-tile is-${worst}" data-source="${esc(source.name)}">${headOf(worst)}${hasAccounts ? acctsHtml : lines.join("")}</div>`,
			tone: worst,
		};
	});
	const tones = parts.map((part) => part.tone);
	const sumTone = tones.includes("danger") ? "danger" : tones.some((tone) => tone !== "ok") ? "warn" : "ok";
	const dots = tones.map((tone) => `<i class="dot is-${tone}" aria-hidden="true"></i>`).join("");
	const sumVal = best.pct > 100 ? "?" : `${esc(best.label)} ${roll("lim:sum", best.pct, "down")}%`;
	const summary = `<span class="limit-sum limit-chip is-${sumTone}">${dots}${sumVal}</span>`;
	return wrap(parts.map((part) => part.chip).join("") + summary, parts.map((part) => part.tile).join(""));
}
