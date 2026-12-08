import type { BoardPanel } from "./board";
import { renderDetailHead, renderDiffDetail, renderItemDetail, renderTaskDetail } from "./detail";
import { cardWithSay } from "./inbox";
import type { DashboardSnapshot, FlowChainInfo } from "./snapshot";

type OpenDetail = { kind: "card" | "task" | "item" | "diff"; id: string } | undefined;

/**
 * The server-rendered head of the open detail panel, and — for a card — its TASK's flow Discord link (the bar shows it
 * beside the head). The flow chain is the one whose steps include the TASK.
 */
export function detailHeadOf(
	snapshot: DashboardSnapshot,
	view: string | undefined,
	open: OpenDetail,
	live: Extract<BoardPanel, { ok: true }> | undefined,
	tasks: Extract<DashboardSnapshot["tasks"], { ok: true }>["items"],
): { headHtml: string; cardChainHref: string } {
	const chainOf = (id: string | undefined): FlowChainInfo | undefined =>
		id === undefined || !snapshot.flows?.ok
			? undefined
			: snapshot.flows.items.find((chain) => chain.tasks.some((step) => step.taskId === id));
	if (open?.kind === "card") {
		const onBoard = live?.cards.find((entry) => entry.key === open.id);
		const found = onBoard === undefined ? undefined : cardWithSay(snapshot, onBoard);
		const owner = found?.taskId === undefined ? undefined : tasks.find((entry) => entry.taskId === found.taskId);
		const chain = chainOf(found?.taskId);
		return {
			headHtml: renderDetailHead(open.id, found, owner, live?.generatedAt ?? 0, chain),
			cardChainHref: chain?.discordHref ?? "",
		};
	}
	let headHtml = "";
	if (open?.kind === "task") {
		const key = live?.cards.find((entry) => entry.taskId === open.id)?.key;
		const owner = tasks.find((entry) => entry.taskId === open.id);
		headHtml = renderTaskDetail(open.id, owner, key, chainOf(open.id));
	} else if (open?.kind === "item") {
		headHtml = renderItemDetail(snapshot, view ?? "inbox", open.id);
	} else if (open?.kind === "diff") {
		headHtml = renderDiffDetail(open.id);
	}
	return { headHtml, cardChainHref: "" };
}
