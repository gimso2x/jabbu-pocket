import { renderDiffDetail, renderItemDetail, renderTaskDetail } from "./detail";
import type { DashboardSnapshot, FlowChainInfo } from "./snapshot";

type OpenDetail = { kind: "task" | "item" | "diff"; id: string } | undefined;

/** The server-rendered head of the open detail panel. The flow chain is the one whose steps include the TASK. */
export function detailHeadOf(
	snapshot: DashboardSnapshot,
	view: string | undefined,
	open: OpenDetail,
	tasks: Extract<DashboardSnapshot["tasks"], { ok: true }>["items"],
): string {
	const chainOf = (id: string | undefined): FlowChainInfo | undefined =>
		id === undefined || !snapshot.flows?.ok
			? undefined
			: snapshot.flows.items.find((chain) => chain.tasks.some((step) => step.taskId === id));
	if (open?.kind === "task") {
		return renderTaskDetail(
			open.id,
			tasks.find((entry) => entry.taskId === open.id),
			chainOf(open.id),
		);
	}
	if (open?.kind === "item") return renderItemDetail(snapshot, view ?? "inbox", open.id);
	if (open?.kind === "diff") return renderDiffDetail(open.id);
	return "";
}
