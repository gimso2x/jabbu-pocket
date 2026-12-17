import { resolveOriginPreset } from "../core/presets";
import { buildDispatchTool } from "../dispatch/tool";
import type { DispatchApprove, HostToolDef } from "../safety/host-tools";
import type { WorkerPromptInput } from "../store/db-rows";
import { diskHeadroom, resolvedCeiling } from "../turn/host-resources";
import type { DaemonContext } from "./daemon-context";
import { taskMailboxPort } from "./daemon-task-resume";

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
			dispatchPool: () => ctx.options.config.dispatchPool,
			dispatchHosts: () => ctx.options.config.dispatchHosts,
			laneLand: () => ctx.options.config.lanes?.land,
			...(config.workerOmpArgs === undefined ? {} : { workerOmpArgs: config.workerOmpArgs }),
			// A live setting like the lane manager's: each new [TASK] reads the config the last reload left.
			laneModels: () => presetOf()?.laneModels ?? ctx.options.config.lanes?.models,
			workerAgy: () => ctx.options.config.workerAgy,
			extraDenyCommands: () => ctx.options.config.hostTools?.extraDenyCommands,
			...(config.herdrBoard === undefined ? {} : { herdrBoard: config.herdrBoard }),
			...(config.herdr === undefined ? {} : { herdr: config.herdr }),
			frozen: ctx.frozen,
			...(ctx.store === undefined
				? {}
				: {
						tasks: {
							ledger: ctx.store.tasks,
							threadRef: () =>
								ctx.router?.mailbox(originKey).state.threadRef ?? ctx.store?.latestInboundThread(originKey),
							rootText: (threadRef: string) => ctx.store?.getInbound(threadRef)?.textRef,
							channels: ctx.channels,
							headless: taskMailboxPort(ctx),
							now: () => ctx.clock.now(),
							timezone: config.timezone,
							...(config.promptLanguage === undefined ? {} : { promptLanguage: config.promptLanguage }),
							...(ompProfile === undefined ? {} : { ompProfile }),
							idStart: () => ctx.options.config.idStart, // live: each new [TASK] reads it
							recordsRepo: () => ctx.options.config.recordsRepo, // live: each dispatch call reads it once
							...(ctx.options.statfs === undefined
								? {}
								: { diskHeadroom: (path: string) => diskHeadroom(path, ctx.options.statfs) }),
							...(ctx.options.hostLoad === undefined ? {} : { hostLoad: ctx.options.hostLoad }),
							hostSessions: {
								ceiling: resolvedCeiling(ctx.options.config.hostSessionCeiling),
								onPressure: () => ctx.requestIdleSweep(),
							},
							...(ctx.quotaRefusal === undefined ? {} : { quotaRefusal: ctx.quotaRefusal }),
						},
						recordPrompt: (input: WorkerPromptInput) => ctx.store?.recordWorkerPrompt(input),
					}),
		});
}
