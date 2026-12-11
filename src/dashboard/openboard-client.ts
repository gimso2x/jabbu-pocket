/**
 * The page script of the OpenBoard layer (shipped after the renderers, before `boot()`): the browser-only state the
 * server cannot know — the active space, the collapsed sidebar, the card density, the layout and the pins all live in
 * `localStorage` — plus the clicks on its own controls.
 * `boot()` owns the page; this module only touches the classes and `data-` attributes its own markup carries.
 */
export const OPENBOARD_CLIENT = `function openboardClient(ctx) {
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
		btn.setAttribute("aria-label", on ? "고정 해제" : "고정");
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
	return { click: click, sync: sync, paint: paint };
}
`;
