import { effectiveLaneColumn, laneLandBadge } from "./channel-meta";
import type { DashboardSnapshot } from "./snapshot";
import { esc } from "./text";
import type { LaneInfo } from "./work-types";

/**
 * OpenBoard-style view pieces shipped into `SCRIPT` beside `renderDashboardMain`: the space rail, the pinned list, the
 * view toolbar and the lane kanban. Every function here is self-contained apart from `esc` (shipped by `text.ts`) and,
 * for the kanban, `effectiveLaneColumn`/`laneLandBadge` (shipped by `ops-renderers.ts`), plus the badge/state/at
 * helpers the caller passes in, so the server's first render and every client redraw are the same code.
 */

/** One space of the rail: 전체, 본체, or one peer install (`dashboard.peerHomes`). */
export interface SpaceInfo {
	id: string;
	label: string;
	/** Accent palette name the page puts on `documentElement.dataset.space`. */
	theme: string;
	/** Open TASKs and lanes in the space. */
	count: number;
	/** Of those, the ones that need the owner (blocked/review TASKs, lanes holding 보류). */
	warn: number;
}

/** A pinned entry of `jabbu-pins`: what to open, how to label it, and (for `item`) which view holds it. */
export interface PinnedEntry {
	kind: string;
	id: string;
	label: string;
	view?: string;
}

/**
 * The spaces of this snapshot, in rail order: 전체, 본체, then every peer install found on a TASK, thread or lane
 * (at most eight, so Alt+0…9 covers the rail). Counts are open TASKs plus lanes; warn is the owner-needs-a-look part.
 */
export function collectSpaces(s: DashboardSnapshot): SpaceInfo[] {
	const themes = ["indigo", "amber", "teal", "rose"];
	const installs: string[] = [];
	const note = (install: string | undefined): void => {
		if (install !== undefined && install !== "" && !installs.includes(install) && installs.length < 8)
			installs.push(install);
	};
	if (s.tasks.ok) for (const task of s.tasks.items) note(task.install);
	if (s.turns.ok) for (const thread of s.turns.threads) note(thread.install);
	if (s.lanes.ok) for (const lane of s.lanes.items) note(lane.install);
	const stat = (pick: (install: string | undefined) => boolean): { count: number; warn: number } => {
		const tasks = s.tasks.ok ? s.tasks.items.filter((task) => task.open && pick(task.install)) : [];
		const lanes = s.lanes.ok ? s.lanes.items.filter((lane) => pick(lane.install)) : [];
		return {
			count: tasks.length + lanes.length,
			warn:
				tasks.filter((task) => task.status === "blocked" || task.status === "review").length +
				lanes.filter((lane) => lane.uncertainCount > 0).length,
		};
	};
	const spaces: SpaceInfo[] = [
		{ id: "all", label: "전체", theme: "all", ...stat(() => true) },
		{ id: "self", label: s.botName || "본체", theme: "self", ...stat((install) => install === undefined) },
		...installs.map((install, index) => ({
			id: install,
			label: install,
			theme: themes[index % themes.length] ?? "indigo",
			...stat((value) => value === install),
		})),
	];
	return spaces;
}

/**
 * Whether an entry or lane belongs to the space: `""`/`all` take everything, `self` the ones without a peer install,
 * any other id the entries whose peer install (own, or the TASK/thread they carry) is that id.
 */
export function matchesSpace(
	item: { install?: string; task?: { install?: string }; thread?: { install?: string } },
	space: string | undefined,
): boolean {
	if (space === undefined || space === "" || space === "all") return true;
	const install = item.install ?? item.task?.install ?? item.thread?.install;
	return space === "self" ? install === undefined : install === space;
}

/** The space rail at the top of the sidebar: one button per space, its Alt number, name and count. */
export function renderSpaceRail(spaces: SpaceInfo[], active: string): string {
	const current = active === "" ? "all" : active;
	return `<div class="ob-spaces" role="group" aria-label="작업 공간">${spaces
		.map(
			(space, index) =>
				`<button type="button" class="ob-space" data-ob-space="${esc(space.id)}" data-space-accent="${esc(
					space.theme,
				)}" aria-pressed="${
					space.id === current
				}"${space.id === current ? ' aria-current="true"' : ""} title="${esc(`${space.label} · Alt+${index}`)}"><span class="ob-space-key">${index}</span><span class="ob-space-name">${esc(
					space.label,
				)}</span><span class="ob-space-n${space.warn > 0 ? " is-warn" : ""}">${space.count}</span></button>`,
		)
		.join("")}</div>`;
}

/** The 고정됨 section of the sidebar (`""` with no pins); at most eight entries, newest first. */
export function renderPinnedList(pins: PinnedEntry[]): string {
	const list = pins.filter((pin) => pin.id !== "").slice(0, 8);
	if (list.length === 0) return "";
	const rows = list.map((pin) => {
		const key = `${pin.kind}:${pin.id}`;
		const href =
			pin.kind === "item"
				? `?view=${encodeURIComponent(pin.view ?? "turns")}&item=${encodeURIComponent(pin.id)}`
				: `?${pin.kind}=${encodeURIComponent(pin.id)}`;
		const label = pin.label === "" ? pin.id : pin.label;
		return `<div class="ob-pin"><a class="ob-pin-open" href="${esc(href)}" data-pin-open="${esc(key)}" title="${esc(
			label,
		)}">${esc(label)}</a><button type="button" class="ob-pin-x" data-pin-off="${esc(
			key,
		)}" aria-label="${esc(`고정 해제: ${label}`)}">×</button></div>`;
	});
	return `<div class="ob-pins" aria-label="고정됨"><p class="ob-pins-head">고정됨 <span class="count-chip">${list.length}</span></p>${rows.join(
		"",
	)}</div>`;
}

/**
 * The view toolbar of the inbox and lanes: 표준/간략 always, 리스트/칸반 (both views have a board) and, for a space other
 * than 전체, its label chip with the reset button. `ui` is the page's layout state (`obLayout`, `density`).
 */
export function renderBoardToolbar(
	ui: { density?: string; obLayout?: string },
	spaces: SpaceInfo[],
	space: string,
): string {
	const compact = ui.density === "compact";
	const kanban = ui.obLayout === "kanban";
	const spaceLabel = space === "" ? "" : (spaces.find((item) => item.id === space)?.label ?? space);
	const seg = (kind: string, value: string, text: string, on: boolean): string =>
		`<button type="button" class="ob-seg" data-ob-${kind}="${value}" aria-pressed="${on}">${text}</button>`;
	const chip =
		spaceLabel === ""
			? ""
			: `<span class="ob-space-chip">${esc(
					spaceLabel,
				)}<button type="button" class="ob-chip-x" data-space-reset aria-label="공간 초기화">×</button></span>`;
	return `<div class="ob-toolbar" role="group" aria-label="보기 옵션">${seg("density", "full", "표준", !compact)}${seg(
		"density",
		"compact",
		"간략",
		compact,
	)}<span class="ob-tool-sep" aria-hidden="true"></span>${seg("layout", "list", "리스트", !kanban)}${seg(
		"layout",
		"kanban",
		"칸반",
		kanban,
	)}${chip}</div>`;
}

/** The snapshot as the space sees it: turns and lanes keep only that space's rows (`""`/`all` change nothing). */
export function scopeSnapshot(s: DashboardSnapshot, space: string): DashboardSnapshot {
	if (space === "" || space === "all") return s;
	return {
		...s,
		tasks: s.tasks.ok ? { ...s.tasks, items: s.tasks.items.filter((task) => matchesSpace(task, space)) } : s.tasks,
		turns: s.turns.ok
			? { ...s.turns, threads: s.turns.threads.filter((thread) => matchesSpace(thread, space)) }
			: s.turns,
		lanes: s.lanes.ok ? { ...s.lanes, items: s.lanes.items.filter((lane) => matchesSpace(lane, space)) } : s.lanes,
	};
}

/** What `renderDashboardMain` takes from this module in one call: the sidebar's rail and pins and the view toolbar. */
export interface OpenboardNav {
	rail: string;
	pins: string;
	toolbar: string;
	toggle: string;
}

/**
 * The three pieces the page draws with the space and layout state: the rail with the counts of this snapshot, the pins
 * the browser keeps, and the toolbar of the inbox and lanes.
 */
export function renderOpenboardNav(
	s: DashboardSnapshot,
	ui: { space?: string; pins?: PinnedEntry[]; sidebar?: string; density?: string; obLayout?: string },
): OpenboardNav {
	const space = ui.space ?? "";
	const spaces = collectSpaces(s);
	const sl = `사이드바 ${ui.sidebar === "1" ? "펼치기" : "접기"}`;
	return {
		rail: renderSpaceRail(spaces, space),
		pins: renderPinnedList(ui.pins ?? []),
		toolbar: renderBoardToolbar(ui, spaces, space),
		toggle: `<button type="button" class="ob-side-toggle" data-sidebar-toggle aria-pressed="${ui.sidebar === "1"}" title="${sl} (⌘S)" aria-label="${sl} (⌘S)"><svg class="ico nav-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 3h12v10H2zM6 3v10"/></svg><span>${sl}</span><kbd>⌘S</kbd></button>`,
	};
}

/** The render helpers the kanban borrows from `renderDashboardMain` (it is the caller's own badge/state/at closures). */
export interface KanbanHelpers {
	badge: (text: string, tone: string, html?: string) => string;
	state: (name: string) => string;
	at: (iso: string | null | undefined) => string;
	selected: string;
}

/**
 * The lanes view as a three-column board: 확인 필요 / 진행 중 / 완료·반영, each card carrying the bot, the state, the
 * landing badge, the repository, the update time and 보류, and opening in the detail panel like a list row.
 */
export function renderLanesKanban(lanes: LaneInfo[], helpers: KanbanHelpers): string {
	const columns: Array<[string, string]> = [
		["attention", "확인 필요"],
		["working", "진행 중"],
		["done", "완료·반영"],
	];
	const body = columns
		.map(([id, label]) => {
			const cards = lanes.filter((lane) => effectiveLaneColumn(lane) === id);
			const list =
				cards.length === 0
					? '<p class="ob-kempty">해당 레인 없음</p>'
					: cards
							.map((lane) => {
								const land = laneLandBadge(lane.landState);
								const on = helpers.selected !== "" && helpers.selected === lane.name;
								const meta = [
									lane.repo ?? "",
									`갱신 ${helpers.at(lane.updatedAt)}`,
									...(lane.uncertainCount > 0 ? [`보류 ${lane.uncertainCount}건`] : []),
								]
									.filter((part) => part !== "")
									.join(" · ");
								return `<a class="ob-kcard${on ? " is-selected" : ""}" href="?view=lanes&amp;item=${esc(
									encodeURIComponent(lane.name),
								)}" data-item="${esc(lane.name)}" data-row="${esc(lane.name)}"${
									on ? ' aria-current="true"' : ""
								}><p class="ob-ktitle">${esc(lane.title)}</p><div class="badges">${[
									...(lane.install === undefined ? [] : [helpers.badge(lane.install, "")]),
									helpers.state(lane.status),
									...(land === undefined ? [] : [helpers.badge(land[0], land[1])]),
								].join("")}</div><p class="ob-kmeta">${esc(meta)}</p>${
									lane.prUrl === undefined ? "" : '<span class="ob-kpr">PR 연결됨</span>'
								}</a>`;
							})
							.join("");
			return `<section class="ob-kcol" data-col="${id}" aria-label="${esc(label)}"><h3 class="ob-kcol-head">${esc(
				label,
			)} <span class="count-chip">${cards.length}</span></h3>${list}</section>`;
		})
		.join("");
	return `<div class="ob-lane-kanban" aria-label="레인 칸반">${body}</div>`;
}
