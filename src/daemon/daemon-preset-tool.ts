// A preset switch from inside a turn: `!preset`'s own judgement, offered to the omp child of a conversation as a host
// tool, so a turn can move its origin to another preset itself. The blocks come from the live config and the cursor from
// the ledger, so an argument is judged exactly as `!preset` judges it. The calling turn ends on its child; the daemon
// compares every child's start settings at that end (`PresetReload`), so the next turn opens under the chosen preset.

import { applyOriginPreset, expectedOriginSettings, matchPresetArg, presetAppliedText } from "../core/presets";
import type { HostToolDef } from "../safety/host-tools";
import type { DaemonContext } from "./daemon-context";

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
				const deps = { store, originKey, presets: () => presets };
				const before = expectedOriginSettings(deps, store.getOrigin(originKey));
				applyOriginPreset(store, originKey, pick);
				const after = expectedOriginSettings(deps, store.getOrigin(originKey));
				// The start settings hold no pin (`!model` here or in the channel): when the switch changes the one in force,
				// ask for the stop here.
				if (before.pinnedModel !== after.pinnedModel || before.pinnedThinking !== after.pinnedThinking)
					await ctx.router?.mailbox(originKey)?.stopWhenIdle();
				ctx.log.info("preset_set", { origin: originKey, preset: pick.kind === "preset" ? pick.name : null });
				return presetAppliedText(deps, pick);
			},
		},
	];
}
