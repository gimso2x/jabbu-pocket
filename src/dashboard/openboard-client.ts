/**
 * The page script of the OpenBoard layer (shipped after the renderers, before `boot()`): the browser-only state the
 * server cannot know — the active space, the collapsed sidebar, the card density, the layout and the pins all live in
 * `localStorage` — plus the keys (Alt+0…9, ⌘S, `[`, `p`), the clicks on its own controls and the ⌘K commands it adds.
 * `boot()` owns the page; this module only touches the classes and `data-` attributes its own markup carries.
 */
/** Order-free, multi-word search of the ⌘K palette: every whitespace-separated token must match somewhere (`뚱기 실패`). */
export function matchMultiWord(haystack: string, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle === "") return true;
	const text = haystack.toLowerCase();
	return needle.split(/\s+/).every((token) => text.includes(token));
}

export const OPENBOARD_CLIENT = `${matchMultiWord.toString()}
function openboardClient(ctx) {
	const ui = ctx.ui;
	const SPACE_KEY = "jabbu-space", PIN_KEY = "jabbu-pins", SIDE_KEY = "jabbu-sidebar-collapsed", DENSITY_KEY = "jabbu-density", LAYOUT_KEY = "jabbu-layout";
	const read = (key, fallback) => {
		try {
			const raw = localStorage.getItem(key);
			return raw === null ? fallback : raw;
		} catch {
			// catch-ok: a blocked storage leaves the session default for this page
			return fallback;
		}
	};
	const write = (key, value) => {
		try {
			localStorage.setItem(key, value);
		} catch {
			// catch-ok: the setting still applies for this page when persistence is refused
		}
	};
	const readPins = () => {
		const raw = read(PIN_KEY, "");
		if (raw === "") return [];
		try {
			const list = JSON.parse(raw);
			return Array.isArray(list)
				? list.filter((pin) => pin && typeof pin.kind === "string" && typeof pin.id === "string" && pin.id !== "").slice(0, 8)
				: [];
		} catch {
			// catch-ok: a hand-edited or half-written pin list is dropped, not fatal
			return [];
		}
	};
	const pins = () => (Array.isArray(ui.pins) ? ui.pins : []);
	const savePins = (list) => {
		ui.pins = list.slice(0, 8);
		write(PIN_KEY, JSON.stringify(ui.pins));
	};
	const space = () => (typeof ui.space === "string" ? ui.space : "");
	const spaceButton = () => {
		const id = space() === "" ? "all" : space();
		return [...document.querySelectorAll(".ob-space[data-ob-space]")].find((item) => item.getAttribute("data-ob-space") === id);
	};
	const applySpace = () => {
		const btn = spaceButton();
		const accent = (btn && btn.getAttribute("data-space-accent")) || (space() === "" ? "all" : space());
		document.documentElement.setAttribute("data-space", accent);
	};
	const setSpace = (id) => {
		ui.space = id === "all" ? "" : id;
		write(SPACE_KEY, ui.space === "" ? "all" : ui.space);
		applySpace();
		ctx.redraw();
	};
	const setSidebar = (collapsed) => {
		ui.sidebar = collapsed ? "1" : "";
		write(SIDE_KEY, collapsed ? "1" : "0");
		document.body.classList.toggle("sidebar-collapsed", collapsed);
		ctx.redraw();
	};
	const setDensity = (mode) => {
		ui.density = mode === "compact" ? "compact" : "";
		write(DENSITY_KEY, ui.density === "compact" ? "compact" : "full");
		document.body.classList.toggle("density-compact", ui.density === "compact");
		ctx.redraw();
	};
	const setLayout = (mode) => {
		ui.obLayout = mode === "kanban" ? "kanban" : "";
		write(LAYOUT_KEY, ui.obLayout === "kanban" ? "kanban" : "list");
		ctx.redraw();
	};
	const pinned = (target) => !!target && pins().some((pin) => pin.kind === target.kind && pin.id === target.id);
	const paint = () => {
		const btn = document.querySelector("[data-pin-toggle]");
		if (!btn) return;
		const target = ctx.target();
		const on = pinned(target);
		btn.hidden = !target;
		btn.setAttribute("aria-pressed", String(on));
		btn.setAttribute("aria-label", on ? "고정 해제 (p)" : "고정 (p)");
		btn.textContent = on ? "고정됨" : "고정";
	};
	const togglePin = () => {
		const target = ctx.target();
		if (!target) return ctx.toast("고정할 항목을 먼저 열어 주세요");
		if (pinned(target)) {
			savePins(pins().filter((pin) => !(pin.kind === target.kind && pin.id === target.id)));
			ctx.toast("고정을 풀었어요");
		} else {
			const title = document.getElementById("detail-title");
			const label = (title && title.textContent ? title.textContent : target.id).trim().slice(0, 60);
			const view = target.kind === "item" ? ui.view : "";
			savePins([{ kind: target.kind, id: target.id, label: label, view: view }, ...pins()]);
			ctx.toast("고정했어요");
		}
		paint();
		ctx.redraw();
	};
	const click = (target, event) => {
		const btn = target.closest(".ob-space[data-ob-space]");
		if (btn) {
			event.preventDefault();
			return setSpace(btn.getAttribute("data-ob-space") || "all"), true;
		}
		if (target.closest("[data-space-reset]")) {
			event.preventDefault();
			return setSpace("all"), true;
		}
		const density = target.closest("[data-ob-density]");
		if (density) {
			event.preventDefault();
			return setDensity(density.getAttribute("data-ob-density") || "full"), true;
		}
		const layout = target.closest("[data-ob-layout]");
		if (layout) {
			event.preventDefault();
			return setLayout(layout.getAttribute("data-ob-layout") || "list"), true;
		}
		if (target.closest("[data-sidebar-toggle]")) {
			event.preventDefault();
			return setSidebar(ui.sidebar !== "1"), true;
		}
		if (target.closest("[data-pin-toggle]")) {
			event.preventDefault();
			return togglePin(), true;
		}
		const off = target.closest("[data-pin-off]");
		if (off) {
			event.preventDefault();
			const key = off.getAttribute("data-pin-off") || "";
			savePins(pins().filter((pin) => pin.kind + ":" + pin.id !== key));
			paint();
			ctx.redraw();
			return true;
		}
		const open = target.closest("[data-pin-open]");
		if (open) {
			event.preventDefault();
			const key = open.getAttribute("data-pin-open") || "";
			const pin = pins().find((item) => item.kind + ":" + item.id === key);
			if (pin) reveal(pin.kind, pin.id, pin.view);
			return true;
		}
		return false;
	};
	const reveal = (kind, id, view) => {
		if (view && view !== ui.view) ctx.go(view);
		ctx.reveal({ kind: kind, id: id });
	};
	const key = (event) => {
		if (event.altKey && !event.metaKey && !event.ctrlKey && /^[0-9]$/.test(event.key)) {
			const btn = [...document.querySelectorAll(".ob-space[data-ob-space]")].find((item) => {
				const badge = item.querySelector(".ob-space-key");
				return badge !== null && badge.textContent === event.key;
			});
			if (!btn) return false;
			return setSpace(btn.getAttribute("data-ob-space") || "all"), true;
		}
		if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") return setSidebar(ui.sidebar !== "1"), true;
		if (event.metaKey || event.ctrlKey || event.altKey) return false;
		if (event.key === "[") return setSidebar(ui.sidebar !== "1"), true;
		if (event.key === "p") return togglePin(), true;
		return false;
	};
	const commands = () => {
		const list = [...document.querySelectorAll(".ob-space[data-ob-space]")].map((btn) => {
			const name = btn.querySelector(".ob-space-name");
			const id = btn.getAttribute("data-ob-space") || "all";
			return { label: "공간: " + (name && name.textContent ? name.textContent : id), sub: "Space", run: () => setSpace(id) };
		});
		list.push({ label: "사이드바 " + (ui.sidebar === "1" ? "펼치기" : "접기"), sub: "⌘S", run: () => setSidebar(ui.sidebar !== "1") });
		list.push({
			label: "카드 밀도: " + (ui.density === "compact" ? "표준" : "간략"),
			sub: "Density",
			run: () => setDensity(ui.density === "compact" ? "full" : "compact"),
		});
		list.push({
			label: "레이아웃: " + (ui.obLayout === "kanban" ? "리스트" : "칸반"),
			sub: "Layout",
			run: () => setLayout(ui.obLayout === "kanban" ? "list" : "kanban"),
		});
		for (const pin of pins()) list.push({ label: "고정 열기: " + (pin.label || pin.id), sub: "Pinned", run: () => reveal(pin.kind, pin.id, pin.view) });
		if (ctx.target()) list.push({ label: "고정: 지금 연 항목", sub: "p", run: togglePin });
		const snap = ctx.snap();
		if (snap && snap.turns && snap.turns.ok) {
			for (const thread of snap.turns.threads) list.push({ label: "스레드 이동: " + thread.title, sub: thread.install || "턴", run: () => reveal("item", thread.originKey, "turns") });
		}
		if (snap && snap.lanes && snap.lanes.ok) {
			for (const lane of snap.lanes.items) list.push({ label: "레인 이동: " + lane.title, sub: lane.name, run: () => reveal("item", lane.name, "lanes") });
		}
		if (snap && snap.monitors && snap.monitors.ok) {
			for (const monitor of snap.monitors.items) list.push({ label: "모니터 이동: " + monitor.name, sub: "모니터", run: () => reveal("item", monitor.id, "monitors") });
		}
		return list;
	};
	const sync = () => {
		ui.space = read(SPACE_KEY, "all");
		if (ui.space === "all") ui.space = "";
		ui.sidebar = read(SIDE_KEY, "0") === "1" ? "1" : "";
		ui.density = read(DENSITY_KEY, "full") === "compact" ? "compact" : "";
		ui.obLayout = read(LAYOUT_KEY, "list") === "kanban" ? "kanban" : "";
		ui.pins = readPins();
		document.body.classList.toggle("sidebar-collapsed", ui.sidebar === "1");
		document.body.classList.toggle("density-compact", ui.density === "compact");
		applySpace();
	};
	sync();
	return { click: click, key: key, commands: commands, sync: sync, paint: paint };
}
`;
