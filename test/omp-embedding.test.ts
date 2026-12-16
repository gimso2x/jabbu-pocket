import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EmbeddingDeps, ompEmbeddingCommand } from "../src/cli/omp-embedding";
import { backfillDb, embeddingCounts, embedTexts, mnemopiDbs } from "../src/cli/omp-embedding-backfill";
import { ensureModel, LOCAL_IMAGE, startLocalServer } from "../src/cli/omp-embedding-local";
import type { RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const MODEL = "harrier-test";
const KEY = "TEST-embed-key-0";

/** The mnemopi tables the backfill reads and writes (columns it touches, as mnemopi creates them). */
function bank(path: string): Database {
	mkdirSync(join(path, ".."), { recursive: true });
	const db = new Database(path, { create: true, strict: true });
	db.run(
		"CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT NOT NULL, embed_text TEXT, superseded_by TEXT)",
	);
	db.run(
		"CREATE TABLE episodic_memory (id TEXT PRIMARY KEY, content TEXT NOT NULL, superseded_by TEXT, binary_vector BLOB)",
	);
	db.run(
		"CREATE TABLE memory_embeddings (memory_id TEXT PRIMARY KEY, embedding_json TEXT NOT NULL, model TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
	);
	return db;
}

const embeddingsOf = (db: Database) =>
	db.query("SELECT memory_id AS id, model FROM memory_embeddings ORDER BY memory_id").all() as {
		id: string;
		model: string;
	}[];

/**
 * A fake OpenAI-compatible server: one 3-number vector per input (its length), 401 without the key, 400 for any input
 * over `maxChars`, 500 for a batch holding a text that contains `poison`. `onRequest` runs before it answers.
 */
function fakeServer(opts: { maxChars?: number; poison?: string; onRequest?: (input: string[]) => void } = {}) {
	const seen: string[][] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			if (req.headers.get("authorization") !== `Bearer ${KEY}`) return new Response("bad key", { status: 401 });
			const body = (await req.json()) as { model: string; input: string[] };
			seen.push(body.input);
			opts.onRequest?.(body.input);
			if (opts.poison !== undefined && body.input.some((t) => t.includes(opts.poison ?? "")))
				return new Response("boom", { status: 500 });
			if (body.input.some((t) => t.length > (opts.maxChars ?? Number.POSITIVE_INFINITY)))
				return new Response("input too large", { status: 400 });
			return Response.json({
				data: body.input.map((t, index) => ({ index, embedding: [t.length, 1, 0.5] })),
			});
		},
	});
	afterAll(() => server.stop(true));
	return { url: `http://127.0.0.1:${server.port}/v1`, seen };
}

const quiet = { fetch: (i: string, n: RequestInit) => fetch(i, n), out: () => {} };

describe("embedTexts", () => {
	test("sends the bearer key and returns vectors in input order", async () => {
		const s = fakeServer();
		expect(await embedTexts({ url: s.url, model: MODEL, key: KEY }, ["ab", "abcd"], quiet.fetch)).toEqual([
			[2, 1, 0.5],
			[4, 1, 0.5],
		]);
	});

	test("an http error and a short answer come back as reasons", async () => {
		const s = fakeServer();
		expect(await embedTexts({ url: s.url, model: MODEL, key: "wrong" }, ["a"], quiet.fetch)).toBe("http 401: bad key");
		const short = async () => Response.json({ data: [{ index: 0, embedding: [1] }] });
		expect(await embedTexts({ url: s.url, model: MODEL }, ["a", "b"], short)).toContain("one embedding per input");
	});
});

describe("backfillDb", () => {
	test("embeds live memories, replaces old-model vectors in place, then resets the old model's leftovers", async () => {
		const path = join(tempDir("emb-bf-"), "mnemopi.db");
		const db = bank(path);
		db.run("INSERT INTO working_memory VALUES ('w1', 'one', NULL, NULL), ('w2', 'long content', 'short', NULL)");
		db.run("INSERT INTO working_memory VALUES ('dead', 'gone', NULL, 'w1'), ('blank', '   ', NULL, NULL)");
		db.run("INSERT INTO episodic_memory VALUES ('e1', 'episode', NULL, x'01')");
		db.run(`INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES
			('w1', '[9]', 'old-model'), ('dead', '[9]', 'old-model'), ('e1', '[7]', '${MODEL}')`);
		db.close();
		const s = fakeServer();
		const r = await backfillDb(path, { url: s.url, model: MODEL, key: KEY }, quiet);
		expect(r).toEqual({ db: path, pending: 2, embedded: 2, failed: 0, staleRemoved: 1 });
		// `embed_text` is what mnemopi embeds for a working memory; the episode already had a current vector.
		expect(s.seen.flat().sort()).toEqual(["one", "short"]);
		const after = new Database(path, { readonly: true });
		expect(embeddingsOf(after)).toEqual([
			{ id: "e1", model: MODEL },
			{ id: "w1", model: MODEL },
			{ id: "w2", model: MODEL },
		]);
		const w1 = after.query("SELECT embedding_json FROM memory_embeddings WHERE memory_id = 'w1'").get() as {
			embedding_json: string;
		};
		expect(JSON.parse(w1.embedding_json)).toEqual([3, 1, 0.5]);
		expect(after.query("SELECT binary_vector FROM episodic_memory").get()).toEqual({ binary_vector: null });
		after.close();
		expect(embeddingCounts(path, MODEL)).toEqual({ live: 4, current: 3, other: {} });
	});

	test("a text the server refuses at full length is retried cut shorter, alone", async () => {
		const path = join(tempDir("emb-cut-"), "mnemopi.db");
		const db = bank(path);
		db.run("INSERT INTO working_memory VALUES ('big', ?, NULL, NULL), ('small', 'tiny', NULL, NULL)", [
			"x".repeat(5000),
		]);
		db.close();
		const s = fakeServer({ maxChars: 2000 });
		const r = await backfillDb(path, { url: s.url, model: MODEL, key: KEY }, quiet);
		expect(r.failed).toBe(0);
		expect(r.embedded).toBe(2);
		expect(s.seen.map((input) => input.map((t) => t.length))).toEqual([[5000, 4], [5000], [2000], [4]]);
	});

	test("a failure keeps the old model's vectors and the rerun completes the pass", async () => {
		const path = join(tempDir("emb-fail-"), "mnemopi.db");
		const db = bank(path);
		db.run("INSERT INTO working_memory VALUES ('ok', 'fine', NULL, NULL), ('bad', 'poison pill', NULL, NULL)");
		db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES ('bad', '[1]', 'old-model')");
		db.close();
		const lines: string[] = [];
		const broken = fakeServer({ poison: "poison" });
		const first = await backfillDb(
			path,
			{ url: broken.url, model: MODEL, key: KEY },
			{ ...quiet, out: (l) => lines.push(l) },
		);
		expect(first).toMatchObject({ pending: 2, embedded: 1, failed: 1, staleRemoved: 0 });
		expect(lines.some((l) => l.startsWith("backfill failed id=bad reason=http 500"))).toBe(true);
		expect(embeddingsOf(new Database(path, { readonly: true }))).toEqual([
			{ id: "bad", model: "old-model" },
			{ id: "ok", model: MODEL },
		]);
		const fixed = fakeServer();
		const second = await backfillDb(path, { url: fixed.url, model: MODEL, key: KEY }, quiet);
		expect(second).toMatchObject({ pending: 1, embedded: 1, failed: 0 });
		expect(fixed.seen).toEqual([["poison pill"]]);
		expect(embeddingCounts(path, MODEL)).toEqual({ live: 2, current: 2, other: {} });
	});

	test("a memory edited while its vector was in flight keeps no vector for the old text", async () => {
		const path = join(tempDir("emb-race-"), "mnemopi.db");
		bank(path).run("INSERT INTO working_memory VALUES ('w', 'before', NULL, NULL)");
		const s = fakeServer({
			onRequest: () => {
				const writer = new Database(path);
				writer.run("UPDATE working_memory SET content = 'after' WHERE id = 'w'");
				writer.close();
			},
		});
		const r = await backfillDb(path, { url: s.url, model: MODEL, key: KEY }, quiet);
		expect(r.failed).toBe(0);
		expect(embeddingsOf(new Database(path, { readonly: true }))).toEqual([]);
	});

	test("a file without the mnemopi tables is left alone", async () => {
		const path = join(tempDir("emb-other-"), "mnemopi.db");
		new Database(path, { create: true }).run("CREATE TABLE t (x)");
		const r = await backfillDb(path, { url: "http://127.0.0.1:9/v1", model: MODEL }, quiet);
		expect(r.note).toBe("not a mnemopi bank");
		expect(embeddingCounts(path, MODEL)).toBeUndefined();
	});

	test("mnemopiDbs lists the main db first, then the banks by name", () => {
		const root = tempDir("emb-dbs-");
		for (const p of ["mnemopi.db", "banks/b/mnemopi.db", "banks/a/mnemopi.db"]) {
			mkdirSync(join(root, p, ".."), { recursive: true });
			writeFileSync(join(root, p), "");
		}
		mkdirSync(join(root, "banks", "empty"));
		expect(mnemopiDbs(join(root, "mnemopi.db"))).toEqual([
			join(root, "mnemopi.db"),
			join(root, "banks/a/mnemopi.db"),
			join(root, "banks/b/mnemopi.db"),
		]);
	});
});

describe("ensureModel", () => {
	const bytes = new TextEncoder().encode("gguf bytes");
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const serve = async () => new Response(bytes);

	test("downloads, checks the hash and keeps no partial file on a mismatch", async () => {
		const dir = tempDir("emb-model-");
		const path = join(dir, "m.gguf");
		const bad = await ensureModel(path, { url: "http://x/m", sha256: "0".repeat(64) }, { fetch: serve, out: () => {} });
		expect(bad).toContain("sha256");
		expect(readdirSync(dir)).toEqual([]);
		expect(await ensureModel(path, { url: "http://x/m", sha256 }, { fetch: serve, out: () => {} })).toBeUndefined();
		expect(readFileSync(path, "utf8")).toBe("gguf bytes");
		const refuse = async (): Promise<Response> => {
			throw new Error("must not download again");
		};
		expect(await ensureModel(path, { url: "http://x/m", sha256 }, { fetch: refuse, out: () => {} })).toBeUndefined();
	});
});

type Call = { cmd: string[]; opts: RunProcessOptions };
const ok = (stdout = ""): RunProcessResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const failed = (stderr: string): RunProcessResult => ({ code: 1, stdout: "", stderr, timedOut: false });

describe("startLocalServer", () => {
	const bytes = new TextEncoder().encode("gguf");
	const model = { url: "http://x/m", sha256: createHash("sha256").update(bytes).digest("hex") };

	function local(answers: (cmd: string[]) => RunProcessResult, healthyAfter = 2) {
		const home = tempDir("emb-local-");
		const calls: Call[] = [];
		let healthChecks = 0;
		const deps = {
			env: { HOME: home, PATH: "/usr/bin" },
			run: async (cmd: string[], opts: RunProcessOptions) => {
				calls.push({ cmd, opts });
				return answers(cmd);
			},
			fetch: async (input: string) => {
				if (input.endsWith("/health")) return new Response("", { status: ++healthChecks >= healthyAfter ? 200 : 503 });
				return new Response(bytes);
			},
			sleep: async () => {},
			out: () => {},
			docker: "/usr/bin/docker",
			model,
		};
		return { home, calls, deps, health: () => healthChecks };
	}

	test("pulls the pinned image and runs it on loopback with the key file, then waits for health", async () => {
		const l = local((cmd) => (cmd[1] === "inspect" ? failed("No such object") : ok()));
		const r = await startLocalServer(l.deps, 18318);
		const dir = join(l.home, ".local/share/jabbu-pocket/embedding");
		const key = readFileSync(join(dir, "secrets/api-key"), "utf8");
		expect(r).toEqual({ url: "http://127.0.0.1:18318/v1", key });
		expect(statSync(join(dir, "secrets/api-key")).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
		const run = l.calls.find((c) => c.cmd[1] === "run")?.cmd ?? [];
		expect(run).toContain("127.0.0.1:18318:8080");
		expect(run).toContain(LOCAL_IMAGE);
		expect(run.join(" ")).toContain("--restart unless-stopped");
		expect(run.join(" ")).toContain(`${dir}/secrets:/secrets:ro`);
		expect(run.join(" ")).toContain("--api-key-file /secrets/api-key");
		expect(l.calls.map((c) => c.cmd[1])).toEqual(["info", "inspect", "pull", "run"]);
		expect(l.health()).toBe(2);
		// A second setup reuses the key and the running container.
		const again = local((cmd) => (cmd[1] === "port" ? ok("127.0.0.1:18318\n") : ok("running\n")));
		again.deps.env.HOME = l.home;
		expect(await startLocalServer(again.deps, 18318)).toEqual({ url: "http://127.0.0.1:18318/v1", key });
		expect(again.calls.map((c) => c.cmd[1])).toEqual(["info", "inspect", "port"]);
	});

	test("an existing container on another port, a missing docker and a dead daemon are reported", async () => {
		const other = local((cmd) => (cmd[1] === "port" ? ok("127.0.0.1:9999\n") : ok("running\n")));
		expect(await startLocalServer(other.deps, 18318)).toContain("already exists bound to 127.0.0.1:9999");
		const none = local(() => ok());
		expect(await startLocalServer({ ...none.deps, docker: undefined }, 18318)).toContain("docker not found");
		const dead = local(() => failed("Cannot connect to the Docker daemon"));
		expect(await startLocalServer(dead.deps, 18318)).toContain("docker daemon not reachable");
		expect(existsSync(join(dead.home, ".local"))).toBe(false);
	});
});

describe("ompEmbeddingCommand", () => {
	/** A fake omp: `config set/reset` update a map, `config list --json` and `get --json` read it back. */
	function fakeOmp(home: string, overlayUrl?: string) {
		const settings = new Map<string, string>();
		const calls: string[][] = [];
		const run = async (cmd: string[]): Promise<RunProcessResult> => {
			calls.push(cmd);
			const args = cmd.slice(1).filter((a, i, all) => a !== "--config" && all[i - 1] !== "--config");
			const [, action, key, value] = args;
			if (action === "set" && key !== undefined && value !== undefined) settings.set(key, value);
			if (action === "reset" && key !== undefined) settings.delete(key);
			if (action === "path") return ok(`${join(home, ".omp/agent")}\n`);
			if (action === "get") return ok(JSON.stringify({ key, value: settings.get(key ?? "") }));
			if (action === "list") {
				const list: Record<string, unknown> = {};
				for (const [k, v] of settings)
					list[k] = k === "mnemopi.embeddingApiKey" ? { redacted: true } : { value: v === "false" ? false : v };
				if (overlayUrl !== undefined) list["mnemopi.embeddingApiUrl"] = { value: overlayUrl };
				return ok(JSON.stringify(list));
			}
			return ok("✓ Set");
		};
		return { settings, calls, run };
	}

	function deps(home: string, run: EmbeddingDeps["run"], lines: string[]): EmbeddingDeps {
		return {
			env: { HOME: home, PATH: "/usr/bin" },
			run,
			fetch: (i, n) => fetch(i, n),
			sleep: async () => {},
			out: (l) => lines.push(l),
			which: (name) => (name === "omp" ? "/fake/omp" : undefined),
		};
	}

	test("setup --url writes the settings with omp config set, reads them back and backfills; the key is never printed", async () => {
		const home = tempDir("emb-cmd-");
		const keyFile = join(home, "key");
		writeFileSync(keyFile, `${KEY}\n`);
		const db = bank(join(home, ".omp/agent/memories/mnemopi/mnemopi.db"));
		db.run("INSERT INTO working_memory VALUES ('w', 'remember me', NULL, NULL)");
		db.close();
		const s = fakeServer();
		const omp = fakeOmp(home);
		const lines: string[] = [];
		const code = await ompEmbeddingCommand(
			["setup", "--url", s.url, "--model", MODEL, "--key-file", keyFile],
			deps(home, omp.run, lines),
		);
		expect(code).toBe(0);
		expect(Object.fromEntries(omp.settings)).toEqual({
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": "false",
			"mnemopi.embeddingModel": MODEL,
			"mnemopi.embeddingApiUrl": s.url,
			"mnemopi.embeddingApiKey": KEY,
		});
		expect(lines.join("\n")).not.toContain(KEY);
		expect(lines).toContain(
			`omp_config set config=${join(home, ".omp/agent/config.yml")} model=${MODEL} url=${s.url} key=set`,
		);
		expect(lines.some((l) => l.includes("pending=1 embedded=1 failed=0"))).toBe(true);
		lines.length = 0;
		expect(await ompEmbeddingCommand(["status"], deps(home, omp.run, lines))).toBe(0);
		expect(lines.some((l) => l.endsWith("live=1 embedded=1"))).toBe(true);
	});

	test("a value the overlay hides is reported, not trusted", async () => {
		const home = tempDir("emb-overlay-");
		const s = fakeServer();
		const omp = fakeOmp(home, "http://elsewhere/v1");
		const keyFile = join(home, "key");
		writeFileSync(keyFile, KEY);
		const lines: string[] = [];
		const args = ["setup", "--url", s.url, "--model", MODEL, "--key-file", keyFile, "--no-backfill"];
		expect(await ompEmbeddingCommand(args, deps(home, omp.run, lines))).toBe(1);
		expect(lines.at(-1)).toContain("omp reads other values for mnemopi.embeddingApiUrl");
	});

	test("usage errors exit 2 before touching omp", async () => {
		const home = tempDir("emb-usage-");
		const omp = fakeOmp(home);
		for (const args of [
			[],
			["nope"],
			["setup"],
			["setup", "--local", "--url", "http://h/v1"],
			["setup", "--url", "ftp://h"],
			["setup", "--url", "http://h/v1", "--port", "1"],
			["setup", "--local", "--port", "70000"],
			["setup", "--local", "--model", "m"],
			["status", "--local"],
			["backfill", "extra"],
		])
			expect(await ompEmbeddingCommand(args, deps(home, omp.run, []))).toBe(2);
		expect(omp.calls).toEqual([]);
	});

	test("backfill before setup says so", async () => {
		const home = tempDir("emb-unset-");
		const lines: string[] = [];
		expect(await ompEmbeddingCommand(["backfill"], deps(home, fakeOmp(home).run, lines))).toBe(1);
		expect(lines.at(-1)).toContain("run `omp embedding setup` first");
	});
});
