import { expectedOriginSettings, resolveOriginPreset } from "../core/presets";
import { buildDispatchTool } from "../dispatch/tool";
import type { HostToolDef } from "../safety/host-tools";
import type { DaemonContext } from "./daemon-context";

/** The model and thinking `originKey`'s own child would run on now, for `omp -p`; none for an agy one (its names and levels are not omp's). */
function modelSettingsOf(ctx: DaemonContext, originKey: string): { model?: string; thinking?: string } {
	const { config } = ctx.options;
	const { store } = ctx;
	if (store === undefined || config.agent === "agy") return {};
	const { model, thinking } = expectedOriginSettings(
		{
			store,
			originKey,
			presets: () => config.presets,
			defaultModel: config.model,
			defaultThinking: config.thinking,
		},
		store.getOrigin(originKey),
	);
	if (model?.startsWith("agy/")) return {};
	return { ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
}

/** The dispatch tool of `originKey` with the config as it is now (live getters read the last reload). */
export function dispatchToolOf(ctx: DaemonContext, originKey: string): HostToolDef {
	const { config } = ctx.options;
	const presetOf = () =>
		ctx.options.config.presets === undefined || ctx.store === undefined
			? undefined
			: resolveOriginPreset(ctx.store, ctx.options.config.presets, originKey)?.preset;
	const ompProfile = presetOf()?.ompProfile ?? config.ompProfile;
	const ompConfigOverlay = presetOf()?.ompConfigOverlay ?? config.ompConfigOverlay;
	return buildDispatchTool({
		originKey,
		log: ctx.log,
		homeDir: config.homeDir,
		workspaceDir: config.workspaceDir,
		ompExecutable: config.ompExecutable,
		...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
		...(ompProfile === undefined ? {} : { ompProfile }),
		...(ompConfigOverlay === undefined ? {} : { ompConfigOverlay }),
		modelSettings: () => modelSettingsOf(ctx, originKey),
		extraDenyCommands: () => ctx.options.config.hostTools?.extraDenyCommands,
		frozen: ctx.frozen,
	});
}
