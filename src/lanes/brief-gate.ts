import { gateHandoff } from "../dispatch/tool";
import type { AcceptanceItem } from "../lane-meta-deps";
import { frozenMessage } from "../ops/freeze";
import type { BorrowThreadRequest } from "./borrow-thread";
import { unmention } from "./chat-text";
import { LaneInputError } from "./manager-constants";
import type { LaneManagerDeps } from "./manager-types";

/**
 * The handoff risk scan of a lane brief, before the lane creates anything: the handoff gate of `jabbu_dispatch`
 * (`gateHandoff`). It scans what the worker's first prompt will carry — the title, the brief and the
 * acceptance items — not the brief alone: a title is short but free text, and so is an acceptance item. A high-risk
 * brief asks the owner on the lane's approval card; without an approver the start is refused like `gateHandoff`'s
 * `no_approver`. Returns the gate's reply suffix (advisory/approved, else "").
 */
export async function gateLaneBrief(
	deps: Pick<LaneManagerDeps, "requestApproval" | "frozen" | "log" | "extraDenyCommands">,
	input: {
		title?: string | undefined;
		brief?: string | undefined;
		/** The parsed acceptance items (`parseStartArgs`); their texts go to the worker verbatim. */
		acceptance?: readonly AcceptanceItem[] | undefined;
		channel: string;
		cwd?: string | undefined;
		parentOrigin?: string;
		borrowThread?: BorrowThreadRequest | undefined;
	},
): Promise<string> {
	const ask = deps.requestApproval;
	const parentOrigin = input.parentOrigin;
	try {
		// The title leads: a long brief is cut by the scan's 64 KiB cap, and the title must not fall past it.
		const scanned = [input.title ?? "", input.brief ?? "", ...(input.acceptance ?? []).map((item) => item.text)]
			.filter((part) => part !== "")
			.join("\n");
		const target =
			input.cwd === undefined || input.cwd.trim() === "" ? "작업 레인" : `작업 레인 (${unmention(input.cwd)})`;
		const gate = await gateHandoff(
			{
				originKey: parentOrigin ?? input.channel,
				approve:
					ask === undefined || parentOrigin === undefined
						? undefined
						: (summary, detail, signal = new AbortController().signal) =>
								ask({
									channel: input.channel,
									summary,
									detail: detail?.action === undefined ? detail : { ...detail, action: unmention(detail.action) },
									origin: {
										originKey: parentOrigin,
										channel: input.channel,
										...(input.borrowThread === undefined ? {} : { threadTs: input.borrowThread.threadId }),
									},
									signal,
								}),
				// An approval card can outlast a freeze: re-check before the start goes on.
				afterApproval: () => {
					const frozen = deps.frozen?.();
					if (frozen !== undefined) throw new LaneInputError(frozenMessage(frozen));
				},
				...(deps.extraDenyCommands === undefined ? {} : { extraDenyCommands: deps.extraDenyCommands }),
				log: deps.log,
			},
			scanned,
			new AbortController().signal,
			target,
		);
		return gate.suffix;
	} catch (error) {
		if (error instanceof LaneInputError) throw error;
		throw new LaneInputError(error instanceof Error ? error.message : String(error));
	}
}
