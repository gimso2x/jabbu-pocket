import { isRemovedTaskIpcOp, TASK_REMOVED_NOTICE } from "../dispatch/removed-args";
import type { DrainCounts } from "../ops/drain-types";
import type { StatusReport } from "../ops/status";
import type { DaemonContext } from "./daemon-context";
import { followupIpc } from "./daemon-followups";
import { sendIpc } from "./daemon-ipc-send";
import type { InjectRequest, InjectResult } from "./daemon-types";
import { handleUploadIpc } from "./daemon-upload";
import { packageVersion } from "./package-version";
import type { ReloadResult } from "./reload";

/** The daemon's own operations an IPC request reaches (the public methods of `Daemon`). */
export interface DaemonIpcHost {
	status(): StatusReport;
	reloadConfig(trigger: "ipc" | "sighup" | "watch"): ReloadResult;
	setDraining(on: boolean): void;
	drainCounts(): DrainCounts;
	drainCut(applyStamp: string): Promise<{ ok: true; opRefs: number; approvals: number } | { ok: false; error: string }>;
	inject(request: InjectRequest): Promise<InjectResult>;
	notify(request: {
		origin: string;
		text: string;
		thread?: string | undefined;
		stamp?: string | undefined;
	}): { ok: true; opRef: string } | { ok: false; error: string };
}

/** `jabbu-pocket lanes attach`: hand a lane session to terminal omp (`lane_attach`) and back (`lane_detach`). */
async function laneAttachIpc(ctx: DaemonContext, request: Record<string, unknown>): Promise<unknown> {
	const lanes = ctx.lanes;
	if (lanes === undefined) return { ok: false, error: "lanes are not running" };
	const lane = request.lane;
	if (typeof lane !== "string") return { ok: false, error: `${String(request.op)} needs a lane string` };
	if (request.op === "lane_attach") {
		const pid = request.pid;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
			return { ok: false, error: "lane_attach needs a pid" };
		return lanes.attach(lane, { pid, wait: request.wait === true, keepPaused: request.keepPaused === true });
	}
	const { sessionFile, newFiles } = request;
	if (
		typeof sessionFile !== "string" ||
		!Array.isArray(newFiles) ||
		!newFiles.every((file): file is string => typeof file === "string")
	) {
		return { ok: false, error: "lane_detach needs sessionFile and newFiles" };
	}
	const outcome = await lanes.detach(lane, { sessionFile, newFiles, by: "cli" });
	return outcome.handled ? { ok: true, text: outcome.text } : { ok: false, error: outcome.text };
}

export async function handleIpc(ctx: DaemonContext, daemon: DaemonIpcHost, request: unknown): Promise<unknown> {
	if (typeof request !== "object" || request === null || !("op" in request)) {
		return { ok: false, error: "invalid request" };
	}
	if (isRemovedTaskIpcOp(request.op)) return { ok: false, error: TASK_REMOVED_NOTICE };
	if (request.op === "status") return { ok: true, status: daemon.status() };
	if (request.op === "live") {
		const origin = "origin" in request ? request.origin : undefined;
		const running = typeof origin === "string" && (ctx.router?.busyOrigins().includes(origin) ?? false);
		return { ok: true, live: typeof origin === "string" ? (ctx.router?.liveView(origin) ?? null) : null, running };
	}
	if (request.op === "session_file") {
		// `jabbu-pocket lanes watch`: the file the origin's running child has open; null when no child runs (read-only).
		const origin = "origin" in request ? request.origin : undefined;
		if (typeof origin !== "string") return { ok: false, error: "session_file needs an origin string" };
		return { ok: true, sessionFile: (await ctx.router?.openSessionFile(origin)) ?? null };
	}
	if (request.op === "lane_attach" || request.op === "lane_detach") return laneAttachIpc(ctx, request);
	const followup = followupIpc(ctx, request);
	if (followup !== undefined) return followup;
	if (request.op === "reload") return daemon.reloadConfig("ipc");
	if (request.op === "drain" || request.op === "drain_status" || request.op === "drain_cancel") {
		if (request.op !== "drain_status") daemon.setDraining(request.op === "drain");
		return { ok: true, draining: ctx.router?.draining ?? false, ...daemon.drainCounts() };
	}
	if (request.op === "drain_cut" || request.op === "drain_cut_status") {
		const stamp = "applyStamp" in request && typeof request.applyStamp === "string" ? request.applyStamp : "";
		if (request.op === "drain_cut_status")
			return { ok: true, cut: ctx.lastDrainCut?.applyStamp === stamp ? ctx.lastDrainCut : null };
		return daemon.drainCut(stamp);
	}
	const send = await sendIpc(ctx, daemon, request);
	if (send !== undefined) return send;
	if (request.op === "upload") return handleUploadIpc(ctx, request);
	return { ok: false, error: "unknown op", version: packageVersion() };
}
