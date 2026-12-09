/**
 * Idle CPU of the dashboard with two open tabs.
 *
 * Starts `jabbu-pocket dashboard` on a throwaway home, plays two browser tabs against it (each holds a board and a
 * live event stream and reads `api/snapshot` every 15 seconds, the page's own poll) and reports, as one JSON line, the
 * process's own CPU ticks, the ticks of the children it ran and waited for (herdr, systemctl, git), and its RSS.
 *
 *   bun scripts/bench/dashboard-idle.ts [--seconds 60] [--repo <checkout>]
 *   bun scripts/bench/dashboard-idle.ts --compare-base <sha> [--runs 3] [--max-ratio 0.5] [--max-spread 0.25]
 *
 * The compare form measures a base commit and this checkout alternately (base, work, base, work, ...) and exits 1
 * when the work median is above `max-ratio` of the base median or a commit's own runs spread wider than `max-spread`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dir, "..", "..");
const TAB_POLL_MS = 15_000;
/** The second tab polls half a period after the first, as two tabs opened at different times do. */
const SECOND_TAB_OFFSET_MS = 7_500;
/** A fresh process keeps compiling and collecting for a while; the window opens after this many seconds (`--warmup`). */
const DEFAULT_WARMUP_SECONDS = 30;
const LIVE_ORIGIN = "review/skills";

export interface IdleResult {
	selfTicks: number;
	childTicks: number;
	totalTicks: number;
	rssMb: number;
	seconds: number;
}

/** `utime+stime` and `cutime+cstime` of a process from its `/proc/<pid>/stat` text (the name field may hold spaces). */
export function parseProcStat(stat: string): { self: number; children: number } {
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	// fields[0] is the state (field 3 of the file); utime is field 14.
	const at = (field: number): number => Number(fields[field - 3]);
	return { self: at(14) + at(15), children: at(16) + at(17) };
}

function readTicks(pid: number): { self: number; children: number } {
	return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
}

function readRssMb(pid: number): number {
	const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
	return Math.round((Number(match?.[1]) / 1024) * 10) / 10;
}

function freePort(): number {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

/** A herdr-web-ui that sends one empty machines list and then only keep-alive comments. */
function startFakeBoard(): { port: number; stop: () => void } {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		fetch: () => {
			const encoder = new TextEncoder();
			let timer: ReturnType<typeof setInterval> | undefined;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "machines", machines: [] })}\n\n`));
					timer = setInterval(() => controller.enqueue(encoder.encode(": keep-alive\n\n")), 15_000);
				},
				cancel() {
					clearInterval(timer);
				},
			});
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		},
	});
	return { port: server.port as number, stop: () => server.stop(true) };
}

/** A script that prints fixed `output` and exits 0: the stand-in for herdr, ssh and git. */
function writeStub(path: string, output: string): void {
	writeFileSync(path, `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
}

/**
 * A home that makes the snapshot work as in operation: herdr on the local host and on one ssh host, a second install
 * as a peer, an ops-status command and a board at `boardPort`. `bin` holds fixed-output `herdr`, `ssh` and `git`
 * stand-ins that the caller puts first on PATH. Everything lives under the OS temp directory.
 */
function seedHome(repo: string, boardPort: number, port: number): { home: string; bin: string; remove: () => void } {
	const home = mkdtempSync(join(tmpdir(), "jabbu-bench-dash-"));
	chmodSync(home, 0o700);
	for (const dir of ["secrets", "workspace", "bin", "peer"]) mkdirSync(join(home, dir), { mode: 0o700 });
	writeFileSync(join(home, "secrets", "discord-bot-token"), "TEST-discord-0\n", { mode: 0o600 });
	const bin = join(home, "bin");
	writeStub(join(bin, "herdr"), '{"agents":[]}');
	writeStub(join(bin, "ssh"), '{"agents":[]}');
	writeStub(join(bin, "git"), "0123abc");
	const omp = join(home, "omp-stub");
	writeStub(omp, "omp/0.0.0-stub");
	const opsStatus = join(bin, "ops-status");
	writeStub(opsStatus, '{"hosts":[]}');
	writeFileSync(
		join(home, "config.json"),
		JSON.stringify({
			schemaVersion: 1,
			channels: {
				discord: {
					ownerUserId: "100000000000000001",
					applicationId: "600000000000000000",
					botTokenFile: "secrets/discord-bot-token",
				},
			},
			ompExecutable: omp,
			workspaceDir: "workspace",
			timezone: "Asia/Seoul",
			herdr: { bin: join(bin, "herdr") },
			dispatchHosts: { remote: { ssh: "bench-remote", workDir: "/tmp", herdrBin: "herdr" } },
			herdrBoard: { url: `http://127.0.0.1:${boardPort}`, api: `http://127.0.0.1:${boardPort}` },
			dashboard: {
				port,
				opsStatus: { command: [opsStatus] },
				peerHomes: [{ name: "peer", home: join(home, "peer") }],
			},
		}),
		{ mode: 0o600 },
	);
	const ledgers = [join(home, "jabbu.db"), join(home, "peer", "jabbu.db")];
	const seeded = spawnSync(
		process.execPath,
		[
			"-e",
			`import ${JSON.stringify(join(repo, "src", "monitors", "store-ledgers"))}; import { openStore } from ${JSON.stringify(join(repo, "src", "store", "db"))};
for (const path of ${JSON.stringify(ledgers)}) openStore({ timezone: "Asia/Seoul", path, clock: { now: () => Date.now() }, redact: (t) => t }).close();`,
		],
		{ encoding: "utf8" },
	);
	if (seeded.status !== 0) {
		rmSync(home, { recursive: true, force: true });
		throw new Error(`seeding the ledger failed: ${seeded.stderr}`);
	}
	return { home, bin, remove: () => rmSync(home, { recursive: true, force: true }) };
}

async function waitListening(child: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<string> {
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let text = "";
	// A hung start is killed, which ends the read; this is a bound, not a pause.
	const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
	try {
		while (!text.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`dashboard exited before listening: ${await new Response(child.stderr).text()}`);
			text += decoder.decode(value);
		}
	} finally {
		clearTimeout(timer);
		reader.releaseLock();
	}
	const match = /^dashboard listening url=(\S+)\n/.exec(text);
	if (match === null) throw new Error(`unexpected first line: ${text}`);
	return match[1] as string;
}

/** Holds an event stream open, discarding what it sends, until `signal` aborts. */
function holdStream(url: string, signal: AbortSignal): void {
	void (async () => {
		try {
			const response = await fetch(url, { signal });
			const reader = response.body?.getReader();
			while (reader !== undefined && !(await reader.read()).done) {
				// drained
			}
		} catch {
			// aborted at the end of the run
		}
	})();
}

async function readSnapshot(base: string): Promise<void> {
	const response = await fetch(`${base}api/snapshot?view=main`, { cache: "no-store" });
	await response.text();
	if (!response.ok) throw new Error(`snapshot answered ${response.status}`);
}

/** One measurement of the checkout `repo`: `seconds` of two open tabs after the first snapshot is in. */
export async function measureIdle(repo: string, seconds: number, warmupSeconds = DEFAULT_WARMUP_SECONDS): Promise<IdleResult> {
	const board = startFakeBoard();
	const port = freePort();
	const seed = seedHome(repo, board.port, port);
	const child = Bun.spawn([process.execPath, join(repo, "src", "main.ts"), "dashboard"], {
		env: { JABBU_HOME: seed.home, HOME: seed.home, PATH: `${seed.bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const abort = new AbortController();
	const timers: ReturnType<typeof setTimeout>[] = [];
	try {
		const base = await waitListening(child);
		for (const _tab of [0, 1]) {
			holdStream(`${base}api/board/events`, abort.signal);
			holdStream(`${base}api/thread/live/events?origin=${encodeURIComponent(LIVE_ORIGIN)}`, abort.signal);
		}
		await readSnapshot(base);
		const poll = (): void => void readSnapshot(base).catch(() => undefined);
		timers.push(setInterval(poll, TAB_POLL_MS));
		timers.push(
			setTimeout(() => {
				poll();
				timers.push(setInterval(poll, TAB_POLL_MS));
			}, SECOND_TAB_OFFSET_MS),
		);
		await Bun.sleep(warmupSeconds * 1000);
		const before = readTicks(child.pid);
		// The measuring window itself: the tabs act on their own timers meanwhile.
		await Bun.sleep(seconds * 1000);
		const after = readTicks(child.pid);
		const selfTicks = after.self - before.self;
		const childTicks = after.children - before.children;
		return { selfTicks, childTicks, totalTicks: selfTicks + childTicks, rssMb: readRssMb(child.pid), seconds };
	} finally {
		for (const timer of timers) {
			clearTimeout(timer);
			clearInterval(timer);
		}
		abort.abort();
		child.kill("SIGKILL");
		await child.exited;
		board.stop();
		seed.remove();
	}
}

const median = (values: number[]): number => {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

const spread = (values: number[]): number => {
	const mid = median(values);
	return mid === 0 ? (Math.max(...values) === Math.min(...values) ? 0 : Number.POSITIVE_INFINITY) : (Math.max(...values) - Math.min(...values)) / mid;
};

/** The tracked files of `sha` in a fresh directory, with this checkout's dependencies linked in. */
function exportCommit(sha: string): { dir: string; remove: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-bench-base-"));
	const archive = spawnSync("git", ["-C", ROOT, "archive", sha], { maxBuffer: 1 << 30 });
	if (archive.status !== 0) throw new Error(`git archive ${sha} failed: ${archive.stderr}`);
	const untar = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout });
	if (untar.status !== 0) throw new Error(`tar failed: ${untar.stderr}`);
	const modules = join(ROOT, "node_modules");
	if (existsSync(modules)) symlinkSync(modules, join(dir, "node_modules"));
	return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

async function compare(
	baseSha: string,
	runs: number,
	seconds: number,
	warmupSeconds: number,
	maxRatio: number,
	maxSpread: number,
): Promise<number> {
	const base = exportCommit(baseSha);
	const baseTotals: number[] = [];
	const workTotals: number[] = [];
	try {
		for (let run = 0; run < runs; run++) {
			baseTotals.push((await measureIdle(base.dir, seconds, warmupSeconds)).totalTicks);
			workTotals.push((await measureIdle(ROOT, seconds, warmupSeconds)).totalTicks);
		}
	} finally {
		base.remove();
	}
	const baseMedian = median(baseTotals);
	const workMedian = median(workTotals);
	const ratio = baseMedian === 0 ? Number.POSITIVE_INFINITY : workMedian / baseMedian;
	const baseSpread = spread(baseTotals);
	const workSpread = spread(workTotals);
	const ok = ratio <= maxRatio && baseSpread <= maxSpread && workSpread <= maxSpread;
	process.stdout.write(
		`${JSON.stringify({ baseSha, runs, seconds, baseTotals, workTotals, baseMedian, workMedian, ratio, baseSpread, workSpread, maxRatio, maxSpread, ok })}\n`,
	);
	return ok ? 0 : 1;
}

if (import.meta.main) {
	const { values } = parseArgs({
		args: Bun.argv.slice(2),
		options: {
			seconds: { type: "string", default: "60" },
			warmup: { type: "string", default: String(DEFAULT_WARMUP_SECONDS) },
			repo: { type: "string" },
			"compare-base": { type: "string" },
			runs: { type: "string", default: "3" },
			"max-ratio": { type: "string", default: "0.5" },
			"max-spread": { type: "string", default: "0.25" },
		},
	});
	const seconds = Number(values.seconds);
	const warmup = Number(values.warmup);
	if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--seconds must be a positive number");
	if (values["compare-base"] !== undefined) {
		process.exitCode = await compare(
			values["compare-base"],
			Number(values.runs),
			seconds,
			warmup,
			Number(values["max-ratio"]),
			Number(values["max-spread"]),
		);
	} else {
		process.stdout.write(`${JSON.stringify(await measureIdle(values.repo === undefined ? ROOT : resolve(values.repo), seconds, warmup))}\n`);
	}
}
