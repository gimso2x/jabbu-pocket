import type { Logger } from "../log";
import { readConfigText, recordLastGoodConfig } from "../ops/apply";
import type { ReloadPlan } from "./reload";

/**
 * After a reload: only a file the running daemon fully applies is a rollback target (restart-bound fields were
 * never booted on), and only while the file is still the text that was loaded.
 */
export function recordReloadedConfig(
	plan: Pick<ReloadPlan, "restartRequired">,
	homeDir: string,
	text: string | undefined,
	log: Logger,
): void {
	if (plan.restartRequired.length > 0)
		log.info("last_good_config_skipped", { reason: "restart_required", fields: plan.restartRequired.join(",") });
	else if (text === undefined || readConfigText(homeDir) !== text)
		log.warn("last_good_config_skipped", { reason: "config_changed_during_reload" });
	else recordLastGoodConfig(homeDir, (error) => log.warn("last_good_config_failed", { error }), text);
}
