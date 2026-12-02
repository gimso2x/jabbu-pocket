import { refreshSkillMapIfDue } from "../ops/skill-map";
import type { DaemonContext } from "./daemon-context";

/**
 * The review sweep's daily job: rewrites `workspace/skill-map.md` once it is a day old (the file's own age is the clock,
 * so a restart does not rewrite it early). A failure is logged and never stops the sweep; nothing runs after shutdown.
 */
export function refreshSkillMap(ctx: DaemonContext, stopped: boolean): void {
	if (stopped) return;
	try {
		if (refreshSkillMapIfDue(ctx.options.config.homeDir, ctx.clock.now())) ctx.log.info("skill_map_refreshed", {});
	} catch (error) {
		ctx.log.warn("skill_map_refresh_failed", { error: String(error) });
	}
}
