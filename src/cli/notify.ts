import { parseArgs } from "node:util";
import { STAMP_PATTERN } from "../ops/apply-lock";
import { accepted, askDaemon, type DaemonDeps } from "./ask-daemon";
import { command, out, usageError, warn } from "./command";
import { FOLLOWUP_USAGE, NOTIFY_USAGE } from "./usage";

/** The daemon's ok answer to `request`. */
const ask = async (name: string, homeDir: string, request: Record<string, unknown>, deps: DaemonDeps) =>
	accepted(name, await askDaemon(name, homeDir, request, deps));

export const notifyCommand = command(async (args: string[], homeDir: string, deps: DaemonDeps = {}) => {
	const { values } = parseArgs({
		args,
		options: {
			origin: { type: "string" },
			text: { type: "string" },
			thread: { type: "string" },
			stamp: { type: "string" },
		},
	});
	const { origin, text, thread, stamp } = values;
	if (origin === undefined || text === undefined || text.trim() === "")
		usageError("notify needs --origin and a non-empty --text", NOTIFY_USAGE);
	if (stamp !== undefined && !STAMP_PATTERN.test(stamp)) usageError("notify: --stamp must look like YYYYMMDD-HHMMSS");
	const answer = await ask("notify", homeDir, { op: "notify", origin, text, thread, stamp }, deps);
	out(String(answer.opRef));
	return 0;
});

export const followupCommand = command(async (args: string[], homeDir: string, deps: DaemonDeps = {}) => {
	const [action, ...rest] = args;
	if (action === "arm") {
		const { values } = parseArgs({
			args: rest,
			options: {
				origin: { type: "string" },
				thread: { type: "string" },
				label: { type: "string" },
				"ttl-min": { type: "string" },
				in: { type: "string" },
				at: { type: "string" },
				cron: { type: "string" },
				zone: { type: "string" },
				text: { type: "string" },
				"close-on-peer-reply": { type: "boolean" },
			},
		});
		const { "ttl-min": ttl, "close-on-peer-reply": closeOnPeer, ...given } = values;
		if (given.origin === undefined || given.label === undefined || (ttl !== undefined && !/^\d+$/.test(ttl)))
			usageError("followup arm needs --origin, --thread, --label (--ttl-min a whole number)", FOLLOWUP_USAGE);
		const ttlMin = ttl === undefined ? undefined : Number(ttl);
		const request = { op: "followup_arm", ...given, ttlMin, closeOnPeer };
		const answer = await ask("followup arm", homeDir, request, deps);
		out(String(answer.id));
		if (typeof answer.next === "string") warn(`next: ${answer.next}`);
		return 0;
	}
	if (action === "list") {
		const { values } = parseArgs({ args: rest, options: { origin: { type: "string" } } });
		const answer = await ask("followup list", homeDir, { op: "followup_list", origin: values.origin }, deps);
		out(String(answer.text));
		return 0;
	}
	const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
	const [id] = positionals;
	if (action !== "disarm" || positionals.length !== 1 || id === undefined || !/^\d+$/.test(id)) {
		process.stderr.write(FOLLOWUP_USAGE);
		return 2;
	}
	await ask("followup disarm", homeDir, { op: "followup_disarm", id: Number(id) }, deps);
	return 0;
});
