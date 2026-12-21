import { parseChatOrigin } from "../core/origin-key";
import { isPersonaOrigin } from "../core/persona-origin";
import type { Logger } from "../log";
import type { HostToolDef } from "../safety/host-tools";
import { formatLocal, offsetLabel } from "../time";
import {
	describeMonitorTrigger,
	type MonitorLedger,
	type MonitorRow,
	monitorOptionSuffixes,
	nextFireOf,
} from "./ledger";
import { MAX_MONITORS, MonitorSpecError, parseMonitorSpec } from "./spec";

export interface MonitorToolDeps {
	originKey: string;
	ledger: MonitorLedger;
	/** `<home>/scripts`: the only place a script trigger may point to. */
	scriptsRoot: string;
	/** `config.workspaceDir`: besides the scripts dir, procedure files may live here. */
	workspaceDir?: string | undefined;
	/** `config.timezone`: the default zone of `at`/cron triggers and of every time the tools show. */
	timezone: string;
	/** Test seam: the clock that picks the zone offset the tool descriptions quote (default `Date.now`). */
	now?: () => number;
	log: Logger;
}

const describeNext = (row: MonitorRow, timezone: string): string =>
	nextFireOf(row) === null ? "none" : `${formatLocal(nextFireOf(row) as number, timezone)} ${timezone}`;

function describeRow(row: MonitorRow, timezone: string): string {
	// An `at` trigger's stored ISO instant is shown as the bot zone's wall clock; the CLI keeps the stored string raw.
	const atLocal = (at: string): string => `${formatLocal(Date.parse(at), timezone)} ${timezone}`;
	return `${row.id} ${row.enabled ? "on" : "off"} "${row.name}" [${describeMonitorTrigger(row, atLocal)}] overlap=${row.overlap}${monitorOptionSuffixes(row, " ")} deliver=${row.deliver} next=${describeNext(row, timezone)}`;
}

/** A model sometimes passes the trigger object as JSON text. */
function spec(params: Record<string, unknown>): Record<string, unknown> {
	const { trigger } = params;
	if (typeof trigger !== "string") return params;
	try {
		return { ...params, trigger: JSON.parse(trigger) };
	} catch {
		throw new MonitorSpecError("trigger must be an object like {kind:'at', at:'2026-01-01T09:00:00'}");
	}
}

/**
 * A monitor without `channel` posts to the owner DM it was registered from: the registration stores that DM's id.
 */
function withDefaultChannel(params: Record<string, unknown>, originKey: string): Record<string, unknown> {
	const ref = parseChatOrigin(originKey);
	const hasChannel = params.channel !== undefined && params.channel !== null;
	return ref === undefined || hasChannel ? params : { ...params, channel: ref.conversationId };
}

/** `jabbu_monitor_add/list/remove`; empty for any origin that is not an owner-DM persona session. */
export function buildMonitorTools(deps: MonitorToolDeps): HostToolDef[] {
	if (!isPersonaOrigin(deps.originKey)) return [];
	const { ledger, scriptsRoot, workspaceDir, timezone, log, originKey } = deps;
	// Computed when the tools are registered (session start): the offset in force then.
	const offset = offsetLabel((deps.now ?? Date.now)(), timezone);
	return [
		{
			name: "jabbu_monitor_add",
			label: "Add monitor",
			description: `Register a monitor: at the given time(s) the bot runs \`instruction\` in its own session and posts the result to the owner DM as a top-level message starting with ⏰. trigger is one of {kind:'at', at:<ISO time, ${timezone} (now ${offset}) unless an offset is given>} (once), {kind:'cron', schedule:<5 fields>, timezone?:<default ${timezone}>, command?:<as script>} (recurring; with command, deliver:'verbatim' posts stdout); without command a cron may fire at most 4 times a day (hours × minutes, e.g. 0 */6 * * *), more is refused and needs command + deliver:'verbatim' or kind:'script', {kind:'script', command:[<absolute path under the bot scripts dir>, ...args], intervalMs:60000..31622400000, fire?:'edge'|'every', once?:boolean} (the script exits 0 while the condition holds; its stdout is passed to the run). For a script trigger, by default (fire:'edge') it fires once when the condition turns true and re-arms only after the script has failed again; fire:'every' fires on every check that passes. Set once:true for a one-off watch so the monitor turns itself off after its first fire. Compute \`at\` from the current time in ${timezone} (check with \`date\`). Returns the monitor id and the next fire time (${timezone}). At most 100 monitors may be registered; remove one to add another.`,
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Unique short name" },
					trigger: {
						type: "object",
						description: "{kind:'at'|'cron'|'script', ...} as described",
						properties: {
							kind: { type: "string", enum: ["at", "cron", "script"] },
							at: { type: "string", description: `kind=at: ISO time, e.g. 2026-10-19T15:04:00${offset}` },
							schedule: {
								type: "string",
								description: "kind=cron: 5-field cron, e.g. 0 9 * * *; without command at most 4 fires a day",
							},
							timezone: { type: "string", description: `IANA zone; default ${timezone}` },
							command: {
								type: "array",
								items: { type: "string" },
								description: "kind=script: argv; kind=cron (optional): argv run on every slot, needs deliver verbatim",
							},
							timeoutMs: {
								type: "number",
								description: "kind=cron with command: run time limit, 1000 to 1800000; default 60000",
							},
							intervalMs: {
								type: "number",
								description: "kind=script: check interval, 60000 to 31622400000 (366 days)",
							},
							fire: {
								type: "string",
								enum: ["edge", "every"],
								description:
									"kind=script: edge (default) fires once when the check turns met (exit 0) and re-arms after it fails; every fires on every met check",
							},
							once: {
								type: "boolean",
								description:
									"kind=script: disable the monitor after its first fire; set true for one-off '…되면 알려줘' watches",
							},
							suppressUnchanged: { type: "boolean", description: "kind=script: unchanged stdout skips the wake" },
						},
						required: ["kind"],
					},
					instruction: {
						type: "string",
						description:
							"What the monitor session must do and say when it fires (max 4000 chars). Answer exactly NO_REPORT to stay silent.",
					},
					overlap: {
						type: "string",
						enum: ["skip", "queue"],
						description: "When a run is still active; default queue",
					},
					enabled: { type: "boolean", description: "False registers the monitor switched off; default true" },
					channel: {
						type: "string",
						description:
							"Discord channel id (digits) to post the result into as one top-level thread instead of the owner DM this session runs in; the answer may mention the owner as <@id>",
					},
					copyChannel: {
						type: "string",
						description:
							"Discord channel id (digits) that also gets a top-level copy of every run's result, including runs that stayed silent; the primary delivery is unchanged",
					},
					model: {
						type: "string",
						description:
							"omp model id (provider/id, e.g. anthropic/claude-opus-5-5) this monitor's session always runs on; omit to use the default",
					},
					thinking: {
						type: "string",
						enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
						description: "Thinking level this monitor's session always runs with; omit to use the default",
					},
					procedureFiles: {
						type: "array",
						items: { type: "string" },
						description:
							"Up to 5 file paths (absolute, or relative to the bot workspace; inside the workspace or the bot scripts dir) whose current content is appended to the prompt of every run — put a long procedure in a file instead of the 4000-char instruction",
					},
					deliver: {
						type: "string",
						enum: ["turn", "verbatim"],
						description:
							"turn (default) runs a session on every fire; verbatim (script trigger, or cron trigger with command, which requires it) posts the script's stdout as the result word for word without running a session, so instruction/model/thinking are not used; a failed cron command is reported once, not retried",
					},
					refreshButton: {
						type: "boolean",
						description:
							"deliver=verbatim only: put an owner-only 🔄 새로고침 button on the result's last message; a click fires the monitor now (JABBU_MONITOR_REFRESH=1 in the script's environment, so it can skip its own unchanged check); default false",
					},
				},
				required: ["name", "trigger", "instruction"],
				additionalProperties: false,
			},
			async execute(params) {
				const parsed = parseMonitorSpec(withDefaultChannel(spec(params), originKey), {
					scriptsRoot,
					workspaceDir,
					defaultTimezone: timezone,
				});
				let row: MonitorRow;
				try {
					row = ledger.addMonitor(parsed);
				} catch (error) {
					if (error instanceof Error && /UNIQUE/.test(error.message))
						throw new MonitorSpecError(`a monitor named "${parsed.name}" already exists`);
					throw error;
				}
				log.info("monitor_added", { origin: originKey, id: row.id, name: row.name, kind: row.trigger.kind });
				return `monitor ${row.id} "${row.name}" created; next fire ${describeNext(row, timezone)}`;
			},
		},
		{
			name: "jabbu_monitor_list",
			label: "List monitors",
			description: `List the registered monitors with trigger and next fire time (${timezone}).`,
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute() {
				const rows = ledger.listMonitors().slice(0, MAX_MONITORS + 1);
				if (rows.length === 0) return "no monitors";
				const shown = rows.slice(0, MAX_MONITORS);
				const more = rows.length > MAX_MONITORS ? `\n...and ${rows.length - MAX_MONITORS} more monitor(s)` : "";
				return `${shown.map((row) => describeRow(row, timezone)).join("\n")}${more}`;
			},
		},
		{
			name: "jabbu_monitor_remove",
			label: "Remove monitor",
			description: "Delete a monitor (with its history) by id or name.",
			parameters: {
				type: "object",
				properties: {
					id: { type: "string", description: "Monitor id" },
					name: { type: "string", description: "Monitor name" },
				},
				additionalProperties: false,
			},
			async execute(params) {
				if (params.id !== undefined && typeof params.id !== "string") throw new MonitorSpecError("id must be a string");
				if (params.name !== undefined && typeof params.name !== "string")
					throw new MonitorSpecError("name must be a string");
				const id = typeof params.id === "string" && params.id !== "" ? params.id : undefined;
				const name = typeof params.name === "string" && params.name !== "" ? params.name : undefined;
				if (id === undefined && name === undefined) throw new MonitorSpecError("id or name is required");
				const row = ledger.getMonitor((id ?? name) as string);
				if (!row) throw new MonitorSpecError(`monitor not found: ${id ?? name}`);
				if (name !== undefined && row.name !== name)
					throw new MonitorSpecError(`id and name disagree: ${id} is "${row.name}", not "${name}"`);
				ledger.removeMonitor(row.id);
				log.info("monitor_removed", { origin: originKey, id: row.id, name: row.name });
				return `monitor ${row.id} "${row.name}" removed`;
			},
		},
	];
}
