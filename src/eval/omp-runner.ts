import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { type ProcessRunner, runOmpPrint } from "../dispatch/omp";
import { ISOLATION_OVERLAY_YAML, REVIEW_TOOLS } from "../lanes/review";
import { type FloorsSurface, floorsSystemPrompt } from "../safety/prompt";
import { offsetLabel } from "../time";
import type { EvalRunner } from "./run";

/** A made-up Discord DM: any chat origin gets the same owner docs (soul, owner notes, persona) and floors. */
const EVAL_ORIGIN = "discord/dm/1";
const RUN_TIMEOUT_MS = 300_000;
const ANSWER_MAX_CHARS = 32_000;

/**
 * The system prompt a chat origin of this bot gets: the safety floors, then soul, owner notes and persona read now
 * from the workspace. Not the daemon's pinned copy (`spawnSystemPrompt`): that one lives in a session dir, and an eval
 * has no session.
 */
export function evalSystemPrompt(config: JabbuConfig, now: number): string {
	const surface: FloorsSurface = {
		timezone: { name: config.timezone, offset: offsetLabel(now, config.timezone) },
		...(config.channels.discord !== undefined && config.channels.discord.laneChannelId === undefined
			? { noLaneChannel: true }
			: {}),
	};
	const secretsDir = join(config.homeDir, "secrets");
	return floorsSystemPrompt(
		secretsDir,
		EVAL_ORIGIN,
		{
			persona: join(config.workspaceDir, "persona.md"),
			soul: join(config.workspaceDir, "soul.md"),
			owner: join(config.workspaceDir, "owner.md"),
			secrets: { secretsDir, configFile: join(config.homeDir, "config.json") },
		},
		undefined,
		config.herdr !== undefined,
		true,
		false,
		surface,
		config.promptLanguage,
	);
}

/**
 * Each run is a fresh `omp -p --no-session` in an empty temp cwd under the isolation overlay (no extensions, skills,
 * rules, memory, MCP): no earlier conversation, no jabbu host tools (the RPC driver is what gives those), and only the
 * read-only built-ins the lane reviewer gets.
 */
export function createOmpEvalRunner(options: {
	config: JabbuConfig;
	model: string | undefined;
	env: Record<string, string | undefined>;
	run?: ProcessRunner;
}): { runner: EvalRunner; dispose: () => void } {
	const { config } = options;
	const root = mkdtempSync(join(tmpdir(), "jabbu-eval-"));
	try {
		const overlay = join(root, "isolation.omp.yml");
		writeFileSync(overlay, ISOLATION_OVERLAY_YAML, { mode: 0o600 });
		const systemPrompt = evalSystemPrompt(config, Date.now());
		const model = options.model ?? config.model;
		let count = 0;
		const runner: EvalRunner = async ({ prompt, signal }) => {
			const cwd = join(root, `run-${count++}`);
			mkdirSync(cwd, { mode: 0o700 });
			try {
				const result = await runOmpPrint({
					task: prompt,
					cwd,
					systemPromptAppendix: systemPrompt,
					ompBin: config.ompExecutable,
					timeoutMs: RUN_TIMEOUT_MS,
					maxChars: ANSWER_MAX_CHARS,
					inheritedEnv: options.env,
					tools: REVIEW_TOOLS,
					isolation: { configPath: overlay },
					...(model === undefined ? {} : { model }),
					...(config.ompConfigOverlay === undefined ? {} : { overlayConfig: config.ompConfigOverlay }),
					...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
					...(options.run === undefined ? {} : { run: options.run }),
					...(signal === undefined ? {} : { signal }),
				});
				return {
					ok: result.ok,
					output: result.output,
					...(result.failure === undefined ? {} : { failure: result.timedOut ? "시간 초과" : result.failure }),
				};
			} finally {
				rmSync(cwd, { force: true, recursive: true });
			}
		};
		return { runner, dispose: () => rmSync(root, { force: true, recursive: true }) };
	} catch (error) {
		// Construction failed after the temp root was made: nothing can ever dispose it.
		rmSync(root, { force: true, recursive: true });
		throw error;
	}
}
