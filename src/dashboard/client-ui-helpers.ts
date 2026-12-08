/**
 * Client-side URL-state and DOM helpers shipped into the page script ahead of `boot()`.
 */

export interface ClientUrlState {
	view: string;
	layout: string;
	stale: boolean;
	q: string;
	sort: string;
	desc: boolean;
	/** Active bot/attention filter chip on the `turns` view (`""` = all). */
	bot: string;
	open: { kind: string; id: string } | null;
}

/** Parses `location.search` into dashboard UI and open-detail state; self-contained for `.toString()`. */
export function parseUrlState(search: string): ClientUrlState {
	const query = new URLSearchParams(search);
	const view = query.get("view") || "inbox";
	const layout = query.get("layout") === "list" ? "list" : "";
	const stale = query.get("stale") === "1";
	const q = query.get("q") || "";
	const sort = query.get("sort") || "";
	const desc = query.get("desc") === "1";
	const bot = query.get("bot") || "";
	for (const kind of ["card", "task", "item", "diff"]) {
		const id = query.get(kind);
		if (id) return { view, layout, stale, q, sort, desc, bot, open: { kind, id } };
	}
	return { view, layout, stale, q, sort, desc, bot, open: null };
}

/** Builds the canonical dashboard URL for the given UI state and open detail; self-contained for `.toString()`. */
export function buildUrlState(
	href: string,
	ui: Pick<ClientUrlState, "view" | "layout" | "stale" | "q" | "sort" | "desc" | "bot">,
	target: { kind: string; id: string } | null,
): URL {
	const url = new URL(href);
	for (const name of ["view", "layout", "stale", "q", "sort", "desc", "bot", "card", "task", "item", "diff"]) {
		url.searchParams.delete(name);
	}
	if (ui.view !== "inbox") url.searchParams.set("view", ui.view);
	if (ui.view === "turns" && ui.layout === "list") url.searchParams.set("layout", "list");
	if (ui.stale && (ui.view === "inbox" || ui.view === "list")) url.searchParams.set("stale", "1");
	if (ui.q) url.searchParams.set("q", ui.q);
	if (ui.sort) {
		url.searchParams.set("sort", ui.sort);
		if (ui.desc) url.searchParams.set("desc", "1");
	}
	// The bot filter only means something on the turns view; elsewhere it is dropped, not carried.
	if (ui.view === "turns" && ui.bot) url.searchParams.set("bot", ui.bot);
	if (target) url.searchParams.set(target.kind, target.id);
	url.hash = "";
	return url;
}

const CLIENT_DOM_HELPERS = `function closeLimitsPops(doc) {
	for (const pop of doc.querySelectorAll(".limits-pop.is-open, .limits-pop:focus-within")) {
		pop.classList.remove("is-open");
		const btn = pop.querySelector(".limits-trigger");
		if (btn) btn.setAttribute("aria-expanded", "false");
		if (doc.activeElement && pop.contains(doc.activeElement) && typeof doc.activeElement.blur === "function") {
			doc.activeElement.blur();
		}
	}
}
function handleLimitsClick(target, event, doc) {
	const btn = target.closest(".limits-trigger");
	if (!btn) {
		if (!target.closest(".limits-pop")) closeLimitsPops(doc);
		return false;
	}
	event.preventDefault();
	const pop = btn.closest(".limits-pop");
	const willOpen = !!pop && !pop.classList.contains("is-open");
	closeLimitsPops(doc);
	if (pop && willOpen) {
		pop.classList.add("is-open");
		btn.setAttribute("aria-expanded", "true");
	}
	return true;
}
function restoreLimitsPop(root, wasOpen) {
	if (!wasOpen) return;
	const pop = root.querySelector(".limits-pop");
	const btn = root.querySelector(".limits-trigger");
	if (pop) pop.classList.add("is-open");
	if (btn) btn.setAttribute("aria-expanded", "true");
}
function applyUrlStateToUi(ui, searchEl, state) {
	const moved =
		state.view !== ui.view ||
		state.layout !== ui.layout ||
		state.stale !== ui.stale ||
		state.q !== ui.q ||
		state.sort !== ui.sort ||
		state.desc !== ui.desc ||
		state.bot !== ui.bot;
	ui.view = state.view;
	ui.layout = state.layout;
	ui.stale = state.stale;
	ui.q = state.q;
	ui.sort = state.sort;
	ui.desc = state.desc;
	ui.bot = state.bot;
	searchEl.value = state.q;
	return moved;
}
`;

/** A fetch that gives up after `ms`, so a stalled server shows the failure line instead of spinning forever. */
export const FETCH_TIMEOUT_CLIENT = `function fetchTimeout(url, init, ms) {
	const c = new AbortController();
	const t = setTimeout(() => c.abort(), ms);
	return fetch(url, { ...init, signal: c.signal }).finally(() => clearTimeout(t));
}`;

/** Serialized source shipped ahead of `boot()` in `BOOT_CLIENT`. */
export const CLIENT_UI_HELPERS = `${parseUrlState.toString()}\n${buildUrlState.toString()}\n${CLIENT_DOM_HELPERS}\n${FETCH_TIMEOUT_CLIENT}`;
