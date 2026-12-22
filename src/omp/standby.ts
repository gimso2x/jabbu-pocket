// One omp child started ahead of the next new conversation (`standbyOmp`), handed over ready and without a session.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ompFileIdentity } from "../core/idle-keep";
import type { Logger } from "../log";
import { buildChildEnv } from "./env";
import { OmpRpcClient } from "./rpc-client";
import { errorText } from "./rpc-frames";
import { buildRpcArgs, fileStamp, ompAgentDir, type RpcOmpDriverOptions, systemPromptArgs } from "./rpc-helpers";
import { writeSystemPromptFile } from "./system-prompt-file";

/** A ready child older than this is not handed over. */
export const STANDBY_MAX_AGE_MS = 60 * 60_000;

/** No child is started for this long after host pressure took one or a start failed. */
export const STANDBY_PAUSE_MS = 10 * 60_000;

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
	>;
	/** The child's dialogs reach the owner (`answerDialog` of the driver). */
	dialogs: boolean;
	systemPrompt: string;
	/** The day omp prints in its prompt: one started yesterday says yesterday. */
	day: string;
}

interface Slot {
	readonly key: ReadonlyMap<string, string>;
	client?: OmpRpcClient;
	/** When it became ready; `undefined` while it starts. */
	readyAt?: number;
}

/** `dir`'s stamp and, per entry, its name and the stamp of `<entry>/<leaf>`: a changed file inside changes it. */
function listingStamp(dir: string, leaf = ""): string {
	try {
		const entries = readdirSync(dir).sort();
		return [fileStamp(dir), ...entries.map((name) => `${name} ${fileStamp(join(dir, name, leaf))}`)].join("\n");
	} catch {
		return ""; // absent, as `fileStamp` says for a file
	}
}

/** What omp reads once at start, by the name a `standby_missed` line gives it. */
function* startInputs({ options, dialogs, systemPrompt, day }: StandbyRecipe): Generator<[string, string]> {
	const env = buildChildEnv(options.env, options.baseEnv);
	yield ["omp", JSON.stringify(ompFileIdentity(options.ompExecutable) ?? null)];
	yield ["args", JSON.stringify([options.ompExecutable, ...buildRpcArgs({ ...options, sessionDir: "" }, dialogs)])];
	yield ["prompt", systemPrompt];
	yield ["cwd", resolve(options.cwd)];
	yield ["env", JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)))];
	yield ["day", day];
	yield ["baseOverlay", fileStamp(options.baseOverlayConfig)];
	yield ["overlay", fileStamp(options.overlayConfig)];
	const agentDir = ompAgentDir((name) => env[name]);
	for (const file of ["config.yml", "models.yml", "mcp.json", ".env", "secret-placeholder.key"])
		yield [file, fileStamp(join(agentDir, file))];
	for (const file of ["plugins/installed_plugins.json", "plugins/omp-plugins.lock.json", "marketplaces.json"])
		yield [file, fileStamp(join(dirname(agentDir), file))];
	for (const dir of ["skills", "managed-skills"]) yield [dir, listingStamp(join(agentDir, dir), "SKILL.md")];
	yield ["extensions", listingStamp(join(agentDir, "extensions"))];
	for (const file of ["AGENTS.md", "CLAUDE.md"]) yield [`cwd/${file}`, fileStamp(join(options.cwd, file))];
	yield ["cwd/.omp", listingStamp(join(options.cwd, ".omp"))];
	yield ["cwd/.omp/skills", listingStamp(join(options.cwd, ".omp", "skills"), "SKILL.md")];
}

/** Digests only: the prompt and the environment are not kept, and a log line can name a part but not show it. */
const keyOf = (recipe: StandbyRecipe): ReadonlyMap<string, string> =>
	new Map(Array.from(startInputs(recipe), ([name, value]) => [name, createHash("sha256").update(value).digest("hex")]));

const differingPart = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): string | undefined =>
	[...a].find(([name, digest]) => b.get(name) !== digest)?.[0];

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
		const slot = this.#slot;
		if (slot !== undefined) {
			const stale = this.#staleness(slot) ?? (differingPart(key, slot.key) === undefined ? undefined : "key");
			if (stale === undefined) return;
			this.#drop(stale);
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
		const part = stale === undefined ? differingPart(keyOf(recipe), slot.key) : undefined;
		if (stale !== undefined || part !== undefined) {
			this.#log.info("standby_missed", { reason: stale ?? "key", ...(part === undefined ? {} : { key: part }) });
			this.#drop(stale ?? "key");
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
			client.onExit(removeDir); // whoever owns the process by then
			await client.start();
			if (this.#slot !== slot) return; // dropped meanwhile: that stop is tracked on its own
			slot.readyAt = this.#now();
			this.#log.info("standby_ready", { ms: Math.round(slot.readyAt - askedAt) });
		} catch (error) {
			removeDir();
			if (this.#slot !== slot) return; // ended on purpose while it started
			this.#slot = undefined;
			this.#pausedUntil = this.#now() + STANDBY_PAUSE_MS;
			this.#log.warn("standby_failed", { error: errorText(error) });
		}
	}
}
