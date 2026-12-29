import { expectedOriginSettings, resolveOriginPreset } from "../core/presets";
import { buildDispatchTool } from "../dispatch/tool";
import type { DispatchApprove, HostToolDef } from "../safety/host-tools";
import type { WorkerPromptInput } from "../store/db-rows";
import { diskHeadroom, resolvedCeiling } from "../turn/host-resources";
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

/** The dispatch tool builder of `originKey` with the config as it is now (live getters read the last reload). */
export function dispatchToolOf(ctx: DaemonContext, originKey: string): (approve: DispatchApprove) => HostToolDef {
	const { config } = ctx.options;
	const presetOf = () =>
		ctx.options.config.presets === undefined || ctx.store === undefined
			? undefined
			: resolveOriginPreset(ctx.store, ctx.options.config.presets, originKey)?.preset;
	const ompProfile = presetOf()?.ompProfile ?? config.ompProfile;
	const ompConfigOverlay = presetOf()?.ompConfigOverlay ?? config.ompConfigOverlay;
	return (approve) =>
		buildDispatchTool({
			originKey,
			log: ctx.log,
			homeDir: config.homeDir,
			workspaceDir: config.workspaceDir,
			ompExecutable: config.ompExecutable,
			approve,
			...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
			...(ompProfile === undefined ? {} : { ompProfile }),
			...(ompConfigOverlay === undefined ? {} : { ompConfigOverlay }),
			modelSettings: () => modelSettingsOf(ctx, originKey),
			dispatchPool: () => ctx.options.config.dispatchPool,
			dispatchHosts: () => ctx.options.config.dispatchHosts,
			extraDenyCommands: () => ctx.options.config.hostTools?.extraDenyCommands,
			extraForbiddenPaths: () => ctx.options.config.hostTools?.extraForbiddenPaths,
			frozen: ctx.frozen,
			offload: {
				...(ctx.options.statfs === undefined
					? {}
					: { diskHeadroom: (path: string) => diskHeadroom(path, ctx.options.statfs) }),
				...(ctx.options.hostLoad === undefined ? {} : { hostLoad: ctx.options.hostLoad }),
				hostSessions: {
					ceiling: resolvedCeiling(ctx.options.config.hostSessionCeiling),
					onPressure: () => ctx.requestIdleSweep(),
					releaseStandby: async () => (await ctx.options.standby?.release()) === true,
				},
				now: () => ctx.clock.now(),
			},
			...(ctx.store === undefined
				? {}
				: { recordPrompt: (input: WorkerPromptInput) => ctx.store?.recordWorkerPrompt(input) }),
		});
}
