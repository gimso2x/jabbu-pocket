import { classifyFailure } from "../core/failure-kind";
import type { ProviderLimitInfo, StallEscalation, TurnFailureEscalation } from "../core/mailbox";
import { isLaneOrigin, isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { formatLaneOwnerAlert, type LaneAlertKind } from "../lanes/owner-alerts";
import { redact } from "../redact";
import { taskStopButton } from "../tasks/card-buttons";
import { type DaemonContext, ownerTarget } from "./daemon-context";
import { taskOfOrigin } from "./daemon-task-resume";
import { formatProviderLimitNotice, formatStallNotice, formatTurnEscalationNotice } from "./notices";

/**
 * Posts `text` once to the owner's notice target (`ownerTarget`). A missing target or an adapter that throws answers
 * `false`: one failed notice must never escape into the caller's sweep.
 */
export async function postOwnerText(ctx: DaemonContext, notice: string, text: string): Promise<boolean> {
	const owner = ownerTarget(ctx, notice);
	if (owner === undefined) return false;
	try {
		return await owner.adapter.postNotice(owner.channel, text);
	} catch {
		return false;
	}
}

/**
 * Posts an owner notice whose incident row was recorded first (24h suppression). Resolves to whether it was posted;
 * on failure, unresolves the incident scope so the next check retries.
 */
export async function postOwnerNotice(
	ctx: DaemonContext,
	owner: { adapter: { postNotice(channel: string, text: string): Promise<boolean> }; channel: string },
	scope: string,
	text: string,
): Promise<boolean> {
	const posted = await owner.adapter.postNotice(owner.channel, text);
	if (posted) return true;
	unresolveIncident(ctx, scope);
	return false;
}

function unresolveIncident(ctx: DaemonContext, scope: string): void {
	try {
		ctx.store?.resolveAlertIncidents(scope);
	} catch (error) {
		ctx.log.warn("owner_notice_unresolve_failed", { scope, error: String(error) });
	}
	ctx.log.warn("owner_notice_retry_armed", { scope });
}

async function postWorkOriginAlert(
	ctx: DaemonContext,
	input: {
		originKey: string;
		fallbackThreadRef: string;
		scope: string;
		kind: LaneAlertKind;
		detail?: string;
		silentMinutes?: number;
		attachStop: boolean;
		alertType: "stall" | "turn_failures" | "provider_limit";
	},
): Promise<boolean | undefined> {
	if (!isLaneOrigin(input.originKey) && !isTaskOrigin(input.originKey)) return undefined;
	const lane = isLaneOrigin(input.originKey) ? ctx.store?.getLaneByOrigin(input.originKey) : undefined;
	const task = isTaskOrigin(input.originKey) ? taskOfOrigin(ctx.store?.tasks, input.originKey) : undefined;
	const threadRef = lane?.threadRef ?? task?.threadRef ?? input.fallbackThreadRef;
	const route = ctx.channels.forThreadRef(threadRef);
	const model = lane?.meta.workerModel ?? task?.workerModel ?? undefined;
	const text = formatLaneOwnerAlert({
		kind: input.kind,
		title: lane?.title ?? task?.title ?? input.originKey,
		detail: input.detail,
		silentMinutes: input.silentMinutes,
		model,
	});
	const laneActive =
		lane !== undefined && (lane.status === "working" || lane.status === "not-done" || lane.status === "done-claimed");
	const taskActive = task !== undefined && (task.status === "working" || task.status === "blocked");
	const buttons = !input.attachStop
		? undefined
		: laneActive
			? [(require("../lanes/proof-card-guard") as typeof import("../lanes/proof-card-guard")).laneStopButton(lane)]
			: taskActive
				? [taskStopButton(task)]
				: undefined;
	if (route !== undefined) {
		try {
			await route.port.post(route.target, { text, ...(buttons === undefined ? {} : { buttons }) });
			return true;
		} catch (error) {
			ctx.log.warn("lane_owner_alert_failed", { origin: input.originKey, kind: input.kind, error: String(error) });
			unresolveIncident(ctx, input.scope);
			return false;
		}
	}
	const owner = ownerTarget(ctx, input.alertType);
	if (owner === undefined) {
		unresolveIncident(ctx, input.scope);
		return false;
	}
	return postOwnerNotice(ctx, owner, input.scope, text);
}

/** Owner alert for a stalled turn: work lanes & `[TASK]` origins post owner-language alerts into their own thread. */
export async function notifyStall(ctx: DaemonContext, info: StallEscalation): Promise<boolean> {
	const workOrigin = isLaneOrigin(info.originKey) || isTaskOrigin(info.originKey);
	const owner = workOrigin ? undefined : ownerTarget(ctx, "stall");
	if (ctx.store === undefined || (!workOrigin && owner === undefined)) return false;
	const now = ctx.clock.now();
	let incident = { notify: true, count: 1, firstAt: now };
	try {
		incident = ctx.store.recordAlertIncident(`stall:${info.opRef}`, "stall", now);
	} catch (error) {
		ctx.log.warn("stall_incident_failed", { origin: info.originKey, error: String(error) });
	}
	if (!incident.notify) return true;
	const silentMinutes = Math.max(1, Math.round(info.totalSilentMs / 60_000));
	const workResult = await postWorkOriginAlert(ctx, {
		originKey: info.originKey,
		fallbackThreadRef: info.threadRef,
		scope: `stall:${info.opRef}`,
		kind: "stall",
		silentMinutes,
		attachStop: info.kind === "notify",
		alertType: "stall",
	});
	if (workResult !== undefined) return workResult;
	if (owner === undefined) return false;
	return postOwnerNotice(ctx, owner, `stall:${info.opRef}`, formatStallNotice(info));
}

/** Owner escalation for consecutive turn failures; routes work lanes & tasks into their threads in owner language. */
export function escalateTurnFailures(ctx: DaemonContext, info: TurnFailureEscalation): void {
	const store = ctx.store;
	if (store === undefined || info.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return;
	if (classifyFailure(info.reason).kind === "provider_limit") return;
	const workOrigin = isLaneOrigin(info.originKey) || isTaskOrigin(info.originKey);
	const owner = workOrigin ? undefined : ownerTarget(ctx, "turn_failures");
	if (!workOrigin && owner === undefined) return;
	const now = ctx.clock.now();
	let incident = { notify: true, count: 1, firstAt: now };
	try {
		incident = store.recordAlertIncident(`turns:${info.originKey}`, info.reason, now);
	} catch (error) {
		ctx.log.warn("escalation_incident_failed", { origin: info.originKey, error: String(error) });
	}
	if (!incident.notify) return;
	ctx.log.warn("turn_failures_notified", {
		origin: info.originKey,
		failures: info.failures,
		count: incident.count,
		modelHealed: info.modelHealed,
	});
	if (workOrigin) {
		void postWorkOriginAlert(ctx, {
			originKey: info.originKey,
			fallbackThreadRef: info.threadRef,
			scope: `turns:${info.originKey}`,
			kind: "turn_failures",
			detail: info.reason,
			attachStop: true,
			alertType: "turn_failures",
		});
		return;
	}
	if (owner !== undefined) {
		void postOwnerNotice(
			ctx,
			owner,
			`turns:${info.originKey}`,
			formatTurnEscalationNotice({ ...info, reason: redact(info.reason) }, incident.count),
		);
	}
}

/** Owner alert for provider usage limit events; routes work lanes & tasks into their threads in owner language. */
export function notifyProviderLimit(ctx: DaemonContext, info: ProviderLimitInfo): void {
	const store = ctx.store;
	if (store === undefined) return;
	const workOrigin = isLaneOrigin(info.originKey) || isTaskOrigin(info.originKey);
	const owner = workOrigin ? undefined : ownerTarget(ctx, "provider_limit");
	if (!workOrigin && owner === undefined) return;
	const now = ctx.clock.now();
	let incident = { notify: true, count: 1, firstAt: now };
	try {
		incident = store.recordAlertIncident("provider:limit", "provider-limit", now);
	} catch (error) {
		ctx.log.warn("provider_limit_incident_failed", { origin: info.originKey, error: String(error) });
	}
	if (!incident.notify) return;
	ctx.log.warn("provider_limit_notified", { origin: info.originKey, count: incident.count });
	if (workOrigin) {
		void postWorkOriginAlert(ctx, {
			originKey: info.originKey,
			fallbackThreadRef: info.threadRef,
			scope: "provider:limit",
			kind: "provider_limit",
			detail: info.errorMessage,
			attachStop: false,
			alertType: "provider_limit",
		});
		return;
	}
	if (owner !== undefined)
		void postOwnerNotice(ctx, owner, "provider:limit", formatProviderLimitNotice(info, incident.count));
}
