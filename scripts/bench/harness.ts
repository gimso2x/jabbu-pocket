// `bun run bench [-- --seconds N]`: boots one daemon on a temp home with FakeOmpDriver and a fake Discord
// transport (no real omp, no network) and prints one JSON line: idle RSS/CPU, `status` round trips and
// inbound -> prompt latency. Everything runs in this process, so rssMb/cpuPct cover daemon + fakes together.
import { rmSync } from "node:fs";
import { Daemon } from "../../src/daemon/daemon";
import { callDaemon } from "../../src/daemon/ipc";
import { createLogger } from "../../src/log";
import "../../src/monitors/store-ledgers";
import { FakeOmpDriver, FakeSessionStore } from "../../test/helpers/fake-driver";
import { redact } from "../../src/redact";
import { discordBinding, makeHome, OWNER_DM, WaitingDiscordTransport } from "../../test/helpers/bot-home";
import { testDaemonOptions } from "../../test/helpers/disk";
import { turnPrompt } from "../../test/helpers/turn-prompt";
import { percentile, round } from "./harness-stats";

const STATUS_SAMPLES = 50;
const DISPATCH_SAMPLES = 20;
const DEFAULT_SECONDS = 60;
const ORIGIN = `discord/dm/${OWNER_DM}`;

function parseSeconds(argv: readonly string[]): number {
	const index = argv.indexOf("--seconds");
	if (index === -1) return DEFAULT_SECONDS;
	const seconds = Number(argv[index + 1]);
	if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`--seconds needs a positive number: ${argv[index + 1]}`);
	return seconds;
}

/** A fake omp child that stamps the moment the daemon hands it a prompt. */
class TimedDriver extends FakeOmpDriver {
	static readonly promptedAt = new Map<string, number>();
	override async prompt(text: string): Promise<string> {
		TimedDriver.promptedAt.set(text, performance.now());
		return super.prompt(text);
	}
}

const since = (start: number): number => performance.now() - start;

async function main(): Promise<void> {
	const seconds = parseSeconds(process.argv.slice(2));
	const home = makeHome("jabbu-bench-");
	const transport = new WaitingDiscordTransport();
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.now() };
	const daemon = new Daemon(testDaemonOptions({
		config: home.config,
		channels: [discordBinding(transport)],
		log: createLogger({ sink: () => undefined, clock, redact }),
		ompVersion: "omp-bench 0",
		bootId: "bench-boot",
		driverFactory: (_origin, sessionDir) => new TimedDriver({ sessionDir, store: sessions }),
	}));
	try {
		await daemon.start();
		// Idle window: nothing is injected, so CPU and RSS show what a quiet daemon costs.
		const cpuBefore = process.cpuUsage();
		const wallBefore = performance.now();
		await Bun.sleep(seconds * 1000); // sleep-ok: the idle window is the measurement itself
		const cpu = process.cpuUsage(cpuBefore);
		const cpuPct = ((cpu.user + cpu.system) / 1000 / since(wallBefore)) * 100;
		const rssMb = process.memoryUsage().rss / 1024 / 1024;

		const status: number[] = [];
		for (let i = 0; i < STATUS_SAMPLES; i++) {
			const start = performance.now();
			await callDaemon(daemon.socketPath, { op: "status" });
			status.push(since(start));
		}

		const dispatch: number[] = [];
		for (let i = 0; i < DISPATCH_SAMPLES; i++) {
			const text = `bench-${i}`;
			const start = performance.now();
			await daemon.inject({ origin: ORIGIN, asOwner: true, text });
			const prompt = turnPrompt(ORIGIN, text);
			await transport.waitForPosts((posted) => posted.includes(`ECHO ${prompt}`));
			const promptedAt = TimedDriver.promptedAt.get(prompt);
			if (promptedAt === undefined) throw new Error(`the daemon never prompted the fake omp with ${text}`);
			dispatch.push(promptedAt - start);
		}

		process.stdout.write(
			`${JSON.stringify({
				seconds,
				rssMb: round(rssMb),
				cpuPct: round(cpuPct, 3),
				statusP50Ms: round(percentile(status, 50), 3),
				statusP95Ms: round(percentile(status, 95), 3),
				statusSamples: status.length,
				dispatchP50Ms: round(percentile(dispatch, 50), 3),
				dispatchP95Ms: round(percentile(dispatch, 95), 3),
				dispatchSamples: dispatch.length,
			})}\n`,
		);
	} finally {
		await daemon.stop();
		rmSync(home.dir, { recursive: true, force: true });
	}
}

await main();
process.exit(0);
