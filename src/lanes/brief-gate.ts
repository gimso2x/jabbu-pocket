import type { AcceptanceItem } from "../lane-meta-deps";
import { refuseOwnerDenied } from "../safety/owner-deny";
import { LaneInputError } from "./manager-constants";
import type { LaneManagerDeps } from "./manager-types";

/**
 * Refuses a lane whose worker prompt names a command of the owner's deny list (`hostTools.extraDenyCommands`), before
 * the lane creates anything. It reads what the worker's first prompt will carry — the title, the brief and the
 * acceptance items — not the brief alone: a title is short but free text, and so is an acceptance item.
 */
export function gateLaneBrief(
	deps: Pick<LaneManagerDeps, "log" | "extraDenyCommands">,
	input: {
		title?: string | undefined;
		brief?: string | undefined;
		/** The parsed acceptance items (`parseStartArgs`); their texts go to the worker verbatim. */
		acceptance?: readonly AcceptanceItem[] | undefined;
		channel: string;
		parentOrigin?: string;
	},
): void {
	// The title leads: a long brief is cut by the scan's 64 KiB cap, and the title must not fall past it.
	const prompt = [input.title ?? "", input.brief ?? "", ...(input.acceptance ?? []).map((item) => item.text)]
		.filter((part) => part !== "")
		.join("\n");
	try {
		refuseOwnerDenied({ ...deps, originKey: input.parentOrigin ?? input.channel }, prompt);
	} catch (error) {
		throw new LaneInputError(error instanceof Error ? error.message : String(error));
	}
}
