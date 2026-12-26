// One omp child started ahead of the next new conversation (`standbyOmp`), handed over ready and without a session.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ompFileIdentity } from "../core/idle-keep";
import type { Logger } from "../log";
import { buildChildEnv } from "./env";
import { OmpRpcClient } from "./rpc-client";
import { errorText } from "./rpc-frames";
import { buildRpcArgs, ompAgentDir, type RpcOmpDriverOptions, systemPromptArgs } from "./rpc-helpers";
import { writeSystemPromptFile } from "./system-prompt-file";

/** A ready child older than this is not handed over. */
export const STANDBY_MAX_AGE_MS = 60 * 60_000;

/** No child is started for this long after host pressure took one, a start failed or a new one died or went stale. */
export const STANDBY_PAUSE_MS = 10 * 60_000;

/** A child that dies, or whose files change, sooner than this after it became ready counts as a failed start. */
export const STANDBY_SETTLE_MS = 60_000;

/** Everything a new conversation's child starts from, the conversation's own directory and callbacks aside. */
export interface StandbyRecipe {
	options: Pick<
		RpcOmpDriverOptions,
		| "ompExecutable"
		| "cwd"
		| "provider"
		| "model"
		| "thinking"
		| "baseOverlayConfig"
		| "overlayConfig"
		| "env"
		| "baseEnv"
		| "spawn"
		| "onExtensionError"
	>;
	/** The child's dialogs reach the owner (`answerDialog` of the driver). */
	dialogs: boolean;
	systemPrompt: string;
	/** The day omp prints in its prompt: one started yesterday says yesterday. */
	day: string;
}

interface Slot {
	readonly key: Key;
	client?: OmpRpcClient;
	/** When it became ready; `undefined` while it starts. */
	readyAt?: number;
}

/** More files (or folders) than this under one part are not compared: the walk runs on the daemon's own thread. */
const TREE_MAX = 2_000;

/** A part whose state cannot be told: a child is neither handed over nor kept on it. */
class Incomparable extends Error {
	/** The part's name, set where it is known. */
	part = "cwd";
	constructor(readonly reason: "limit" | "unreadable") {
		super(reason);
	}
}

/** What `read` returns, `undefined` when nothing is there; any other failure is not "nothing". */
function present<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw new Incomparable("unreadable");
	}
}

/** `fileStamp`, except that a file which is there but cannot be read is not taken for an absent one. */
function stamp(path: string | undefined): string {
	const stats = path ? present(() => statSync(path, { throwIfNoEntry: false })) : undefined;
	return stats === undefined ? "" : `${stats.ino}:${stats.mtimeMs}:${stats.size}`;
}

/** `dir`'s stamp and, per entry, its name and the stamp of `<entry>/<leaf>`: a changed file inside changes it. */
function listingStamp(dir: string, leaf = ""): string {
	const own = stamp(dir);
	const entries = own === "" ? undefined : present(() => readdirSync(dir));
	if (entries === undefined) return "";
	if (entries.length > TREE_MAX) throw new Incomparable("limit");
	return [own, ...entries.sort().map((name) => `${name} ${stamp(join(dir, name, leaf))}`)].join("\n");
}

/**
 * Every file under `starts` (packages, extensions: files or folders), down to the last folder: a file an entry file
 * imports is as old in a running child as the entry itself. Left out below a start are `node_modules`, `.git` and
 * folders with a `.git` of their own (submodules). Links are followed and where they lead is part of the value, so a
 * link moved to an equal file still differs; one leading back to a folder it was reached through ends there.
 */
function treeStamp(starts: readonly string[]): string {
	/** Names in the order read; an empty line ends a folder, so a file moved out of one differs. */
	let out = "";
	/** Of every file in `out`: inode, mtime and size. Hashed as numbers: printing them took a quarter of the walk. */
	const stamps: number[] = [];
	const started = new Set<string>();
	let files = 0;
	let folders = 0;
	const file = (name: string, path: string): void => {
		if (++files > TREE_MAX) throw new Incomparable("limit");
		out += `${name}\n`;
		const stats = present(() => statSync(path, { throwIfNoEntry: false }));
		stamps.push(stats?.ino ?? 0, stats?.mtimeMs ?? 0, stats?.size ?? 0);
	};
	const walk = (dir: string, above: readonly string[], start: boolean): void => {
		if (++folders > TREE_MAX) throw new Incomparable("limit");
		const entries = present(() => readdirSync(dir, { withFileTypes: true })) ?? [];
		if (!start && entries.some((entry) => entry.name === ".git")) return;
		out += `${dir}\n`;
		const path = [...above, dir];
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			const at = `${dir}/${entry.name}`;
			if (entry.isDirectory()) walk(at, path, false);
			else if (entry.isFile()) file(entry.name, at);
			else follow(at, path);
		}
		out += "\n";
	};
	const follow = (at: string, above: readonly string[]): void => {
		const real = present(() => realpathSync.native(at));
		out += `${at} > ${real}\n`;
		if (real === undefined || above.includes(real)) return;
		if (above.length === 0) {
			if (started.has(real)) return; // a plugin is often both linked and installed
			started.add(real);
		}
		if (present(() => statSync(real))?.isDirectory() === true) walk(real, above, true);
		else file(real, real);
	};
	for (const start of starts) follow(start, []);
	return createHash("sha256").update(out).update(new Float64Array(stamps)).digest("hex");
}

/** What is in `dir`, each on its own: one that is a repository itself (`.git`) is still walked. */
function childrenOf(dir: string): string[] {
	return (present(() => readdirSync(dir)) ?? [])
		.sort()
		.filter((name) => name !== "node_modules" && name !== ".git")
		.map((name) => join(dir, name));
}

/** The packages installed or linked in `modules`, scoped ones too. */
const packagesOf = (modules: string): string[] =>
	childrenOf(modules).flatMap((path) => (basename(path).startsWith("@") ? childrenOf(path) : [path]));

/** `path` parsed (JSON is YAML too); `undefined` when absent or malformed, which omp skips as well. */
function parsed(path: string | undefined): unknown {
	const text = path ? present(() => readFileSync(path, "utf8")) : undefined;
	try {
		return text === undefined ? undefined : Bun.YAML.parse(text);
	} catch {
		return undefined;
	}
}

const field = (value: unknown, name: string): unknown =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;

const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];

/** One part of the key: the name a log line gives it, and how its value is read. */
type Input = readonly [name: string, value: () => string];

/** The packages under the plugin root `root` and what lists them. */
function* pluginInputs(name: string, root: string): Generator<Input> {
	const registry = join(root, "installed_plugins.json");
	yield [`${name}/installed_plugins.json`, () => stamp(registry)];
	for (const file of ["omp-plugins.lock.json", "package.json"])
		yield [`${name}/${file}`, () => stamp(join(root, file))];
	yield [
		name,
		() => {
			const installs = Object.values(field(parsed(registry), "plugins") ?? {}).flat();
			const paths = strings(installs.map((install) => field(install, "installPath")));
			return treeStamp([...packagesOf(join(root, "node_modules")), ...paths]);
		},
	];
}

/** Under both the profile's `agent/` and `<cwd>/.omp`: code omp loads, with whatever that imports. */
const CODE_DIRS = ["extensions", "hooks", "tools"];

/**
 * What omp reads at start and not again when a session opens (each tried against omp 19.8.8): code, agents, skills
 * (`SKILL.md` only: the rest is read when used), MCP servers, `.env`, settings and the paths they name, plugins; of
 * the working directory's parents also skills, agents and plugins. Not here, for `open_session` reads them: rules,
 * model instructions, `PERSONALITY.md` and commands.
 */
function* startInputs({ options, dialogs, systemPrompt, day }: StandbyRecipe): Generator<Input> {
	const env = buildChildEnv(options.env, options.baseEnv);
	const realCwd = present(() => realpathSync.native(options.cwd)) ?? resolve(options.cwd);
	yield ["omp", () => JSON.stringify(ompFileIdentity(options.ompExecutable) ?? null)];
	yield [
		"args",
		() => JSON.stringify([options.ompExecutable, ...buildRpcArgs({ ...options, sessionDir: "" }, dialogs)]),
	];
	yield ["prompt", () => systemPrompt];
	yield ["cwd", () => `${resolve(options.cwd)} ${realCwd}`];
	yield ["env", () => JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)))];
	yield ["day", () => day];
	yield ["baseOverlay", () => stamp(options.baseOverlayConfig)];
	yield ["overlay", () => stamp(options.overlayConfig)];

	const files = function* (name: string, dir: string, paths: readonly string[]): Generator<Input> {
		for (const path of paths) yield [`${name}${path}`, () => stamp(join(dir, path))];
	};
	const skills = function* (name: string, dir: string, paths: readonly string[]): Generator<Input> {
		for (const path of paths) yield [`${name}${path}`, () => listingStamp(join(dir, path), "SKILL.md")];
	};
	const code = function* (name: string, dir: string): Generator<Input> {
		for (const path of CODE_DIRS) yield [`${name}${path}`, () => treeStamp(childrenOf(join(dir, path)))];
	};

	const agentDir = ompAgentDir((name) => env[name]);
	const home = env.HOME ?? "";
	// omp keeps these beside `agent/` only while that is the default one (`PI_CODING_AGENT_DIR` names another).
	const profile = env.OMP_PROFILE ? ["profiles", env.OMP_PROFILE] : [];
	const root = join(home, ".omp", ...profile);
	const settings = ["config.yml", "config.yaml", "settings.json"];
	yield* files("", agentDir, [...settings, "models.yml", "mcp.json", ".mcp.json", ".env", "secret-placeholder.key"]);
	yield* files("", agentDir, ["skills.lock.json"]);
	yield* files("", root, ["marketplaces.json"]);
	yield ["../.env", () => stamp(join(root, ".env"))];
	yield* pluginInputs("plugins", join(root, "plugins"));
	if (env.XDG_DATA_HOME) {
		const data = join(env.XDG_DATA_HOME, "omp", ...profile); // in place of `root` where it exists
		yield* files("xdg/", data, ["marketplaces.json"]);
		yield* pluginInputs("xdg/plugins", join(data, "plugins"));
	}
	yield* skills("", agentDir, ["skills", "managed-skills"]);
	yield* code("", agentDir);
	yield ["agents", () => listingStamp(join(agentDir, "agents"))];

	yield* files("home/", home, [".env"]);
	yield* skills("home/", home, [".agents/skills", ".agent/skills"]);

	const { cwd } = options;
	yield* files("cwd/", cwd, ["AGENTS.md", "CLAUDE.md", ".env", "mcp.json", ".mcp.json"]);
	yield* files("cwd/", cwd, [".claude/mcp.json", ".claude/.mcp.json", ".codex/config.toml"]);
	yield* files("cwd/", cwd, ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"]);
	yield ["cwd/.omp", () => listingStamp(join(cwd, ".omp"))];
	yield* code("cwd/.omp/", join(cwd, ".omp"));
	yield* skills("cwd/", cwd, [".codex/skills", ".opencode/skills"]);
	// omp looks from the resolved directory up to the home directory, whose own files are the ones above.
	const top = present(() => realpathSync.native(home));
	for (let at = realCwd, name = "cwd/"; ; at = dirname(at), name += "../") {
		yield* skills(name, at, [".omp/skills", ".agents/skills", ".agent/skills", ".claude/skills"]);
		yield* files(name, at, [".omp/skills.lock.json"]);
		yield [`${name}.omp/agents`, () => listingStamp(join(at, ".omp/agents"))];
		yield* pluginInputs(`${name}.omp/plugins`, join(at, ".omp/plugins"));
		if (at === top || dirname(at) === top || dirname(at) === at) break;
	}

	const configs = [
		options.baseOverlayConfig,
		options.overlayConfig,
		...settings.map((file) => join(agentDir, file)),
		...settings.map((file) => join(cwd, ".omp", file)),
	];
	let named: { extensions: string[]; skills: string[] } | undefined;
	const configured = () => {
		if (named !== undefined) return named;
		const all = configs.map(parsed);
		const paths = (value: (config: unknown) => unknown) =>
			[...new Set(all.flatMap((config) => strings(value(config))))].map((path) =>
				path.startsWith("~") ? join(home, path.slice(1)) : resolve(cwd, path),
			);
		named = {
			extensions: paths((config) => field(config, "extensions")),
			skills: paths((config) => field(field(config, "skills"), "customDirectories")),
		};
		return named;
	};
	yield [
		"config:extensions",
		// One named by its file imports from beside it; a folder is an extension or holds several.
		() =>
			treeStamp(
				configured().extensions.flatMap((path) =>
					present(() => statSync(path, { throwIfNoEntry: false }))?.isFile() === true
						? dirname(path)
						: childrenOf(path),
				),
			),
	];
	yield [
		"config:skills",
		() =>
			configured()
				.skills.map((path) => listingStamp(path, "SKILL.md"))
				.join("\n"),
	];
}

type Key = ReadonlyMap<string, string>;

/** Digests only: the prompt and the environment are not kept, and a log line can name a part but not show it. */
function keyOf(recipe: StandbyRecipe): Key | Incomparable {
	const key = new Map<string, string>();
	let part: string | undefined;
	try {
		for (const [name, value] of startInputs(recipe)) {
			part = name;
			key.set(name, createHash("sha256").update(value()).digest("hex"));
		}
	} catch (error) {
		if (!(error instanceof Incomparable)) throw error;
		error.part = part ?? error.part;
		return error;
	}
	return key;
}

/** The parts that are not files: they differ because another child is asked for. */
const ASKED_PARTS: ReadonlySet<string> = new Set(["args", "prompt", "cwd", "env", "day"]);

/** The first part that differs, one only the other key has included (a parent directory more). */
const differingPart = (a: Key, b: Key): string | undefined =>
	[...a.keys(), ...b.keys()].find((name) => a.get(name) !== b.get(name));

/**
 * Holds at most one such child. `claim` is synchronous and gives it away only when a child started now would read
 * exactly the same inputs; every other answer means "start your own". A child given away belongs to its new owner:
 * only its directory under `root` stays ours, removed when the process exits.
 */
export class OmpStandby {
	readonly root: string;
	readonly #log: Logger;
	readonly #now: () => number;
	#slot: Slot | undefined;
	/** Starts and stops still running (they never reject): nothing new is spawned, and `stop()` returns, after them. */
	readonly #work = new Set<Promise<void>>();
	#pausedUntil = Number.NEGATIVE_INFINITY;
	#held = false;
	#closed = false;
	/** The part last reported as not comparable: said once, not on every sweep. */
	#incomparable = "";

	/** Empties `root`: what is there belonged to a daemon that is gone. `now` is monotonic. */
	constructor(root: string, log: Logger, now: () => number = () => performance.now()) {
		this.root = root;
		this.#log = log;
		this.#now = now;
		rmSync(root, { recursive: true, force: true });
		mkdirSync(root, { recursive: true, mode: 0o700 });
	}

	/**
	 * Has a child for the recipe started in the background, replacing one that no longer fits; no recipe ends it. The
	 * recipe is only asked for when a child may be started.
	 */
	prepare(recipeOf: () => StandbyRecipe | undefined): void {
		if (this.#held || this.#closed || this.#now() < this.#pausedUntil) return;
		const recipe = recipeOf();
		if (recipe === undefined) {
			this.#drop("unused");
			return;
		}
		const key = keyOf(recipe);
		if (key instanceof Incomparable) {
			if (this.#isNews(key)) this.#log.warn("standby_failed", { reason: key.reason, key: key.part });
			this.#drop(key.reason);
			return;
		}
		this.#incomparable = "";
		const slot = this.#slot;
		if (slot !== undefined) {
			const part = differingPart(key, slot.key);
			const stale = this.#staleness(slot) ?? (part === undefined ? undefined : "key");
			if (stale === undefined) return;
			this.#drop(stale);
			// Files that change under a child this new are likely its own doing: the next one would not last either.
			if (stale === "key" && part !== undefined && !ASKED_PARTS.has(part) && !this.#settled(slot)) {
				this.#pause({ reason: stale, key: part });
				return;
			}
		}
		const next: Slot = { key };
		this.#slot = next;
		this.#track(this.#start(next, recipe, [...this.#work]));
	}

	/** The ready child for `recipe`, now the caller's; `undefined` (never waiting for one) when there is none that fits. */
	claim(recipe: StandbyRecipe): OmpRpcClient | undefined {
		const slot = this.#slot;
		if (slot?.client === undefined || slot.readyAt === undefined) {
			this.#log.info("standby_missed", { reason: slot === undefined ? "empty" : "not_ready" });
			return undefined;
		}
		const stale = this.#staleness(slot);
		const missed = stale === undefined ? this.#mismatch(slot, recipe) : { reason: stale };
		if (missed !== undefined) {
			this.#log.info("standby_missed", missed);
			this.#drop(missed.reason);
			return undefined;
		}
		this.#slot = undefined;
		this.#log.info("standby_claimed", { ageMs: Math.round(this.#now() - slot.readyAt) });
		return slot.client;
	}

	/** Ends the child, one still starting included; resolves once no process of ours is left. */
	async stop(reason: string): Promise<void> {
		this.#drop(reason);
		await Promise.all(this.#work);
	}

	/** Gives the host its session slot and memory back for a while; true when there was a child to end. */
	async release(): Promise<boolean> {
		if (this.#slot === undefined && this.#work.size === 0) return false;
		this.#pausedUntil = this.#now() + STANDBY_PAUSE_MS;
		await this.stop("pressure");
		return true;
	}

	/** A draining daemon takes no new conversation: ends the child and starts none until `hold(false)`. */
	hold(on: boolean): void {
		this.#held = on;
		if (on) this.#drop("drain");
	}

	/** The daemon is stopping: `stop()`, and no child is started afterwards. */
	close(): Promise<void> {
		this.#closed = true;
		return this.stop("shutdown");
	}

	#staleness(slot: Slot): "dead" | "age" | undefined {
		if (slot.client?.exitError !== undefined) return "dead";
		return slot.readyAt !== undefined && this.#now() - slot.readyAt > STANDBY_MAX_AGE_MS ? "age" : undefined;
	}

	#settled({ readyAt }: Slot): boolean {
		return readyAt !== undefined && this.#now() - readyAt >= STANDBY_SETTLE_MS;
	}

	/** Why `slot` does not fit `recipe`, and the part to name. */
	#mismatch(slot: Slot, recipe: StandbyRecipe): { reason: string; key: string } | undefined {
		const key = keyOf(recipe);
		if (key instanceof Incomparable) {
			this.#isNews(key); // told by this miss
			return { reason: key.reason, key: key.part };
		}
		const part = differingPart(key, slot.key);
		return part === undefined ? undefined : { reason: "key", key: part };
	}

	#isNews({ reason, part }: Incomparable): boolean {
		const last = this.#incomparable;
		this.#incomparable = `${reason} ${part}`;
		return this.#incomparable !== last;
	}

	#track(work: Promise<void>): void {
		const tracked = work.finally(() => this.#work.delete(tracked));
		this.#work.add(tracked);
	}

	#drop(reason: string): void {
		const slot = this.#slot;
		if (slot === undefined) return;
		this.#slot = undefined;
		this.#log.info("standby_stopped", { reason });
		if (slot.client !== undefined) this.#track(this.#end(slot.client));
	}

	async #end(client: OmpRpcClient): Promise<void> {
		await client.stop().catch((error: unknown) => {
			this.#log.warn("standby_stop_failed", { error: errorText(error) });
		});
	}

	async #start(slot: Slot, { options, dialogs, systemPrompt }: StandbyRecipe, earlier: Promise<void>[]): Promise<void> {
		const askedAt = this.#now();
		await Promise.all(earlier);
		if (this.#slot !== slot) return;
		const dir = join(this.root, randomUUID());
		const removeDir = () => rmSync(dir, { recursive: true, force: true });
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			mkdirSync(resolve(options.cwd), { recursive: true });
			const promptFile = writeSystemPromptFile(dir, systemPrompt);
			const client = new OmpRpcClient({
				executable: options.ompExecutable,
				args: buildRpcArgs({ ...options, sessionDir: dir, extraArgs: systemPromptArgs(promptFile) }, dialogs),
				cwd: options.cwd,
				env: buildChildEnv(options.env, options.baseEnv),
				...(options.spawn === undefined ? {} : { spawn: options.spawn }),
			});
			slot.client = client;
			// Before `start()`: what the child's extensions report while it warms must not be lost.
			client.observe({ onExtensionError: options.onExtensionError });
			client.onExit(() => {
				removeDir(); // whoever owns the process by then
				// Ended by us or handed over, it is no longer in the slot; still starting, the catch below judges it.
				if (this.#slot !== slot || slot.readyAt === undefined) return;
				if (!this.#settled(slot)) this.#pause({ error: errorText(client.exitError) });
			});
			await client.start();
			if (this.#slot !== slot) return; // dropped meanwhile: that stop is tracked on its own
			if (client.exitError !== undefined) throw client.exitError; // gone before this line ran
			slot.readyAt = this.#now();
			this.#log.info("standby_ready", { ms: Math.round(slot.readyAt - askedAt) });
		} catch (error) {
			removeDir();
			if (this.#slot !== slot) return; // ended on purpose while it started
			this.#slot = undefined;
			this.#pause({ error: errorText(error) });
		}
	}

	/** Starts none for a while, saying why. */
	#pause(why: Record<string, string>): void {
		this.#pausedUntil = this.#now() + STANDBY_PAUSE_MS;
		this.#log.warn("standby_failed", why);
	}
}
