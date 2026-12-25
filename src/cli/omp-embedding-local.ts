/**
 * `omp embedding setup --local`: the embedding server on this host — llama.cpp's server image in
 * docker, serving harrier-oss-v1-0.6b (Q8_0 GGUF) on loopback only, behind an API key kept in a 0600 file.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { buildScrubbedChildEnv } from "../omp/env";
import type { ProcessRunner } from "../omp/process-runner-types";
import { sha256File } from "../ops/backup-files";
import type { FetchLike } from "./omp-embedding-backfill";

/** The model the local server serves; its id is the server alias and the `mnemopi.embeddingModel` value. */
export const LOCAL_MODEL = {
	id: "harrier-oss-v1-0.6b",
	file: "harrier-oss-v1-0.6b-q8_0.gguf",
	url: "https://huggingface.co/calculatortamer/harrier-oss-v1-0.6b-Q8_0-GGUF/resolve/main/harrier-oss-v1-0.6b-q8_0.gguf",
	sha256: "3948d3b594931ba5c62479c09a2a0ad41c8008640d6280a79b346f0f18ef72e6",
} as const;
/** llama.cpp server, pinned by index digest (amd64 and arm64). */
export const LOCAL_IMAGE =
	"ghcr.io/ggml-org/llama.cpp:server@sha256:d7bc6cb6d0c55b20fa7e61fc2dc1398190b89e8911b9cac146fe2aee7a9efcbe";
export const LOCAL_CONTAINER = "jabbu-embed";
export const DEFAULT_LOCAL_PORT = 8318;
/**
 * Server flags. One slot (`-np 1`) with an 8192-token context and batch: mnemopi cuts each text at 8192 characters,
 * and the default four slots would split the context so a long memory is rejected.
 */
const SERVER_ARGS = [
	"--embeddings",
	"--pooling",
	"last",
	"--alias",
	LOCAL_MODEL.id,
	"--host",
	"0.0.0.0",
	"--port",
	"8080",
	"-c",
	"8192",
	"-b",
	"8192",
	"-ub",
	"8192",
	"-np",
	"1",
	"--api-key-file",
	"/secrets/api-key",
] as const;
/** The container's command line (model path, then the server flags): what a reused container must have been started with. */
export const serverCommand = (): string[] => ["-m", `/models/${LOCAL_MODEL.file}`, ...SERVER_ARGS];
const HEALTH_WAIT_S = 180;

export interface LocalDeps {
	env: Record<string, string | undefined>;
	run: ProcessRunner;
	fetch: FetchLike;
	sleep: (ms: number) => Promise<void>;
	out: (line: string) => void;
	/** `docker` on PATH (injected so a test host without docker can still exercise the flow). */
	docker: string | undefined;
	/** Where the model file comes from and its hash (`LOCAL_MODEL` outside tests). */
	model: { url: string; sha256: string };
}

/** `<XDG_DATA_HOME or ~/.local/share>/jabbu-pocket/embedding`: models and the API key, one server per host. */
export function embeddingDataDir(env: Record<string, string | undefined>): string {
	const data = env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : undefined;
	return join(data ?? join(env.HOME ?? "", ".local", "share"), "jabbu-pocket", "embedding");
}

/** The model file at `path`, downloaded and checked against `source.sha256` unless an identical copy is already there. */
export async function ensureModel(
	path: string,
	source: { url: string; sha256: string },
	deps: { fetch: FetchLike; out: (line: string) => void },
): Promise<string | undefined> {
	if (existsSync(path) && sha256File(path) === source.sha256) {
		deps.out(`model ok path=${path} (already downloaded)`);
		return undefined;
	}
	deps.out(`model download url=${source.url}`);
	const partial = `${path}.partial-${randomUUID()}`;
	try {
		const res = await deps.fetch(source.url, { signal: AbortSignal.timeout(60 * 60_000) });
		if (!res.ok || res.body === null) return `model download failed: http ${res.status}`;
		const hash = createHash("sha256");
		const writer = Bun.file(partial).writer();
		let bytes = 0;
		for await (const chunk of res.body) {
			hash.update(chunk);
			writer.write(chunk);
			bytes += chunk.byteLength;
		}
		await writer.end();
		const got = hash.digest("hex");
		if (got !== source.sha256) return `model download failed: sha256 ${got} != ${source.sha256} (${bytes} bytes)`;
		chmodSync(partial, 0o644);
		renameSync(partial, path); // atomic-ok: a streamed download, its hash checked before it takes the name
		deps.out(`model ok path=${path} bytes=${bytes} sha256=${got}`);
		return undefined;
	} catch (error) {
		return `model download failed: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		rmSync(partial, { force: true });
	}
}

/** The server's API key: the one in `<dir>/api-key` (tightened to 0600), else a new random one written there 0600. */
export function ensureApiKey(secretsDir: string): string {
	mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
	chmodSync(secretsDir, 0o700);
	const path = join(secretsDir, "api-key");
	const existing = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
	if (existing !== "") {
		chmodSync(path, 0o600);
		return existing;
	}
	const key = randomBytes(24).toString("hex");
	writeFileAtomic(path, key, PRIVATE_DURABLE);
	return key;
}

const tail = (text: string | undefined): string => (text ?? "").trim().split("\n").slice(-3).join(" | ");

interface Inspected {
	State?: { Status?: string };
	Config?: { Image?: string; Cmd?: string[] };
	HostConfig?: { PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[] | null> };
	Mounts?: { Source?: string; Destination?: string; RW?: boolean }[];
}

/** Why an existing `jabbu-embed` container is not the one this setup would create; undefined when it is. */
function reusableMismatch(c: Inspected, port: number, models: string, secrets: string): string | undefined {
	if (c.Config?.Image !== LOCAL_IMAGE) return `runs image ${c.Config?.Image ?? "?"}, not the pinned ${LOCAL_IMAGE}`;
	const bindings = Object.entries(c.HostConfig?.PortBindings ?? {}).flatMap(([container, hosts]) =>
		(hosts ?? []).map((h) => `${h.HostIp ?? ""}:${h.HostPort ?? ""}->${container}`),
	);
	if (bindings.length !== 1 || bindings[0] !== `127.0.0.1:${port}->8080/tcp`)
		return `is published as ${bindings.join(", ") || "no port"}, not only 127.0.0.1:${port} (pass --port to match)`;
	const mount = (dest: string) => c.Mounts?.find((m) => m.Destination === dest);
	if (mount("/models")?.Source !== models || mount("/models")?.RW !== false)
		return `does not mount ${models} read-only`;
	if (mount("/secrets")?.Source !== secrets || mount("/secrets")?.RW !== false)
		return `does not mount ${secrets} read-only`;
	if (JSON.stringify(c.Config?.Cmd) !== JSON.stringify(serverCommand())) return "was started with other server flags";
	return undefined;
}

/** Starts (or reuses) the `jabbu-embed` container on `127.0.0.1:<port>` and waits for its health endpoint. */
export async function startLocalServer(deps: LocalDeps, port: number): Promise<{ url: string; key: string } | string> {
	const { docker } = deps;
	if (docker === undefined)
		return "docker not found: install docker (and add this user to the docker group), or connect an existing server with --url";
	const dockerRun = async (args: string[], timeoutMs = 60_000) =>
		await deps.run([docker, ...args], { timeoutMs, env: buildScrubbedChildEnv({}, deps.env) });
	const info = await dockerRun(["info", "--format", "{{.ServerVersion}}"]);
	if (info.code !== 0)
		return `docker daemon not reachable (is it running, is this user in the docker group?): ${tail(info.stderr)}`;
	const dir = embeddingDataDir(deps.env);
	const models = join(dir, "models");
	mkdirSync(models, { recursive: true, mode: 0o755 });
	const modelError = await ensureModel(join(models, LOCAL_MODEL.file), deps.model, deps);
	if (modelError !== undefined) return modelError;
	const secrets = join(dir, "secrets");
	const key = ensureApiKey(secrets);
	const inspected = await dockerRun(["inspect", "--format", "{{json .}}", LOCAL_CONTAINER]);
	if (inspected.code === 0) {
		let container: Inspected = {};
		try {
			container = JSON.parse(inspected.stdout) as Inspected;
		} catch {
			// no JSON: reported below as a container that is not ours
		}
		const mismatch = reusableMismatch(container, port, models, secrets);
		if (mismatch !== undefined)
			return `container ${LOCAL_CONTAINER} already exists but ${mismatch}: remove it (docker rm -f ${LOCAL_CONTAINER}) and rerun setup`;
		if (container.State?.Status !== "running") {
			const started = await dockerRun(["start", LOCAL_CONTAINER]);
			if (started.code !== 0) return `docker start ${LOCAL_CONTAINER} failed: ${tail(started.stderr)}`;
		}
		deps.out(`local_server reuse container=${LOCAL_CONTAINER} port=${port}`);
	} else {
		deps.out(`local_server pull image=${LOCAL_IMAGE}`);
		const pulled = await dockerRun(["pull", "-q", LOCAL_IMAGE], 30 * 60_000);
		if (pulled.code !== 0) return `docker pull failed: ${tail(pulled.stderr)}`;
		const created = await dockerRun([
			"run",
			"-d",
			"--name",
			LOCAL_CONTAINER,
			"--restart",
			"unless-stopped",
			"-p",
			`127.0.0.1:${port}:8080`,
			"-v",
			`${models}:/models:ro`,
			"-v",
			`${secrets}:/secrets:ro`,
			LOCAL_IMAGE,
			...serverCommand(),
		]);
		if (created.code !== 0) return `docker run failed: ${tail(created.stderr)}`;
		deps.out(`local_server started container=${LOCAL_CONTAINER} port=${port}`);
	}
	for (let waited = 0; waited < HEALTH_WAIT_S; waited++) {
		const ok = await deps
			.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) })
			.then((r) => r.ok)
			.catch(() => false);
		if (ok) return { url: `http://127.0.0.1:${port}/v1`, key };
		await deps.sleep(1000);
	}
	return `server not healthy after ${HEALTH_WAIT_S}s: see docker logs ${LOCAL_CONTAINER}`;
}
