import { remoteShellQuote } from "../core/remote-shell";
import { buildChildEnv, NONINTERACTIVE_GIT_ENV, withOmpProfile } from "../omp/env";
import { withHostedBaseOverlay } from "../omp/hosted-overlay";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { withSystemPromptFile } from "../omp/system-prompt-file";
import { redactThenClip, redactThenClipHeadTail } from "../redact";
import { DEFAULT_STDOUT_CAP, realProcessRunner } from "./process-runner";

export { CUT_LOW_HALF, DEFAULT_STDOUT_CAP, realProcessRunner } from "./process-runner";
export { remoteShellQuote };

/** The bot's own child hygiene: `buildChildEnv`'s rules plus no inherited git redirects. */
export function dispatchEnv(inherited: Record<string, string | undefined>): Record<string, string> {
	const env = buildChildEnv({}, inherited);
	for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
	Object.assign(env, NONINTERACTIVE_GIT_ENV);
	env.LC_ALL = env.LC_ALL ?? "C.UTF-8";
	env.OMP_NONINTERACTIVE = "1";
	return env;
}

export interface OmpPrintOptions {
	task: string;
	cwd: string;
	/** `--system-prompt <text>`: replaces omp's own default system prompt (absent: the default stays). */
	systemPrompt?: string;
	/** Extra system-prompt text (the same safety floors the daemon's children get). */
	systemPromptAppendix: string;
	ompBin: string;
	timeoutMs?: number;
	maxChars?: number;
	inheritedEnv?: Record<string, string | undefined>;
	run?: ProcessRunner;
	/** `--model <model>` (absent: omp's own default). */
	model?: string;
	/** `--thinking <level>` (absent: omp's own default). */
	thinking?: string;
	/** `--tools <list>`, e.g. `read,grep,glob` for a read-only run (absent: omp's own default). */
	tools?: string;
	/** Aborting it kills the run's process tree (the runner's `signal`). */
	signal?: AbortSignal;
	/** A run that must not take anything from its cwd or the user's discovery (the lane reviewer): `--config <configPath>` (an overlay) and the four `--no-*` flags right after `--no-session`. */
	isolation?: { configPath: string };
	/** `--config <overlayConfig>` (config `ompConfigOverlay`), read after `baseOverlayConfig` so it wins; both come after the isolation flags. */
	overlayConfig?: string;
	/** The hosted defaults ahead of the owner's overlay (`hostedOmpOverlayPath`); `withHostedBaseOverlay` sets it. */
	baseOverlayConfig?: string;
	/** Variables set on top of the cleaned inherited env. */
	env?: Record<string, string>;
	/** Config `ompProfile`: `OMP_PROFILE` in the child env and the inherited `PI_CODING_AGENT_DIR` dropped (`withOmpProfile`). */
	ompProfile?: string;
	/** `"head"` (default) keeps the leading output; `"head-tail"` preserves both ends so trailing verdicts survive. */
	stdoutMode?: "head" | "head-tail";
}

/** The flags an isolated `omp -p` gets after `--config <overlay>`. */
export const OMP_ISOLATION_FLAGS = ["--no-extensions", "--no-skills", "--no-rules", "--no-context-files"] as const;

export interface OmpPrintResult {
	ok: boolean;
	output: string;
	/** The process exit code (`null`: killed, or it never started). */
	code: number | null;
	timedOut: boolean;
	/** Set when `code` is not 0: `종료 코드 N`, then the last stderr line if any (masked, 160 chars): a provider's refusal (a quota 429) is there. */
	failure?: string;
}

/** The argv of `runOmpPrint` before the `--` and the task: the binary, the flags in the order omp reads them. */
export function ompPrintArgs(
	options: Pick<
		OmpPrintOptions,
		| "ompBin"
		| "isolation"
		| "overlayConfig"
		| "baseOverlayConfig"
		| "systemPrompt"
		| "systemPromptAppendix"
		| "model"
		| "thinking"
		| "tools"
	>,
): string[] {
	return [
		options.ompBin,
		"-p",
		"--no-session",
		...(options.isolation === undefined ? [] : ["--config", options.isolation.configPath, ...OMP_ISOLATION_FLAGS]),
		...(options.baseOverlayConfig === undefined ? [] : ["--config", options.baseOverlayConfig]),
		...(options.overlayConfig === undefined ? [] : ["--config", options.overlayConfig]),
		...(options.systemPrompt === undefined ? [] : ["--system-prompt", options.systemPrompt]),
		"--append-system-prompt",
		options.systemPromptAppendix,
		...(options.model === undefined ? [] : ["--model", options.model]),
		...(options.thinking === undefined ? [] : ["--thinking", options.thinking]),
		...(options.tools === undefined ? [] : options.tools === "" ? ["--no-tools"] : ["--tools", options.tools]),
	];
}

export function printResult(
	{ stdout, stderr, code, timedOut }: RunProcessResult,
	maxChars: number,
	stdoutMode: "head" | "head-tail" = "head",
): OmpPrintResult {
	const trimmed = stdout.trim();
	// masked before the cap: a straddling secret would leave a fragment
	const text =
		stdoutMode === "head-tail" ? redactThenClipHeadTail(trimmed, maxChars) : redactThenClip(trimmed, maxChars);
	const said = redactThenClip(stderr?.trim().split("\n").at(-1) ?? "", 160);
	return {
		ok: !timedOut && code === 0,
		output: `${text}${timedOut ? "\n\n[시간 초과로 중단됨 — 출력 일부만 수집]" : ""}`.trim() || "(빈 출력)",
		code,
		timedOut,
		...(code === 0 ? {} : { failure: `종료 코드 ${code ?? "없음"}${said === "" ? "" : `: ${said}`}` }),
	};
}

/** `omp -p … -- <task>`: one-shot agent run for simple tasks. The task comes last after `--`, so a task starting with `-` is the prompt, never an omp flag. The appendix rides in a temp file, not argv (`withSystemPromptFile`). Output is capped; timeout kills the process tree. */
export async function runOmpPrint(options: OmpPrintOptions): Promise<OmpPrintResult> {
	const args = ompPrintArgs(withHostedBaseOverlay(options));
	const maxChars = options.maxChars ?? 8_000;
	const result = await withSystemPromptFile([...args, "--", options.task], (argv) =>
		(options.run ?? realProcessRunner)(argv, {
			cwd: options.cwd,
			timeoutMs: options.timeoutMs ?? 600_000,
			env: { ...withOmpProfile(dispatchEnv(options.inheritedEnv ?? process.env), options.ompProfile), ...options.env },
			...(options.signal === undefined ? {} : { signal: options.signal }),
			...(options.stdoutMode === "head-tail"
				? { stdoutMode: "head-tail" as const, stdoutCap: Math.max(DEFAULT_STDOUT_CAP, maxChars) }
				: {}),
		}),
	);
	return printResult(result, maxChars, options.stdoutMode);
}

/** One argv element tops out at 128KB: a task above this (UTF-8 bytes, after any ssh quoting) would make the spawn throw E2BIG. */
export const MAX_TASK_BYTES = 100_000;

/** Owner agent names: short, lowercase, no surprises — they become worker agent names. */
export const OWNER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
