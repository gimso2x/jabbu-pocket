import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aliveNotZombie, killIfAlive } from "./process-wait";

/** One line of the fake omp's journal: its start (`type: "spawn"`, with `argv`) or a frame it read. */
export interface JournalEntry extends Record<string, unknown> {
	pid: number;
	type: string;
}

/**
 * A real process that speaks omp's RPC protocol 2 and journals its start and every frame it reads, so a test sees which
 * pid got what. A prompt containing `[tool]` makes it call the host tool `probe`, one containing `[ask]` makes it open a
 * confirm dialog; the turn ends once that was answered. `failAt` lines make the matching process exit on a frame.
 */
export class StandbyOmp {
	readonly path: string;
	readonly #dir: string;

	constructor(home: string) {
		this.#dir = join(home, "fake-omp-state");
		mkdirSync(this.#dir, { recursive: true });
		this.path = join(home, "standby-bin", "omp");
		mkdirSync(join(home, "standby-bin"), { recursive: true });
		writeFileSync(this.path, `#!${process.execPath}\n(${fakeOmp.toString()})(${JSON.stringify(this.#dir)});\n`);
		chmodSync(this.path, 0o755);
	}

	get journal(): JournalEntry[] {
		const file = join(this.#dir, "journal.jsonl");
		if (!existsSync(file)) return [];
		const lines = readFileSync(file, "utf8").split("\n").slice(0, -1);
		return lines.map((line) => JSON.parse(line) as JournalEntry);
	}

	get spawns(): JournalEntry[] {
		return this.journal.filter((entry) => entry.type === "spawn");
	}

	/** Frame types `pid` read, in order. */
	frames(pid: number): string[] {
		return this.journal.filter((entry) => entry.pid === pid && entry.type !== "spawn").map((entry) => entry.type);
	}

	/** Pids still running. */
	get running(): number[] {
		return this.spawns.map((entry) => entry.pid).filter(aliveNotZombie);
	}

	/** From now on `pid` (0: every process) exits when it reads a `frame`; `start` instead of a frame: before `ready`. */
	failAt(pid: number, frame: string): void {
		writeFileSync(join(this.#dir, "fault"), `${pid}:${frame}`);
	}

	/** The next `--version` run fails; the ones after it answer again. */
	failVersionOnce(): void {
		writeFileSync(join(this.#dir, "version-fails"), "");
	}

	/** While on, a started process does not say `ready`. */
	holdReady(on: boolean): void {
		const file = join(this.#dir, "hold-ready");
		if (on) writeFileSync(file, "");
		else rmSync(file, { force: true });
	}

	/**
	 * From now on these frames are written by every child `when` it gets there: a child of the standby folder right after
	 * `ready`, any child on a prompt containing `[ext]`.
	 */
	emit(when: "standby" | "prompt", frames: readonly Record<string, unknown>[]): void {
		writeFileSync(join(this.#dir, `emit-${when}.json`), JSON.stringify(frames));
	}

	killAll(): void {
		for (const pid of this.running) killIfAlive(pid);
	}
}

/** The process body: serialized into the executable, so it uses nothing from this module. */
async function fakeOmp(dir: string): Promise<void> {
	// This body runs as a file of its own: a static import of this module would not be in it.
	const fs = await import("node:fs");
	if (process.argv.includes("--version")) {
		if (fs.existsSync(`${dir}/version-fails`)) {
			fs.rmSync(`${dir}/version-fails`);
			process.exit(1);
		}
		console.log("omp/19.9.9");
		return;
	}
	if (process.argv.includes("lease")) {
		console.log('{"held":[],"unknown":[]}');
		return;
	}
	const note = (entry: Record<string, unknown>) =>
		fs.appendFileSync(`${dir}/journal.jsonl`, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
	const say = (frame: Record<string, unknown>) => fs.writeSync(1, `${JSON.stringify(frame)}\n`);
	const failsAt = (frame: string) => {
		if (!fs.existsSync(`${dir}/fault`)) return false;
		const fault = fs.readFileSync(`${dir}/fault`, "utf8");
		return fault === `${process.pid}:${frame}` || fault === `0:${frame}`;
	};
	const data: Record<string, unknown> = {
		negotiate_protocol: { protocolVersion: 2 },
		open_session: { cancelled: false, resumed: false, sessionId: `s-${process.pid}` },
		get_last_assistant_text: { text: `answer from ${process.pid}` },
		get_entries: { entries: [], leafId: null },
		get_available_models: { models: [{ provider: "fake", id: "alpha" }] },
		get_available_thinking_levels: { levels: ["low", "medium"] },
		get_available_commands: { commands: [] },
		get_state: {
			sessionId: `s-${process.pid}`,
			isStreaming: false,
			isCompacting: false,
			isSettled: true,
			queuedMessageCount: 0,
			messageCount: 0,
			model: { provider: "fake", id: "alpha" },
			thinkingLevel: "medium",
		},
	};
	const emit = (when: "standby" | "prompt") => {
		const file = `${dir}/emit-${when}.json`;
		if (!fs.existsSync(file)) return;
		for (const frame of JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>[]) say(frame);
	};
	note({ type: "spawn", argv: process.argv.slice(2) });
	if (failsAt("start")) process.exit(9);
	if (!fs.existsSync(`${dir}/hold-ready`)) {
		say({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: 1048576,
			maxReassembledFrameBytes: 67108864,
		});
		if (process.argv.some((arg) => arg.includes("/standby/"))) emit("standby");
	}
	let turn = "";
	for await (const line of console) {
		const frame = JSON.parse(line) as Record<string, unknown> & { type: string; id: string };
		note(frame);
		if (failsAt(frame.type)) process.exit(9);
		if (frame.type === "host_tool_result" || frame.type === "extension_ui_response") {
			say({ type: "prompt_result", id: turn, agentInvoked: true, status: "completed" });
			continue;
		}
		say({ type: "response", id: frame.id, command: frame.type, success: true, data: data[frame.type] ?? {} });
		if (frame.type !== "prompt") continue;
		turn = frame.id;
		const message = String(frame.message);
		if (message.includes("[ext]")) emit("prompt");
		if (message.includes("[tool]"))
			say({ type: "host_tool_call", id: "call-1", toolCallId: "tc-1", toolName: "probe", arguments: {} });
		else if (message.includes("[ask]"))
			say({ type: "extension_ui_request", id: "ask-1", method: "confirm", title: "t", message: "m" });
		else say({ type: "prompt_result", id: turn, agentInvoked: true, status: "completed" });
	}
}
