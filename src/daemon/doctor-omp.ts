// The `omp` probes doctor runs (`models --json`, the judge role): split out of `doctor.ts` to keep that
// file within its size ratchet. A probe runs `omp` with the env the RPC driver gives it, under a time limit.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { killTree } from "../core/terminate-tree";
import { buildChildEnv, withOmpProfile } from "../omp/env";
import { embeddingCounts, expandMnemopiHome, mnemopiDbs } from "../omp/mnemopi-embeddings";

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
	/** `judge` lists the judge-only models instead (`--kind judge`): omp leaves them out of the default chat list. */
	kind?: "judge",
): Promise<string[] | string> {
	const args = ["models", "--json", ...(kind === undefined ? [] : ["--kind", kind])];
	const probe = await probeOmp(ompExecutable, args, timeoutMs, ompProfile, base);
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

/** Non-secret mnemopi embedding fields doctor reads from `omp config list --json` (and overlay fallback). */
export interface OmpEmbeddingDoctorConfig {
	backend?: string;
	noEmbeddings?: boolean;
	model?: string;
	url?: string;
	dbPath?: string;
	scoping?: string;
}

/** Combined result of doctor's single `omp config list --json` probe (judge role + mnemopi embedding fields). */
export interface OmpDoctorConfig {
	judge: JudgeRole;
	embedding: OmpEmbeddingDoctorConfig | undefined;
}

const nonEmptyStr = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

function extractEmbeddingConfig(
	parsed: Record<string, unknown>,
	overlay: Record<string, unknown> | undefined,
): OmpEmbeddingDoctorConfig {
	const probeValue = (key: string): unknown => mappingOf(parsed[key])?.value;
	const overlayMemory = mappingOf(overlay?.memory);
	const overlayMnemopi = mappingOf(overlay?.mnemopi);
	const backend = nonEmptyStr(overlayMemory?.backend) ?? nonEmptyStr(probeValue("memory.backend"));
	const noEmbeddings =
		typeof overlayMnemopi?.noEmbeddings === "boolean"
			? overlayMnemopi.noEmbeddings
			: typeof probeValue("mnemopi.noEmbeddings") === "boolean"
				? (probeValue("mnemopi.noEmbeddings") as boolean)
				: undefined;
	const model = nonEmptyStr(overlayMnemopi?.embeddingModel) ?? nonEmptyStr(probeValue("mnemopi.embeddingModel"));
	const url = nonEmptyStr(overlayMnemopi?.embeddingApiUrl) ?? nonEmptyStr(probeValue("mnemopi.embeddingApiUrl"));
	const dbPath = nonEmptyStr(overlayMnemopi?.dbPath) ?? nonEmptyStr(probeValue("mnemopi.dbPath"));
	const scoping = nonEmptyStr(overlayMnemopi?.scoping) ?? nonEmptyStr(probeValue("mnemopi.scoping"));
	return {
		...(backend === undefined ? {} : { backend }),
		...(noEmbeddings === undefined ? {} : { noEmbeddings }),
		...(model === undefined ? {} : { model }),
		...(url === undefined ? {} : { url }),
		...(dbPath === undefined ? {} : { dbPath }),
		...(scoping === undefined ? {} : { scoping }),
	};
}

/**
 * Reads `modelRoles.judge` and non-secret mnemopi embedding settings from one `omp config list --json` probe
 * (with overlay YAML fallback matching qa-z #9). Never reads or returns `mnemopi.embeddingApiKey`.
 */
export async function readOmpDoctorConfig(
	ompExecutable: string,
	overlayConfig: string | undefined,
	timeoutMs = 30_000,
	ompProfile?: string,
	base: Record<string, string | undefined> = process.env,
): Promise<OmpDoctorConfig> {
	const leadingArgs = overlayConfig === undefined ? [] : ["--config", overlayConfig];
	const probe = await probeOmp(
		ompExecutable,
		[...leadingArgs, "config", "list", "--json"],
		timeoutMs,
		ompProfile,
		base,
	);
	if ("failure" in probe) return { judge: { unreadable: probe.failure }, embedding: undefined };
	if (probe.code !== 0) return { judge: { unreadable: `omp config list exited ${probe.code}` }, embedding: undefined };
	let parsed: unknown;
	try {
		parsed = JSON.parse(probe.out);
	} catch {
		return { judge: { unreadable: "unparsable output" }, embedding: undefined };
	}
	if (typeof parsed !== "object" || parsed === null)
		return { judge: { unreadable: "unparsable output" }, embedding: undefined };
	const record = parsed as Record<string, unknown>;
	const overlay = overlayConfig === undefined ? undefined : readOverlayYaml(overlayConfig);
	const roles = mappingOf(record.modelRoles)?.value;
	// No role storage at all reads as an unset role: omp keeps roles inside `modelRoles`, and an overlay that sets
	// none leaves the global ones in place — so what is read here is the effective value.
	const judgeRaw = mappingOf(roles)?.judge;
	let judge: JudgeRole;
	if (typeof judgeRaw === "string" && judgeRaw.trim() !== "") judge = { model: judgeRaw };
	else {
		// qa-z #9: the probe does not always merge the overlay — the file itself is checked as the effective role.
		const fromOverlay = overlayJudgeFromYaml(overlay);
		judge = fromOverlay === undefined ? { missing: true } : { model: fromOverlay };
	}
	return { judge, embedding: extractEmbeddingConfig(record, overlay) };
}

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
	return (await readOmpDoctorConfig(ompExecutable, overlayConfig, timeoutMs, ompProfile, base)).judge;
}

/** A YAML value as a mapping, or undefined for anything else (a list, a scalar, null). */
const mappingOf = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function readOverlayYaml(overlayConfig: string): Record<string, unknown> | undefined {
	try {
		return mappingOf(Bun.YAML.parse(readFileSync(overlayConfig, "utf8")));
	} catch {
		return undefined;
	}
}

/** `modelRoles.judge` straight from the parsed overlay YAML (qa-z #9), or undefined when absent. */
function overlayJudgeFromYaml(parsed: Record<string, unknown> | undefined): string | undefined {
	const judge = mappingOf(parsed?.modelRoles)?.judge;
	return typeof judge === "string" && judge.trim() !== "" ? judge : undefined;
}

/** The agent dir omp resolves for this profile; uses `PI_CODING_AGENT_DIR` when no profile overrides it. */
async function readOmpAgentDir(
	ompExecutable: string,
	timeoutMs: number,
	ompProfile: string | undefined,
	base: Record<string, string | undefined>,
): Promise<string | undefined> {
	if (
		ompProfile === undefined &&
		typeof base.PI_CODING_AGENT_DIR === "string" &&
		base.PI_CODING_AGENT_DIR.trim() !== ""
	) {
		return base.PI_CODING_AGENT_DIR.trim();
	}
	const probe = await probeOmp(ompExecutable, ["config", "path"], timeoutMs, ompProfile, base);
	if ("failure" in probe || probe.code !== 0) return undefined;
	const dir = probe.out.trim().split("\n").at(-1)?.trim();
	return dir !== undefined && dir !== "" ? dir : undefined;
}

/**
 * Checks mnemopi embedding configuration and read-only bank coverage for `doctor`.
 * Prints nothing when `memory.backend` is not `mnemopi` or no mnemopi bank exists yet.
 */
export async function checkOmpEmbeddingCoverage(input: {
	embedding: OmpEmbeddingDoctorConfig | undefined;
	ompExecutable: string;
	ompProfile?: string;
	base?: Record<string, string | undefined>;
	report: (ok: boolean, name: string, detail: string) => void;
	warn: (name: string, detail: string) => void;
	resolveAgentDir?: () => Promise<string | undefined>;
}): Promise<void> {
	const { embedding, ompExecutable, ompProfile, report, warn } = input;
	const base = input.base ?? process.env;
	if (embedding === undefined || embedding.backend !== "mnemopi") return;
	if (embedding.noEmbeddings === true) {
		warn("omp embedding", "mnemopi.noEmbeddings=true (dense recall disabled; run: jabbu-pocket omp embedding setup)");
		return;
	}
	if (embedding.model === undefined || embedding.url === undefined) {
		warn(
			"omp embedding",
			"mnemopi active without embeddingModel/embeddingApiUrl (keyword-only recall; run: jabbu-pocket omp embedding setup)",
		);
		return;
	}
	let mainDb: string;
	if (embedding.dbPath !== undefined) mainDb = expandMnemopiHome(embedding.dbPath, base.HOME || homedir());
	else {
		const dir = await (input.resolveAgentDir ?? (() => readOmpAgentDir(ompExecutable, 10_000, ompProfile, base)))();
		if (dir === undefined) {
			warn("omp embedding", "mnemopi agent dir unreadable (omp config path failed)");
			return;
		}
		mainDb = join(dir, "memories", "mnemopi", "mnemopi.db");
	}
	let all: string[];
	try {
		all = mnemopiDbs(mainDb);
	} catch (error) {
		// The bank folder can be unreadable or vanish between the check and the listing; later doctor checks must still run.
		const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
		warn("omp embedding", `mnemopi banks unreadable: ${code}`);
		return;
	}
	const globalOnly = embedding.scoping === "global";
	const dbs = globalOnly ? all.filter((db) => db === mainDb) : all;
	if (dbs.length === 0) return;
	let checked = 0;
	let totalLive = 0;
	let totalCurrent = 0;
	let totalOther = 0;
	const errors: string[] = [];
	for (const db of dbs) {
		try {
			const counts = embeddingCounts(db, embedding.model);
			if (counts === undefined) continue;
			checked += 1;
			totalLive += counts.live;
			totalCurrent += counts.current;
			for (const count of Object.values(counts.other)) totalOther += count;
		} catch (error) {
			errors.push(`${relative(dirname(mainDb), db)}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (checked === 0 && errors.length === 0) return;
	if (checked === 0 && errors.length > 0) {
		warn("omp embedding", `mnemopi db unreadable: ${errors[0]}`);
		return;
	}
	const missing = Math.max(0, totalLive - totalCurrent);
	if (missing > 0 || totalOther > 0 || errors.length > 0) {
		const pct = totalLive > 0 ? Math.floor((totalCurrent / totalLive) * 100) : 100;
		const extras = [
			totalOther > 0 ? `stale_other=${totalOther}` : undefined,
			errors.length > 0 ? `unreadable=${errors.length}` : undefined,
		].filter((part): part is string => part !== undefined);
		const suffix = extras.length > 0 ? ` ${extras.join(" ")}` : "";
		warn(
			"omp embedding",
			`model=${embedding.model} covered=${totalCurrent}/${totalLive} (${pct}%) missing=${missing}${suffix} (run: jabbu-pocket omp embedding backfill${globalOnly ? " --main-only" : ""})`,
		);
		return;
	}
	report(
		true,
		"omp embedding",
		`model=${embedding.model} covered=${totalCurrent}/${totalLive}${totalLive > 0 ? " (100%)" : ""}`,
	);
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
