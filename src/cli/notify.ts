import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { callDaemonWhenUp } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { isRecord } from "../omp/type-guards";
import { STAMP_PATTERN } from "../ops/apply-lock";
import { FOLLOWUP_USAGE, NOTIFY_USAGE } from "./usage";

/** How long these commands keep trying while no daemon listens (a restart takes up to about two minutes). */
const WAIT_MS = 180_000;

/** One daemon request with the restart wait; the answer, or the exit code and the message when there is none. */
async function call(
	command: string,
	homeDir: string,
	request: Record<string, unknown>,
	deps: Parameters<typeof callDaemonWhenUp>[3],
): Promise<{ answer: Record<string, unknown> } | { code: number }> {
	if (!existsSync(join(homeDir, "config.json"))) {
		process.stderr.write(
			`${command}: ${escapeControl(homeDir)} is not a jabbu home (no config.json); set JABBU_HOME to the bot's home\n`,
		);
		return { code: 1 };
	}
	let response: unknown;
	try {
		response = await callDaemonWhenUp(join(homeDir, "jabbu.sock"), request, WAIT_MS, deps);
	} catch (error) {
		process.stderr.write(
			`${command}: daemon not reachable (${error instanceof Error ? error.message : String(error)})\n`,
		);
		return { code: 1 };
	}
	if (isRecord(response) && response.ok === true) return { answer: response };
	process.stderr.write(
		`${command} failed: ${isRecord(response) && "error" in response ? String(response.error) : "unknown"}\n`,
	);
	return { code: 1 };
}

export async function notifyCommand(
	args: string[],
	homeDir: string,
	deps: Parameters<typeof callDaemonWhenUp>[3] = {},
): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			origin: { type: "string" },
			text: { type: "string" },
			thread: { type: "string" },
			stamp: { type: "string" },
		},
	});
	if (values.origin === undefined || values.text === undefined || values.text.trim() === "") {
		process.stderr.write(`notify needs --origin and a non-empty --text\n${NOTIFY_USAGE}`);
		return 2;
	}
	if (values.stamp !== undefined && !STAMP_PATTERN.test(values.stamp)) {
		process.stderr.write("notify: --stamp must look like YYYYMMDD-HHMMSS\n");
		return 2;
	}
	const result = await call(
		"notify",
		homeDir,
		{ op: "notify", origin: values.origin, text: values.text, thread: values.thread, stamp: values.stamp },
		deps,
	);
	if ("code" in result) return result.code;
	process.stdout.write(`${String(result.answer.opRef)}\n`);
	return 0;
}

export async function followupCommand(
	args: string[],
	homeDir: string,
	deps: Parameters<typeof callDaemonWhenUp>[3] = {},
): Promise<number> {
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
		const ttl = values["ttl-min"];
		if (values.origin === undefined || values.label === undefined || (ttl !== undefined && !/^\d+$/.test(ttl))) {
			process.stderr.write(
				`followup arm needs --origin, --thread, --label (--ttl-min a whole number)\n${FOLLOWUP_USAGE}`,
			);
			return 2;
		}
		const result = await call(
			"followup arm",
			homeDir,
			{
				op: "followup_arm",
				origin: values.origin,
				thread: values.thread,
				label: values.label,
				ttlMin: ttl === undefined ? undefined : Number(ttl),
				in: values.in,
				at: values.at,
				cron: values.cron,
				zone: values.zone,
				text: values.text,
				closeOnPeer: values["close-on-peer-reply"],
			},
			deps,
		);
		if ("code" in result) return result.code;
		process.stdout.write(`${String(result.answer.id)}\n`);
		if (typeof result.answer.next === "string") process.stderr.write(`next: ${result.answer.next}\n`);
		return 0;
	}
	if (action === "list") {
		const { values } = parseArgs({ args: rest, options: { origin: { type: "string" } } });
		const result = await call("followup list", homeDir, { op: "followup_list", origin: values.origin }, deps);
		if ("code" in result) return result.code;
		process.stdout.write(`${String(result.answer.text)}\n`);
		return 0;
	}
	const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
	const [id] = positionals;
	if (action !== "disarm" || positionals.length !== 1 || id === undefined || !/^\d+$/.test(id)) {
		process.stderr.write(FOLLOWUP_USAGE);
		return 2;
	}
	const result = await call("followup disarm", homeDir, { op: "followup_disarm", id: Number(id) }, deps);
	return "code" in result ? result.code : 0;
}
