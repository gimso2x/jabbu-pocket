import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";

/**
 * Fake `agy -p --input-format stream-json --output-format stream-json` for `AgyPrintDriver` tests, speaking the wire
 * measured on agy 1.5.17 (T-20261126-08 S0). Driven by env plus prompt markers:
 * - FAKE_AGY_LOG: argv, env, pid, every stdin line and the exit are appended there as JSON lines.
 * - `--conversation <id>`: an id starting `fake-` resumes; any other warns `conversation "<id>" not found` on stderr and
 *   opens a new conversation, like agy. `init` (with the conversation id) is written before any input.
 * - "@tool": a run_command tool step ACTIVE then DONE (output `hi`) before the answer; "@denied": the step ends ERROR
 *   with agy's deny message.
 * - "@edits": six DONE edit_file steps on one Path, each carrying only `parameters.Path` and no output (agy's wire).
 * - "@error": the turn's `result` is status ERROR (`model exploded`); the child goes on.
 * - "@quota": `result` status ERROR with agy's 429 executor error text; "@notice": a text delta carrying agy's quota
 *   retry notice, then the turn hangs. Both keep the child running (the driver must end it).
 * - "@bare429": `result` status ERROR with a bare 429 (no quota/billing/reset wording): a fingerprinted prompt is a
 *   prompt rejection, a plain prompt is a real quota error.
 * - "@end-quota": the SUCCESS result is just the standalone quota line (a 429); "@end-quota-prose": prose plus the
 *   line, no tool (the turn completes); "@end-quota-tool": a tool step first, then prose plus the line (a 429).
 * - "@hold": a text delta `working`, then the turn waits for SIGUSR1 (answers `HELD`).
 * - "@empty-usage": the DONE `agent_response` step carries `usage: {}` (no numeric token field); it must count
 *   no model call and leave `contextTokens` unset. "@output-only-usage": the step carries only `output_tokens`;
 *   it counts one call, but `contextTokens` stays unset (no input/cacheRead reported).
 * - "@close-stdin": after answering, the child closes its stdin but stays alive (keep-alive timer), so the driver's
 *   next stdin write hits EPIPE: the stdin-closed path of `#send`.
 * - "@hold-stdout": a detached bun sleeper holding stdout, then the turn never answers: the driver's exit must
 *   settle on the exit code, not on stdout EOF. A text delta `working` goes after the spawn, so a test waiting
 *   for it knows the sleeper already exists.
 * - anything else: `REPLY<n>:<last line of the prompt>` in two text deltas (n = turns of this process).
 * SIGTERM writes a `stream input cancelled` ERROR result and exits 1; stdin closing exits 0.
 */

const LOG = process.env.FAKE_AGY_LOG;
const log = (entry: Record<string, unknown>): void => {
	if (LOG !== undefined) appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
};
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
	const at = args.indexOf(name);
	return at === -1 ? undefined : args[at + 1];
};
const { AGY_CLI_DISABLE_AUTO_UPDATE, SSH_TTY, OMP_WIKI_NOTE_DISABLE, SLACK_BOT_TOKEN } = process.env;
log({ kind: "argv", argv: args, pid: process.pid });
log({ kind: "env", env: { AGY_CLI_DISABLE_AUTO_UPDATE, SSH_TTY, OMP_WIKI_NOTE_DISABLE, SLACK_BOT_TOKEN } });
if (args.at(-1) !== "-p=" || flag("--input-format") !== "stream-json" || flag("--output-format") !== "stream-json") {
	process.stderr.write("error: fake agy wants stream-json in and out with -p= last\n");
	process.exit(2);
}
if (flag("--model") === "@crash-init") {
	process.stderr.write("boot failed\n");
	process.exit(1);
}

const wanted = flag("--conversation");
let conversation = `fake-${randomUUID()}`;
if (wanted?.startsWith("fake-")) conversation = wanted;
else if (wanted !== undefined) process.stderr.write(`warning: conversation "${wanted}" not found\n`);
let turns = 0;
let step = 0;
let held: (() => void) | undefined;
/** Set by "@close-stdin": stdin is closed but the child stays alive, so the driver's next write hits EPIPE. */
let stdinClosedAlive = false;
const out = (event: string, body: Record<string, unknown>): void => {
	process.stdout.write(`${JSON.stringify({ event, [event]: { conversation_id: conversation, ...body } })}\n`);
};
const stepUpdate = (body: Record<string, unknown>): void => out("step_update", { step_index: step++, ...body });
const usage = { input_tokens: 100, output_tokens: 7, thinking_tokens: 3, cache_read_tokens: 40, total_tokens: 107 };
const result = (status: string, response: string, error?: string): void =>
	out("result", { status, response, ...(error === undefined ? {} : { error }), num_turns: turns });
process.stdout.write(
	`${JSON.stringify({ event: "init", conversation_id: conversation, init: { model: flag("--model") } })}\n`,
);

function answer(text: string): void {
	const half = Math.ceil(text.length / 2);
	stepUpdate({ state: "ACTIVE", step_type: "agent_response", text_delta: text.slice(0, half) });
	stepUpdate({ state: "DONE", step_type: "agent_response", text_delta: text.slice(half), usage });
	result("SUCCESS", text);
}

/** One run_command tool step, ACTIVE then DONE (or ERROR for "@denied"), as "@tool" sends. */
function toolStep(denied: boolean): void {
	const tool = { step_type: "tool", tool_name: "run_command" };
	const parameters = { CommandLine: "echo hi" };
	const index = step;
	stepUpdate({ ...tool, state: "ACTIVE", tool_info: { name: "run_command", parameters } });
	step = index;
	const message = "Permission denied for unsandboxed(git push). Matches user-configured deny rule.";
	if (denied)
		stepUpdate({ ...tool, state: "ERROR", tool_info: { parameters, error: { type: "TOOL_ERROR", message } } });
	else stepUpdate({ ...tool, state: "DONE", tool_info: { parameters, output: "hi" } });
}

function turn(content: string): void {
	turns += 1;
	stepUpdate({ state: "DONE", step_type: "user_input" });
	stepUpdate({ state: "DONE", step_type: "brand_new_step" });
	if (content.includes("@error")) {
		result("ERROR", "", "model exploded");
		return;
	}
	if (content.includes("@empty-res")) {
		stepUpdate({ state: "ACTIVE", step_type: "agent_response", text_delta: "STREAMED" });
		stepUpdate({ state: "DONE", step_type: "agent_response", text_delta: "-OK", usage });
		result("SUCCESS", "");
		return;
	}
	if (content.includes("@empty-usage")) {
		stepUpdate({ state: "DONE", step_type: "agent_response", text_delta: "ok", usage: {} });
		result("SUCCESS", "ok");
		return;
	}
	if (content.includes("@output-only-usage")) {
		stepUpdate({ state: "DONE", step_type: "agent_response", text_delta: "done", usage: { output_tokens: 5 } });
		result("SUCCESS", "done");
		return;
	}
	if (content.includes("@end-quota")) {
		const notice =
			"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 15m59s.\n";
		if (content.includes("@end-quota-tool")) toolStep(false);
		answer(
			content.includes("@end-quota-prose") || content.includes("@end-quota-tool")
				? `한도 현황을 보고합니다\n${notice}`
				: notice,
		);
		return;
	}
	if (content.includes("@bare429")) {
		const detail = "RESOURCE_EXHAUSTED (code 429)";
		result("ERROR", "", `generating and executing: transport error (ResourceExhausted, HTTP 429): ${detail}`);
		return;
	}
	if (content.includes("@quota")) {
		const detail = "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h7m20s.";
		result("ERROR", "", `generating and executing: transport error (ResourceExhausted, HTTP 429): ${detail}`);
		return;
	}
	if (content.includes("@notice")) {
		const notice = "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached.\n";
		stepUpdate({ state: "ACTIVE", step_type: "agent_response", text_delta: notice });
		return;
	}
	if (content.includes("@tool") || content.includes("@denied")) toolStep(content.includes("@denied"));
	if (content.includes("@edits")) {
		// Measured on agy (12-02): an edit_file step carries only its Path and no output, whatever the edit was.
		const tool = { step_type: "tool", tool_name: "edit_file" };
		const tool_info = { name: "edit_file", parameters: { Path: "/w/big.test.ts" } };
		for (let i = 0; i < 6; i += 1) stepUpdate({ ...tool, state: "DONE", tool_info });
	}
	if (content.includes("@hold-stdout")) {
		// Detached (its own session, out of the driver's process group) and holding stdout: the sleeper is a
		// bun `-e` so no new binary is needed (cf. @deaf in the ACP fake). The delta goes after the spawn, so
		// a test waiting for it knows the sleeper already exists.
		// sleep-ok: the sleeper's 30s bound is a safety cap, not a wait; the driver's tree kill ends it, the test's cleanup is a guard.
		const grand = spawn(process.execPath, ["-e", "await Bun.sleep(30_000);"], {
			detached: true,
			stdio: ["ignore", "inherit", "ignore"],
		});
		grand.unref();
		log({ kind: "grand", pid: grand.pid });
		stepUpdate({ state: "ACTIVE", step_type: "agent_response", text_delta: "working" });
		return;
	}
	if (content.includes("@hold")) {
		stepUpdate({ state: "ACTIVE", step_type: "agent_response", text_delta: "working" });
		held = () => answer("HELD");
		return;
	}
	if (content.includes("@longline-nl")) {
		process.stdout.write(`${"x".repeat(2 * 1024 * 1024)}\n`);
		return;
	}
	if (content.includes("@longline")) {
		// A line past the RPC frame cap that never ends: the driver must cap it, not buffer it forever.
		process.stdout.write("x".repeat(2 * 1024 * 1024));
		return;
	}
	answer(`REPLY${turns}:${content.split("\n").at(-1)}`);
}

process.on("SIGUSR1", () => {
	const release = held;
	held = undefined;
	release?.();
});
process.on("SIGTERM", () => {
	result("ERROR", "", "stream input cancelled: context canceled");
	log({ kind: "exit", pid: process.pid, signal: "SIGTERM" });
	process.exit(1);
});

const lines = createInterface({ input: process.stdin });
// Closing fd 0 under the interface ("@close-stdin") raises EBADF on its epoll watcher: swallow it, or
// the child dies instead of staying alive with stdin closed as the marker promises.
lines.on("error", () => {});
lines.on("line", (line) => {
	log({ kind: "in", pid: process.pid, line });
	const message = JSON.parse(line) as { event?: string; message?: { content?: string } };
	if (message.event !== "user") return;
	const content = message.message?.content ?? "";
	if (!content.includes("@close-stdin")) turn(content);
	if (content.includes("@close-stdin")) {
		stdinClosedAlive = true;
		// Close fd 0 at the OS level: Bun's stdin.destroy() only stops the stream, the pipe stays open.
		closeSync(0);
		// Liveness handle, not a sleep: the child must stay up with stdin closed so the next write hits EPIPE.
		setInterval(() => {}, 1000); // sleep-ok: process keep-alive handle, not a wait
		turn(content);
	}
});
lines.on("close", () => {
	if (stdinClosedAlive) return;
	log({ kind: "exit", pid: process.pid, signal: null });
	process.exit(0);
});
