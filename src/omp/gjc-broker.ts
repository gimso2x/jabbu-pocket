// Process boundary to the shared gjc broker: `gjc sdk session ...` CLI calls and one `gjc sdk serve --stdio` relay per
// session. jabbu imports no gjc package; every exchange is a child process speaking JSON lines.

import { readFileSync } from "node:fs";
import { buildChildEnv } from "./env";
import { GjcError, isGjcVersionSupported, isSessionGoneCode, parseGjcVersion } from "./gjc-contract";

export interface GjcCliResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface GjcCliOptions {
	readonly cwd: string;
	readonly env: Record<string, string>;
	readonly timeoutMs: number;
	/** Request body for `--json-input-stdin`: bodies carry MCP bearer tokens, so they never sit on an argv. */
	readonly stdin?: string;
}

/** One HTTP MCP server a session is created with: gjc's own `session.create` wire shape (`mcpServers[]`). */
export interface GjcMcpServer {
	readonly type: "http";
	readonly name: string;
	readonly url: string;
	readonly headers: Record<string, string>;
}

/** Runs `gjc <argv>` to completion; resolves (never rejects) with the exit code and both streams. */
export type GjcCliRunner = (argv: readonly string[], options: GjcCliOptions) => Promise<GjcCliResult>;

/** One resident `gjc sdk serve --stdio --session <id>` relay: JSON lines both ways. */
export interface GjcRelayProcess {
	write(line: string): void;
	onLine(listener: (line: string) => void): void;
	onExit(listener: (code: number | null) => void): void;
	kill(): void;
}

export type GjcRelaySpawner = (argv: readonly string[], options: Omit<GjcCliOptions, "timeoutMs">) => GjcRelayProcess;

export interface GjcBrokerOptions {
	/** The gjc CLI; default `gjc` on PATH. */
	executable?: string;
	/** Handed to the child as `GJC_CODING_AGENT_DIR`. */
	agentDir?: string;
	cwd: string;
	cli?: GjcCliRunner;
	relay?: GjcRelaySpawner;
	/** Command line of a pid, for the host check before `terminateHost` signals it; default reads the OS. */
	readCommand?: (pid: number) => Promise<string | undefined>;
	kill?: (pid: number) => void;
}

export type TerminateOutcome = "terminated" | "already_gone" | "refused";

const CREATE_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 15_000;
// A fresh session host boots the whole agent; gjc's own 10 s readiness cutoff turns a slow cold start into spawn_failed.
const READINESS_TIMEOUT_MS = 55_000;

const defaultCli: GjcCliRunner = async (argv, options) => {
	const child = Bun.spawn([...argv], {
		cwd: options.cwd,
		env: options.env,
		stdin: options.stdin === undefined ? "ignore" : new Response(options.stdin),
		stdout: "pipe",
		stderr: "pipe",
		timeout: options.timeoutMs,
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
};

const defaultRelay: GjcRelaySpawner = (argv, options) => {
	const child = Bun.spawn([...argv], {
		cwd: options.cwd,
		env: options.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const lineListeners: Array<(line: string) => void> = [];
	void (async () => {
		let buffer = "";
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				for (const listener of lineListeners) listener(line);
				newline = buffer.indexOf("\n");
			}
		}
	})();
	return {
		write(line) {
			child.stdin.write(`${line}\n`);
			child.stdin.flush();
		},
		onLine: (listener) => void lineListeners.push(listener),
		onExit: (listener) => void child.exited.then((code) => listener(code)),
		kill: () => child.kill(),
	};
};

async function readProcessCommand(pid: number): Promise<string | undefined> {
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
	} catch {
		return undefined; // catch-ok: no /proc entry = gone, or a platform without /proc
	}
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** The last JSON envelope on `stdout` (`{ ok, result?, error? }`); its `result`, or a `GjcError` carrying its code. */
function resultOf(op: string, run: GjcCliResult): Record<string, unknown> {
	let envelope: Record<string, unknown> | undefined;
	for (const line of run.stdout.trim().split("\n").reverse()) {
		try {
			envelope = recordOf(JSON.parse(line));
		} catch {
			continue; // catch-ok: not a JSON line
		}
		if (envelope !== undefined) break;
	}
	if (envelope?.ok === true) return recordOf(envelope.result) ?? {};
	const error = recordOf(envelope?.error);
	const code = typeof error?.code === "string" ? error.code : undefined;
	const message = typeof error?.message === "string" ? error.message : run.stderr.trim().slice(0, 200);
	throw new GjcError(`gjc ${op} failed (exit ${run.code})${code ? ` ${code}` : ""}: ${message}`, code);
}

export class GjcBroker {
	readonly #options: GjcBrokerOptions;
	readonly #cli: GjcCliRunner;
	readonly #env: Record<string, string>;

	constructor(options: GjcBrokerOptions) {
		this.#options = options;
		this.#cli = options.cli ?? defaultCli;
		// JABBU_* and the inherited agent dir stay out: a conversation child must not see the daemon's own environment.
		const { GAJAEWAY_HOME: _home, ...base } = process.env;
		this.#env = buildChildEnv(options.agentDir === undefined ? {} : { GJC_CODING_AGENT_DIR: options.agentDir }, base);
	}

	get #executable(): string {
		return this.#options.executable ?? "gjc";
	}

	#run(args: readonly string[], timeoutMs = CALL_TIMEOUT_MS, stdin?: string): Promise<GjcCliResult> {
		return this.#cli([this.#executable, ...args], { cwd: this.#options.cwd, env: this.#env, timeoutMs, stdin });
	}

	/** `gjc --version`; `supported` is the minimum-version verdict. */
	async checkVersion(): Promise<{ version: string; supported: boolean }> {
		const run = await this.#run(["--version"]);
		const version = parseGjcVersion(run.stdout);
		if (run.code !== 0 || version === undefined) throw new GjcError(`gjc --version unreadable (exit ${run.code})`);
		return { version, supported: isGjcVersionSupported(version) };
	}

	/** Whether the shared broker answers `sdk session list`; throws its `GjcError` otherwise. */
	async listSessions(): Promise<number> {
		const sessions = resultOf("session.list", await this.#run(["sdk", "session", "list", "--scope", "all"])).sessions;
		return Array.isArray(sessions) ? sessions.length : 0;
	}

	/**
	 * `session.create`: the one place a session gets its MCP servers and its model (`modelId` = `provider/id`, the
	 * "selected" column of `gjc models`; a name gjc does not know fails with `operation_failed`).
	 */
	async createSession(input: {
		idempotencyKey: string;
		cwd: string;
		modelId?: string;
		mcpServers?: readonly GjcMcpServer[];
	}): Promise<{ sessionId: string }> {
		const body = JSON.stringify({
			cwd: input.cwd,
			readinessTimeoutMs: READINESS_TIMEOUT_MS,
			...(input.modelId === undefined ? {} : { modelId: input.modelId }),
			...(input.mcpServers === undefined || input.mcpServers.length === 0 ? {} : { mcpServers: input.mcpServers }),
		});
		const run = await this.#run(
			[
				"sdk",
				"session",
				"raw",
				"global",
				"--op",
				"session.create",
				"--idempotency-key",
				input.idempotencyKey,
				"--json-input-stdin",
			],
			CREATE_TIMEOUT_MS,
			body,
		);
		const sessionId = resultOf("session.create", run).sessionId;
		if (typeof sessionId !== "string" || sessionId === "")
			throw new GjcError("gjc session.create returned no sessionId");
		return { sessionId };
	}

	/**
	 * The "selected" model ids of `gjc models` (`provider/id`); undefined when the table has no such column (an
	 * output this build does not know), so a caller never reports a model missing because of a parse.
	 */
	async models(): Promise<string[] | undefined> {
		const run = await this.#run(["models"], CALL_TIMEOUT_MS);
		const ids: string[] = [];
		for (const line of run.stdout.split("\n")) {
			const cells = line.trim().split(/\s{2,}/);
			if (cells.length >= 5 && /^[\w.-]+\/\S+$/.test(cells[1] ?? "")) ids.push(cells[1] ?? "");
		}
		return ids.length === 0 ? undefined : ids;
	}

	/** The broker's view of a session; undefined when it no longer serves that id. */
	async inspectSession(sessionId: string): Promise<{ live: boolean; hostPid?: number } | undefined> {
		const run = await this.#run(["sdk", "session", "inspect", sessionId]);
		let session: Record<string, unknown> | undefined;
		try {
			session = recordOf(resultOf("session.inspect", run).session);
		} catch (error) {
			if (error instanceof GjcError && isSessionGoneCode(error.code)) return undefined;
			throw error;
		}
		const pid = session?.pid;
		return {
			live: session?.live === true,
			...(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 ? { hostPid: pid } : {}),
		};
	}

	spawnRelay(sessionId: string): GjcRelayProcess {
		const spawn = this.#options.relay ?? defaultRelay;
		return spawn([this.#executable, "sdk", "serve", "--stdio", "--session", sessionId], {
			cwd: this.#options.cwd,
			env: this.#env,
		});
	}

	/**
	 * Ends the session host this session's broker entry names. Only a `session-host-internal` process is ever
	 * signalled; the shared broker and daemon belong to every other bot on the machine.
	 */
	async terminateHost(sessionId: string): Promise<TerminateOutcome> {
		const info = await this.inspectSession(sessionId).catch(() => "refused" as const);
		if (info === "refused") return "refused";
		if (info === undefined || info.hostPid === undefined || !info.live) return "already_gone";
		const command = await (this.#options.readCommand ?? readProcessCommand)(info.hostPid);
		if (command === undefined) return "already_gone";
		if (!/\bsdk session-host-internal\b/.test(command) || /\b(broker|daemon)-internal\b/.test(command))
			return "refused";
		try {
			(this.#options.kill ?? ((pid) => process.kill(pid, "SIGTERM")))(info.hostPid);
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ESRCH" ? "already_gone" : "refused";
		}
		return "terminated";
	}
}
