// The `omp` probes doctor runs (`models --json`, the judge role): split out of `doctor.ts` to keep that
// file within its size ratchet. A probe runs `omp` with the env the RPC driver gives it, under a time limit.
import { readFileSync } from "node:fs";
import { killTree } from "../core/terminate-tree";
import { buildChildEnv, withOmpProfile } from "../omp/env";

/** What a short `omp` probe printed, or why it could not be read (spawn error, time limit, unreadable stdout). */
type OmpProbe = { out: string; code: number; err: string } | { failure: string };

/**
 * Runs `omp <args>` with the env the RPC driver gives omp, under a time limit. The child gets its own process group:
 * a launcher's grandchild holding stdout open would keep the read waiting past the limit, so the whole tree is killed.
 */
async function probeOmp(
	ompExecutable: string,
	args: string[],
	timeoutMs: number,
	ompProfile: string | undefined,
	base: Record<string, string | undefined>,
): Promise<OmpProbe> {
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn([ompExecutable, ...args], {
			stdout: "pipe",
			stderr: "pipe",
			stdin: "ignore",
			detached: true,
			env: withOmpProfile(buildChildEnv({}, base), ompProfile),
		});
	} catch (error) {
		return { failure: `cannot run ${ompExecutable} (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		const result = await Promise.race([
			Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
			timedOut,
		]);
		if (result === "timeout") {
			killTree(proc.pid, "SIGKILL");
			await proc.exited;
			return { failure: `timeout after ${timeoutMs / 1000}s` };
		}
		// The stderr tail is capped: a runaway child cannot grow the probe's memory without bound.
		return { out: result[0], code: result[2], err: result[1].slice(-4000) };
	} catch {
		return { failure: "unparsable output" };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The chat models `omp models --json` lists, as `provider/id` (or the bare `id` when the entry names no provider),
 * run with the env the RPC driver gives omp. Zero means no provider login and no API key: every turn would fail
 * with "No default model selected", so doctor says so before the first DM. A string is why the list could not be
 * read (timeout, exit code, unparsable output).
 */
export async function listOmpModels(
	ompExecutable: string,
	timeoutMs = 30_000,
	/** Config `ompProfile`: the bot profile's models and login (`withOmpProfile`). */
	ompProfile?: string,
	base: Record<string, string | undefined> = process.env,
): Promise<string[] | string> {
	const probe = await probeOmp(ompExecutable, ["models", "--json"], timeoutMs, ompProfile, base);
	if ("failure" in probe) return probe.failure;
	if (probe.code !== 0) {
		const first = probe.err
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line !== "");
		return first === undefined ? `omp models exited ${probe.code}` : `omp models exited ${probe.code}: ${first}`;
	}
	try {
		const parsed = JSON.parse(probe.out) as { models?: unknown };
		if (!Array.isArray(parsed.models)) return "unparsable output";
		const ids: string[] = [];
		for (const entry of parsed.models) {
			const id = modelIdOf(entry);
			if (id === undefined) return "unparsable output";
			ids.push(id);
		}
		return ids;
	} catch {
		return "unparsable output";
	}
}

/** `provider/id` of one `models --json` entry, or `undefined` when it names no usable id. */
function modelIdOf(entry: unknown): string | undefined {
	const model = entry as { id?: unknown; provider?: unknown };
	if (typeof model !== "object" || model === null || typeof model.id !== "string" || model.id === "") return undefined;
	return typeof model.provider === "string" && model.provider !== "" ? `${model.provider}/${model.id}` : model.id;
}

/** How many chat models `omp models --json` lists (see `listOmpModels`). */
export async function countOmpModels(
	ompExecutable: string,
	timeoutMs = 30_000,
	ompProfile?: string,
	base: Record<string, string | undefined> = process.env,
): Promise<number | string> {
	const models = await listOmpModels(ompExecutable, timeoutMs, ompProfile, base);
	return typeof models === "string" ? models : models.length;
}

/** The result of the judge-role probe: what the role resolves to, or why the role could not be read. */
export type JudgeRole = { model: string } | { unreadable: string } | { missing: true };

/**
 * `modelRoles.judge` as `omp config list --json` resolves it: under `--config <overlay>` when the install has one, and
 * from the bot omp's own global config when it does not — the children then read that same global config, so it is
 * this install's judge. A read-only probe: no model is chosen and no call is made (the source's rule: recommend the
 * role, never pick or call a model). A config list that does not come back (exit code, timeout, unparsable output) is
 * `unreadable` — a missing role and an unreadable answer are different lines in the report, since only the first is
 * the owner's to set. A missing probe answer is cross-checked against the overlay file itself (qa-z #9 — the children
 * run with `--config <overlay>`).
 */
export async function readJudgeRole(
	ompExecutable: string,
	overlayConfig: string | undefined,
	timeoutMs = 30_000,
	ompProfile?: string,
	base: Record<string, string | undefined> = process.env,
): Promise<JudgeRole> {
	if (overlayConfig === undefined) {
		// No overlay: the bot children read omp's global config, so that is the effective role. Same probe, no `--config`.
		return await probeJudgeRole(ompExecutable, [], timeoutMs, ompProfile, base, undefined);
	}
	return await probeJudgeRole(ompExecutable, ["--config", overlayConfig], timeoutMs, ompProfile, base, overlayConfig);
}

/** The `config list --json` probe behind `readJudgeRole`, with the args the caller's install needs. */
async function probeJudgeRole(
	ompExecutable: string,
	leadingArgs: string[],
	timeoutMs: number,
	ompProfile: string | undefined,
	base: Record<string, string | undefined>,
	overlayConfig: string | undefined,
): Promise<JudgeRole> {
	const args = [...leadingArgs, "config", "list", "--json"];
	const probe = await probeOmp(ompExecutable, args, timeoutMs, ompProfile, base);
	if ("failure" in probe) return { unreadable: probe.failure };
	if (probe.code !== 0) return { unreadable: `omp config list exited ${probe.code}` };
	let parsed: unknown;
	try {
		parsed = JSON.parse(probe.out);
	} catch {
		return { unreadable: "unparsable output" };
	}
	if (typeof parsed !== "object" || parsed === null) return { unreadable: "unparsable output" };
	const roles = (parsed as { modelRoles?: { value?: unknown } }).modelRoles?.value;
	// No role storage at all reads as an unset role: omp keeps roles inside `modelRoles`, and an overlay that sets
	// none leaves the global ones in place — so what is read here is the effective value.
	const judge = typeof roles === "object" && roles !== null ? (roles as Record<string, unknown>).judge : undefined;
	if (typeof judge === "string" && judge.trim() !== "") return { model: judge };
	// qa-z #9: the probe does not always merge the overlay — the file itself is checked as the effective role.
	const fromOverlay = overlayConfig === undefined ? undefined : overlayJudgeRole(overlayConfig);
	return fromOverlay === undefined ? { missing: true } : { model: fromOverlay };
}

/** A YAML value as a mapping, or undefined for anything else (a list, a scalar, null). */
const mappingOf = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** `modelRoles.judge` straight from the overlay file (qa-z #9), or undefined when the file sets none or is unreadable. */
function overlayJudgeRole(overlayConfig: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(readFileSync(overlayConfig, "utf8"));
	} catch {
		return undefined;
	}
	const judge = mappingOf(mappingOf(parsed)?.modelRoles)?.judge;
	return typeof judge === "string" && judge.trim() !== "" ? judge : undefined;
}

/**
 * Whether `omp --help` documents `--append-system-prompt` as accepting a file path (`file`). Returns `"supported"`
 * when it does, `"unsupported"` when `--append-system-prompt` is listed without mentioning `file` (an older omp
 * would pass the path string literally as prompt text), or `"unknown"` when `--help` fails or omits the flag.
 */
export async function checkOmpPromptFileSupport(
	ompExecutable: string,
	timeoutMs = 10_000,
	ompProfile?: string,
	base: Record<string, string | undefined> = process.env,
): Promise<"supported" | "unsupported" | "unknown"> {
	const probe = await probeOmp(ompExecutable, ["--help"], timeoutMs, ompProfile, base);
	if ("failure" in probe || probe.code !== 0) return "unknown";
	const line = probe.out.split("\n").find((entry) => entry.includes("--append-system-prompt"));
	if (line === undefined) return "unknown";
	return /\bfile\b/i.test(line) ? "supported" : "unsupported";
}
