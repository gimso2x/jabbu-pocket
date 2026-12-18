import { renderDiffDetail, renderItemDetail } from "./detail";
import type { DashboardSnapshot } from "./snapshot";

type OpenDetail = { kind: "item" | "diff"; id: string } | undefined;

/** The server-rendered head of the open detail panel. */
export function detailHeadOf(snapshot: DashboardSnapshot, view: string | undefined, open: OpenDetail): string {
	if (open?.kind === "item") return renderItemDetail(snapshot, view ?? "inbox", open.id);
	if (open?.kind === "diff") return renderDiffDetail(open.id);
	return "";
}
