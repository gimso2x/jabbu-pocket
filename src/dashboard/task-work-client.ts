import { isTaskOrigin } from "../core/origin-prefixes";
import type { TaskRow } from "../tasks/ledger";
import type { DashboardSnapshot, TaskInfo } from "./snapshot";
import { esc } from "./text";

/**
 * The 작업 내역 panel of a headless [TASK]: the snapshot's part (what runs the worker, its thread kept out of the turn
 * board), the panel's markup and the page script that fills it.
 */

/** {@link TaskInfo}'s `runtime`: a headless worker's session (`jabbu/task/<agent>`) shows in the 작업 내역 panel. */
export interface TaskRuntimeField {
	runtime: TaskRow["runtime"];
}

const innerOrigin = (key: string): string => {
	const colon = key.indexOf(":");
	return colon >= 0 && !key.slice(0, colon).includes("/") ? key.slice(colon + 1) : key;
};

/** The turn section without [TASK] worker threads (own or peer): their conversation is shown in TASK detail. */
export function withoutTaskThreads(section: DashboardSnapshot["turns"]): DashboardSnapshot["turns"] {
	return section.ok
		? { ...section, threads: section.threads.filter((thread) => !isTaskOrigin(innerOrigin(thread.originKey))) }
		: section;
}

/**
 * The 작업 내역 panel of a headless TASK (`""` for a herdr one, which keeps its board card): its worker session's
 * conversation (`api/thread/conversation`) and running turn (`api/thread/live/events`) on origin `jabbu/task/<agent>`.
 * Self-contained (shipped to the page; {@link TASK_WORK_CLIENT} fills the slots).
 */
export function renderTaskWork(task: TaskInfo): string {
	if (task.runtime !== "headless") return "";
	// `taskOriginKey` of src/lanes/status.ts, spelled out: this function runs in the page too.
	const raw = task.install ? `${task.install}:jabbu/task/${task.agent}` : `jabbu/task/${task.agent}`;
	const origin = encodeURIComponent(raw);
	const running = task.worker?.ok === true && task.worker.status === "working";
	return `<section class="task-work" aria-label="작업 내역" data-task-work="${esc(task.taskId)}" data-conversation="api/thread/conversation?origin=${origin}" data-live="api/thread/live/events?origin=${origin}" data-running="${running ? "1" : ""}"><h3 class="h3">작업 내역</h3><div class="task-work-conv" data-task-work-conv><p class="block-note">대화를 불러오는 중이에요</p></div><div class="live-slot" data-task-work-live></div></section>`;
}

/** The panel's rules, appended to the page stylesheet (`PAGE_CSS`). */
export const TASK_WORK_STYLE = `.task-work { display: flex; flex-direction: column; gap: var(--stack-s); min-width: 0; padding-top: var(--stack-m); border-top: 1px solid var(--c-line); }
.task-work-conv { display: flex; flex-direction: column; gap: var(--stack-s); min-width: 0; }
`;

/**
 * The page script of the panel (prepended to the boot script): `taskWork.paint(head, html)` replaces the detail head
 * and refills the panel from its own state, so a snapshot redraw keeps the conversation. The conversation and live
 * reads are the page's own GETs; the panel is read-only.
 */
export const TASK_WORK_CLIENT = `const renderTaskWork = ${renderTaskWork.toString()};
const taskWork = (() => {
	let head = null;
	let work = null;
	const panelOf = () => {
		const panel = head && head.querySelector("[data-task-work]");
		return panel && work && panel.getAttribute("data-task-work") === work.id ? panel : null;
	};
	function stop() {
		if (work && work.source) work.source.close();
		work = null;
	}
	function paint() {
		const panel = panelOf();
		if (!panel) return;
		const conv = panel.querySelector("[data-task-work-conv]");
		if (work.convSeq > 0 && conv.getAttribute("data-seq") !== String(work.convSeq)) {
			conv.innerHTML = work.conv;
			conv.setAttribute("data-seq", String(work.convSeq));
		}
		const live = panel.querySelector("[data-task-work-live]");
		if (live.getAttribute("data-seq") !== String(work.liveSeq)) {
			live.innerHTML = work.live;
			live.setAttribute("data-seq", String(work.liveSeq));
		}
	}
	async function load(w, before) {
		try {
			const response = await fetchTimeout(w.url + (before ? "&before=" + encodeURIComponent(before) : ""), { cache: "no-store" }, 8000);
			if (!response.ok) throw new Error("HTTP " + response.status);
			const body = await response.json();
			if (work !== w) return;
			if (Array.isArray(body.turns)) {
				w.turns = before ? body.turns.concat(w.turns) : body.turns;
				w.cursor = body.cursor;
			}
			w.conv = renderConversation(Array.isArray(body.turns) ? { turns: w.turns, cursor: w.cursor } : body, "omp", renderMarkdown, Date.now());
		} catch (error) {
			if (work !== w) return;
			console.error(error);
			w.conv = '<p class="block-note">대화를 읽지 못했어요. 다시 시도해 주세요.</p>';
		}
		w.convSeq += 1;
		paint();
	}
	function listen() {
		head.addEventListener("click", (event) => {
			const more = event.target.closest("[data-task-work] button[data-before]");
			if (!more) return;
			// The page's own handler would read these as its conversation tab's buttons.
			event.stopPropagation();
			more.disabled = true;
			if (work) load(work, more.getAttribute("data-before"));
		});
	}
	/** Replaces the detail head with html, then starts a new panel's reads or refills the kept one. */
	function paintHead(target, shown) {
		if (head !== target) {
			head = target;
			listen();
		}
		head.innerHTML = shown;
		const panel = head.querySelector("[data-task-work]");
		const id = panel ? panel.getAttribute("data-task-work") : null;
		if (!work || work.id !== id) {
			stop();
			if (!id) return;
			work = { id: id, url: panel.getAttribute("data-conversation"), turns: [], cursor: undefined, conv: "", convSeq: 0, live: "", liveSeq: 0, source: null };
			load(work);
		}
		const running = panel.getAttribute("data-running") === "1";
		if (running && !work.source) {
			const mine = work;
			mine.source = new EventSource(panel.getAttribute("data-live"));
			mine.source.addEventListener("live", (event) => {
				// A closed detail panel keeps no stream open.
				if (work !== mine || !head.isConnected || !document.body.classList.contains("detail-open")) return stop();
				const body = JSON.parse(event.data);
				const ended = mine.live !== "" && !(body && body.live);
				mine.live = renderLiveTurn(body && body.live ? body.live : null, renderMarkdown, { error: body && body.error ? body.error : "" });
				mine.liveSeq += 1;
				if (ended) load(mine);
				paint();
			});
		} else if (!running && work.source) {
			work.source.close();
			work.source = null;
			work.live = "";
			work.liveSeq += 1;
			load(work);
		}
		paint();
	}
	return { paint: paintHead };
})();
`;
