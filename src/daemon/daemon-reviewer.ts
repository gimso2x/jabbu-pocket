import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { attachRemoteQa } from "../lanes/qa-remote";
import type { LaneReviewDeps } from "../lanes/review";
import type { Logger } from "../log";
import type { ProcessRunner } from "../omp/process-runner-types";
import { headlessFloorsPrompt } from "../safety/prompt";
import { roleSoulPrompt, soulFilesOf } from "../safety/prompt-files";

/**
 * The independent review's deps before an auto-merge: a one-shot `omp -p` under the same safety floors, with the
 * `souls/review.md` identity appended (read per review, so an edit applies to the next one).
 */
export function reviewerDeps(
	configOrGetter: JabbuConfig | (() => JabbuConfig),
	log: Pick<Logger, "warn">,
	run: ProcessRunner | undefined,
): Omit<LaneReviewDeps, "headOf" | "now"> {
	const getConfig = typeof configOrGetter === "function" ? configOrGetter : () => configOrGetter;
	const config = getConfig();
	const souls = soulFilesOf(config.homeDir);
	const deps: Omit<LaneReviewDeps, "headOf" | "now"> = {
		ompBin: config.ompExecutable,
		...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
		systemPromptAppendix: headlessFloorsPrompt(join(config.homeDir, "secrets"), undefined, config.promptLanguage),
		roleSoul: () =>
			roleSoulPrompt("review", souls, (error, path) => log.warn("persona_unreadable", { path, error: String(error) })),
		reviewsDir: join(config.homeDir, "reviews"),
		...(run === undefined ? {} : { run }),
	};
	return attachRemoteQa(deps, {
		dispatchPool: () => getConfig().dispatchPool,
		dispatchHosts: () => getConfig().dispatchHosts,
		laneLand: () => getConfig().lanes?.land,
	});
}
