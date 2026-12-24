// A preset switch from inside a turn: `!preset`'s own judgement, offered to the omp child of a conversation as a host
// tool, so a turn can move its origin to another preset itself. The blocks come from the live config and the cursor from
// the ledger, so an argument is judged exactly as `!preset` judges it. The calling turn ends on its child; the daemon
// compares every child's start settings at that end (`PresetReload`), so the next turn opens under the chosen preset.

import { applyOriginPreset, matchPresetArg, presetTitle } from "../core/presets";
import type { HostToolDef } from "../safety/host-tools";
import type { DaemonContext } from "./daemon-context";

/** `!preset`'s reset answer, repeated here because only the tool answers it (the command owns its own copy). */
const RESET_ANSWER = "↩️ 프리셋을 해제했습니다. 이 대화방의 다음 작업은 config 기본 설정으로 시작합니다.";

/**
 * The preset tool of `originKey`: none when no preset is configured. `preset` takes a name, a label or a unique
 * fragment of either, and the reset words `!preset` takes clear it; the answer is the one `!preset` gives.
 */
export function buildPresetTool(ctx: DaemonContext, originKey: string): HostToolDef[] {
	const configured = ctx.options.config.presets;
	if (configured === undefined) return [];
	const names = Object.keys(configured);
	if (names.length === 0) return [];
	return [
		{
			name: "jabbu_set_preset",
			label: "Set preset",
			description: `Switch this conversation to one of the configured presets (${names.join(", ")}); a switch applies from the next turn.`,
			parameters: {
				type: "object",
				properties: {
					preset: {
						type: "string",
						description: "Preset name, label or a unique fragment of either; 기본 (or default/reset/off) clears it.",
					},
				},
				required: ["preset"],
				additionalProperties: false,
			},
			execute: async (params) => {
				const store = ctx.store;
				if (store === undefined) throw new Error("daemon store is not started");
				// The tool outlives a reload: judge the arguments by the presets as the last reload left them.
				const presets = ctx.options.config.presets;
				const liveNames = presets === undefined ? [] : Object.keys(presets);
				if (presets === undefined || liveNames.length === 0) return "설정된 프리셋이 없습니다.";
				const presetArg = typeof params.preset === "string" ? params.preset.trim() : "";
				if (presetArg === "") throw new Error("jabbu_set_preset needs a non-empty string preset");
				const pick = matchPresetArg(presets, presetArg);
				if (pick.kind === "ambiguous") {
					return `프리셋을 하나로 고를 수 없습니다: ${presetArg}\n${pick.candidates.join("\n")}`;
				}
				if (pick.kind === "missing") {
					return `그런 프리셋이 없습니다: ${presetArg}\n있는 프리셋: ${liveNames.join(", ")}`;
				}
				const own = store.getOrigin(originKey);
				const pinned = own !== undefined && (own.model !== null || own.thinking !== null);
				applyOriginPreset(store, originKey, pick);
				// The switch clears a `!model`/`!thinking` pin, which the start settings do not hold: ask for the stop here.
				if (pinned) await ctx.router?.mailbox(originKey)?.stopWhenIdle();
				ctx.log.info("preset_set", { origin: originKey, preset: pick.kind === "preset" ? pick.name : null });
				if (pick.kind === "reset") return RESET_ANSWER;
				const chosen = presets[pick.name] ?? {};
				return `🔀 프리셋을 ${presetTitle(pick.name, chosen)}(으)로 바꿨습니다. 이 대화방의 다음 작업부터 적용됩니다.`;
			},
		},
	];
}
