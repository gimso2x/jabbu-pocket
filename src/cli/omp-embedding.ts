/**
 * `jabbu-pocket omp embedding <setup|status|backfill>`: the optional mnemopi embedding of the bot's omp.
 *
 * jabbu never edits omp's files: the settings go through omp's own `omp config set` under the bot's env (its
 * `ompProfile`, or the owner's agent dir when there is none), and are read back with `omp config list --json` — the
 * overlay included — so a value the overlay hides is reported instead of trusted.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { JabbuConfig } from "../config";
import { errorCode } from "../daemon/daemon-secret";
import { buildChildEnv, buildScrubbedChildEnv, withOmpProfile } from "../omp/env";
import type { ProcessRunner } from "../omp/process-runner-types";
import {
	backfillDb,
	type EmbeddingEndpoint,
	embeddingCounts,
	embedTexts,
	type FetchLike,
	mnemopiDbs,
} from "./omp-embedding-backfill";
import { DEFAULT_LOCAL_PORT, LOCAL_CONTAINER, LOCAL_MODEL, startLocalServer } from "./omp-embedding-local";
import { OMP_USAGE } from "./usage";

export interface EmbeddingDeps {
	/** The bot's config (ompExecutable, ompProfile, ompConfigOverlay); absent before `init`. */
	config?: JabbuConfig;
	env: Record<string, string | undefined>;
	run: ProcessRunner;
	fetch: FetchLike;
	sleep: (ms: number) => Promise<void>;
	out: (line: string) => void;
	/** `omp` and `docker` on PATH (lookups injected for tests). */
	which: (name: string) => string | undefined;
}

/** The bot's omp: its executable, and the env and leading args every call carries. */
interface OmpTarget {
	cli: string;
	env: Record<string, string>;
	overlayArgs: string[];
}

/** The embedding settings omp reads with the bot's env (overlay included). */
interface OmpEmbeddingSettings {
	backend?: string;
	model?: string;
	url?: string;
	key?: string;
	dbPath?: string;
	noEmbeddings?: boolean;
	/** Whether the layer read sets `mnemopi.noEmbeddings` at all (a global-scope read). */
	noEmbeddingsSet?: boolean;
}

/** The address as safe to print: no userinfo, query or fragment (a URL omp already holds may carry credentials). */
function displayUrl(url: string): string {
	try {
		const u = new URL(url);
		return `${u.protocol}//${u.host}${u.pathname}`;
	} catch {
		return "(unparsable address)";
	}
}

/** Why `--url` is not an OpenAI-compatible base address (`http(s)://host[:port]/…/v1`); undefined when it is. */
function urlProblem(url: string): string | undefined {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return "--url must be http(s)://host[:port]/v1";
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return "--url must be http(s)://host[:port]/v1";
	if (u.username !== "" || u.password !== "") return "--url must not carry credentials (use --key-file)";
	if (u.search !== "" || u.hash !== "") return "--url must not carry a query string or fragment";
	if (!/\/v1\/?$/.test(u.pathname)) return "--url must end with /v1";
	return undefined;
}

const fail = (out: (line: string) => void, reason: string): number => {
	out(`embedding_failed ${reason}`);
	return 1;
};

function ompTarget(deps: EmbeddingDeps): OmpTarget | string {
	const cli = deps.config?.ompExecutable ?? deps.which("omp");
	if (cli === undefined) return "omp not found: install omp first (or set ompExecutable in config.json)";
	return {
		cli,
		env: withOmpProfile(buildChildEnv({}, deps.env), deps.config?.ompProfile),
		overlayArgs: deps.config?.ompConfigOverlay === undefined ? [] : ["--config", deps.config.ompConfigOverlay],
	};
}

/**
 * The embedding settings omp reads; with `scope`, only what that layer sets as written (an unset key is `undefined`).
 */
async function readSettings(
	deps: EmbeddingDeps,
	omp: OmpTarget,
	scope?: "global",
): Promise<OmpEmbeddingSettings | string> {
	// The whole settings list (about 150 KB with every key's description), far over the runner's default cap.
	const r = await deps.run(
		[omp.cli, ...omp.overlayArgs, "config", "list", "--json", ...(scope ? ["--scope", scope] : [])],
		{
			env: omp.env,
			timeoutMs: 60_000,
			stdoutCap: 16_000_000,
		},
	);
	if (r.code !== 0) return `omp config list exited ${r.code ?? "without a code"}`;
	if (r.truncated === true) return "omp config list --json output over 16 MB";
	let parsed: Record<string, { value?: unknown; redacted?: unknown }>;
	try {
		parsed = JSON.parse(r.stdout) as Record<string, { value?: unknown; redacted?: unknown }>;
	} catch {
		return "omp config list --json printed no JSON";
	}
	const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
	// `list` redacts a credential that is set; `get <key> --json` (same overlay) returns its value.
	let key = str(parsed["mnemopi.embeddingApiKey"]?.value);
	if (parsed["mnemopi.embeddingApiKey"]?.redacted === true) {
		const g = await deps.run([omp.cli, ...omp.overlayArgs, "config", "get", "mnemopi.embeddingApiKey", "--json"], {
			env: omp.env,
			timeoutMs: 60_000,
		});
		try {
			const got: unknown = JSON.parse(g.stdout);
			key = got !== null && typeof got === "object" && "value" in got ? str(got.value) : undefined;
		} catch {
			return `omp config get mnemopi.embeddingApiKey exited ${g.code ?? "without a code"} without JSON`;
		}
	}
	return {
		backend: str(parsed["memory.backend"]?.value),
		model: str(parsed["mnemopi.embeddingModel"]?.value),
		url: str(parsed["mnemopi.embeddingApiUrl"]?.value),
		key,
		dbPath: str(parsed["mnemopi.dbPath"]?.value),
		noEmbeddings: parsed["mnemopi.noEmbeddings"]?.value === true,
		noEmbeddingsSet: typeof parsed["mnemopi.noEmbeddings"]?.value === "boolean",
	};
}

/** The agent dir omp uses with the bot's env (`omp config path`). */
async function agentDir(deps: EmbeddingDeps, omp: OmpTarget): Promise<string | undefined> {
	const r = await deps.run([omp.cli, "config", "path"], { env: omp.env, timeoutMs: 60_000 });
	const dir = r.stdout.trim().split("\n").at(-1)?.trim();
	return r.code === 0 && dir !== undefined && dir !== "" ? dir : undefined;
}

type ConfigWrite = [action: "set" | "reset", key: string, value?: string];

async function writeConfig(
	deps: EmbeddingDeps,
	omp: OmpTarget,
	[action, key, value]: ConfigWrite,
): Promise<string | undefined> {
	// omp offers no stdin/file/env path for a value (only an env var NAME is resolved at read time), so the key is an
	// argv word of this one call; omp echoes what it set, so no output of these calls is ever printed.
	const r = await deps.run([omp.cli, "config", action, key, ...(value === undefined ? [] : [value])], {
		env: omp.env,
		timeoutMs: 60_000,
	});
	return r.code === 0 ? undefined : `omp config ${action} ${key} exited ${r.code ?? "without a code"}`;
}

/** Writes the endpoint into the bot's omp config and reads it back; on any failure the previous values are restored. */
async function configureOmp(
	deps: EmbeddingDeps,
	omp: OmpTarget,
	endpoint: EmbeddingEndpoint,
): Promise<string | undefined> {
	const before = await readSettings(deps, omp, "global");
	if (typeof before === "string") return `previous settings unreadable, nothing written: ${before}`;
	const restore: ConfigWrite[] = [
		before.backend === undefined ? ["reset", "memory.backend"] : ["set", "memory.backend", before.backend],
		before.noEmbeddingsSet === true
			? ["set", "mnemopi.noEmbeddings", String(before.noEmbeddings)]
			: ["reset", "mnemopi.noEmbeddings"],
		before.model === undefined ? ["reset", "mnemopi.embeddingModel"] : ["set", "mnemopi.embeddingModel", before.model],
		before.url === undefined ? ["reset", "mnemopi.embeddingApiUrl"] : ["set", "mnemopi.embeddingApiUrl", before.url],
		before.key === undefined ? ["reset", "mnemopi.embeddingApiKey"] : ["set", "mnemopi.embeddingApiKey", before.key],
	];
	const writes: ConfigWrite[] = [
		["set", "memory.backend", "mnemopi"],
		["set", "mnemopi.noEmbeddings", "false"],
		["set", "mnemopi.embeddingModel", endpoint.model],
		["set", "mnemopi.embeddingApiUrl", endpoint.url],
		endpoint.key === undefined
			? ["reset", "mnemopi.embeddingApiKey"]
			: ["set", "mnemopi.embeddingApiKey", endpoint.key],
	];
	const failure = await applyAndCheck(deps, omp, endpoint, writes);
	if (failure === undefined) {
		const dir = await agentDir(deps, omp);
		deps.out(
			`omp_config set config=${dir === undefined ? "?" : join(dir, "config.yml")} model=${endpoint.model} url=${displayUrl(endpoint.url)} key=${endpoint.key === undefined ? "none" : "set"}`,
		);
		return undefined;
	}
	const stuck: string[] = [];
	for (const w of restore) if ((await writeConfig(deps, omp, w)) !== undefined) stuck.push(w[1]);
	return stuck.length === 0
		? `${failure}; the previous settings were restored`
		: `${failure}; restoring the previous settings failed for ${stuck.join(",")}: check \`omp embedding status\``;
}

async function applyAndCheck(
	deps: EmbeddingDeps,
	omp: OmpTarget,
	endpoint: EmbeddingEndpoint,
	writes: ConfigWrite[],
): Promise<string | undefined> {
	for (const w of writes) {
		const error = await writeConfig(deps, omp, w);
		if (error !== undefined) return error;
	}
	const read = await readSettings(deps, omp);
	if (typeof read === "string") return read;
	const wrong = [
		read.backend === "mnemopi" ? undefined : "memory.backend",
		read.noEmbeddings ? "mnemopi.noEmbeddings" : undefined,
		read.model === endpoint.model ? undefined : "mnemopi.embeddingModel",
		read.url === endpoint.url ? undefined : "mnemopi.embeddingApiUrl",
		read.key === endpoint.key ? undefined : "mnemopi.embeddingApiKey",
	].filter((k) => k !== undefined);
	return wrong.length === 0
		? undefined
		: `omp reads other values for ${wrong.join(",")} after the write (an ompConfigOverlay setting them wins: change it there)`;
}

async function probe(deps: EmbeddingDeps, endpoint: EmbeddingEndpoint): Promise<string | undefined> {
	const got = await embedTexts(endpoint, ["jabbu embedding probe"], deps.fetch);
	if (typeof got === "string") return `probe url=${displayUrl(endpoint.url)} model=${endpoint.model}: ${got}`;
	deps.out(`embedding_probe ok url=${displayUrl(endpoint.url)} model=${endpoint.model} dim=${got[0]?.length ?? 0}`);
	return undefined;
}

/** `~` and `~/…` of omp's `mnemopi.dbPath`, as omp expands them. */
const expandHome = (path: string, home: string): string =>
	path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

/**
 * The banks to backfill: omp's `mnemopi.dbPath` when set, else `<agent dir>/memories/mnemopi/mnemopi.db`, with its banks.
 * `mainOnly` keeps just that main db (banks/ left as they are).
 */
async function banks(
	deps: EmbeddingDeps,
	omp: OmpTarget,
	settings: OmpEmbeddingSettings,
	mainOnly = false,
): Promise<string[] | string> {
	let main: string;
	if (settings.dbPath !== undefined) main = expandHome(settings.dbPath, deps.env.HOME ?? "");
	else {
		const dir = await agentDir(deps, omp);
		if (dir === undefined) return "omp config path printed no agent dir";
		main = join(dir, "memories", "mnemopi", "mnemopi.db");
	}
	const dbs = mnemopiDbs(main);
	return mainOnly ? dbs.filter((db) => db === main) : dbs;
}

async function backfill(deps: EmbeddingDeps, omp: OmpTarget, mainOnly = false): Promise<number> {
	const settings = await readSettings(deps, omp);
	if (typeof settings === "string") return fail(deps.out, settings);
	if (settings.model === undefined || settings.url === undefined)
		return fail(deps.out, "omp has no mnemopi.embeddingModel/embeddingApiUrl: run `omp embedding setup` first");
	const endpoint: EmbeddingEndpoint = {
		model: settings.model,
		url: settings.url,
		...(settings.key === undefined ? {} : { key: settings.key }),
	};
	const probeError = await probe(deps, endpoint);
	if (probeError !== undefined) return fail(deps.out, probeError);
	const dbs = await banks(deps, omp, settings, mainOnly);
	if (typeof dbs === "string") return fail(deps.out, dbs);
	if (dbs.length === 0) deps.out("backfill none: no mnemopi bank yet (new memories are embedded as they are stored)");
	let failed = 0;
	for (const db of dbs) {
		const r = await backfillDb(db, endpoint, deps);
		failed += r.failed + r.skipped;
		deps.out(
			`backfill done db=${r.db} pending=${r.pending} embedded=${r.embedded} failed=${r.failed} skipped=${r.skipped} stale_removed=${r.staleRemoved}${r.note === undefined ? "" : ` note=${r.note}`}`,
		);
	}
	if (failed > 0)
		return fail(
			deps.out,
			`${failed} memories not embedded (failed or changed meanwhile): run \`omp embedding backfill\` again`,
		);
	return 0;
}

async function status(deps: EmbeddingDeps, omp: OmpTarget): Promise<number> {
	const settings = await readSettings(deps, omp);
	if (typeof settings === "string") return fail(deps.out, settings);
	const dir = await agentDir(deps, omp);
	deps.out(
		`omp_config config=${dir === undefined ? "?" : join(dir, "config.yml")} backend=${settings.backend ?? "-"} model=${settings.model ?? "-"} url=${settings.url === undefined ? "-" : displayUrl(settings.url)} key=${settings.key === undefined ? "none" : "set"}${settings.noEmbeddings ? " noEmbeddings=true" : ""}`,
	);
	const docker = deps.which("docker");
	if (docker !== undefined) {
		const r = await deps.run([docker, "inspect", "--format", "{{.State.Status}}", LOCAL_CONTAINER], {
			env: buildScrubbedChildEnv({}, deps.env),
			timeoutMs: 30_000,
		});
		deps.out(`local_server container=${LOCAL_CONTAINER} state=${r.code === 0 ? r.stdout.trim() : "absent"}`);
	}
	if (settings.model === undefined || settings.url === undefined)
		return fail(deps.out, "not configured: run `omp embedding setup --local` or `--url <address>`");
	const endpoint: EmbeddingEndpoint = {
		model: settings.model,
		url: settings.url,
		...(settings.key === undefined ? {} : { key: settings.key }),
	};
	const probeError = await probe(deps, endpoint);
	const problems: string[] = [];
	try {
		const dbs = await banks(deps, omp, settings);
		if (typeof dbs === "string") problems.push(dbs);
		else
			for (const db of dbs) {
				try {
					const c = embeddingCounts(db, settings.model);
					if (c === undefined) continue;
					const other = Object.entries(c.other).map(([m, n]) => `${m}:${n}`);
					deps.out(
						`memory db=${db} live=${c.live} embedded=${c.current}${other.length > 0 ? ` other=${other.join(",")}` : ""}${c.current < c.live ? " (run: omp embedding backfill)" : ""}`,
					);
				} catch (error) {
					problems.push(`memory counts of ${db} unreadable: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
	} catch (error) {
		problems.push(`memory banks unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
	const reasons = [...(probeError === undefined ? [] : [probeError]), ...problems];
	return reasons.length === 0 ? 0 : fail(deps.out, reasons.join("; "));
}

/** The flags of `omp embedding setup`, and `--main-only` of `backfill` (status takes none). */
interface EmbeddingOptions {
	local?: boolean;
	url?: string;
	model?: string;
	"key-file"?: string;
	port?: string;
	"no-backfill"?: boolean;
	"main-only"?: boolean;
}

async function setup(deps: EmbeddingDeps, omp: OmpTarget, values: EmbeddingOptions): Promise<number> {
	let endpoint: EmbeddingEndpoint;
	if (values.local === true) {
		const port = values.port === undefined ? DEFAULT_LOCAL_PORT : Number(values.port);
		const server = await startLocalServer(
			{
				env: deps.env,
				run: deps.run,
				fetch: deps.fetch,
				sleep: deps.sleep,
				out: deps.out,
				docker: deps.which("docker"),
				model: LOCAL_MODEL,
			},
			port,
		);
		if (typeof server === "string") return fail(deps.out, server);
		endpoint = { url: server.url, model: LOCAL_MODEL.id, key: server.key };
	} else {
		const keyFile = values["key-file"];
		let key: string | undefined;
		try {
			key = keyFile === undefined ? undefined : readFileSync(keyFile, "utf8").trim();
		} catch (error) {
			return fail(deps.out, `key file ${keyFile} unreadable (${errorCode(error)})`);
		}
		if (key === "") return fail(deps.out, `key file ${keyFile} is empty`);
		endpoint = { url: values.url ?? "", model: values.model ?? LOCAL_MODEL.id, ...(key === undefined ? {} : { key }) };
	}
	const probeError = await probe(deps, endpoint);
	if (probeError !== undefined) return fail(deps.out, probeError);
	const configError = await configureOmp(deps, omp, endpoint);
	if (configError !== undefined) return fail(deps.out, configError);
	if (values["no-backfill"] === true) {
		deps.out("backfill skipped (--no-backfill): run `omp embedding backfill` to embed the existing memories");
		return 0;
	}
	return await backfill(deps, omp);
}

/** `jabbu-pocket omp embedding <sub> …`; resolves with the exit code (2 for a usage error). */
export async function ompEmbeddingCommand(args: string[], deps: EmbeddingDeps): Promise<number> {
	const usage = (why: string): number => {
		process.stderr.write(`omp embedding: ${why}\nusage:\n${OMP_USAGE}`);
		return 2;
	};
	let parsed: { positionals: string[]; values: EmbeddingOptions };
	try {
		parsed = parseEmbeddingArgs(args);
	} catch (error) {
		return usage(error instanceof Error ? error.message : String(error));
	}
	const { positionals, values } = parsed;
	const [sub, ...extra] = positionals;
	if (extra.length > 0) return usage("too many arguments");
	const setupOnly = ["local", "url", "model", "key-file", "port", "no-backfill"] as const;
	if (sub !== "setup" && setupOnly.some((k) => values[k] !== undefined))
		return usage(`${sub ?? "(none)"} takes no options`);
	if (sub !== "backfill" && values["main-only"] !== undefined) return usage("--main-only goes with backfill");
	if (sub === "setup") {
		if ((values.local === true) === (values.url !== undefined))
			return usage("setup needs exactly one of --local and --url");
		if (values.local === true && (values.model !== undefined || values["key-file"] !== undefined))
			return usage("--model and --key-file go with --url");
		if (values.url !== undefined && values.port !== undefined) return usage("--port goes with --local");
		const problem = values.url === undefined ? undefined : urlProblem(values.url);
		if (problem !== undefined) return usage(problem);
		if (values.model === "") return usage("--model must not be empty");
		if (
			values.port !== undefined &&
			!(/^\d+$/.test(values.port) && Number(values.port) >= 1 && Number(values.port) <= 65535)
		)
			return usage("--port must be 1-65535");
	} else if (sub !== "status" && sub !== "backfill")
		return usage(sub === undefined ? "missing subcommand" : `unknown subcommand ${sub}`);
	const omp = ompTarget(deps);
	if (typeof omp === "string") return fail(deps.out, omp);
	if (sub === "status") return await status(deps, omp);
	if (sub === "backfill") return await backfill(deps, omp, values["main-only"] === true);
	return await setup(deps, omp, values);
}

function parseEmbeddingArgs(args: string[]): { positionals: string[]; values: EmbeddingOptions } {
	return parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: {
			local: { type: "boolean" },
			url: { type: "string" },
			model: { type: "string" },
			"key-file": { type: "string" },
			port: { type: "string" },
			"no-backfill": { type: "boolean" },
			"main-only": { type: "boolean" },
		},
	});
}
