// 구간(window) 기울기 기반 야간 소크(Soak) 누수 검사:
// 8개 대화 origin을 순환하며 인바운드→FakeOmpDriver→전달 펌프→정지(quiescence) 사이클을 반복하고,
// 초기 워밍업 이후 구간별 FD·활성 리소스 증가 기울기와 SQLite 미결 행(0)을 판정한다.
import { Database } from "bun:sqlite";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import { createLogger } from "../src/log";
import "../src/monitors/store-ledgers";
import { FakeOmpDriver, FakeSessionStore } from "../test/helpers/fake-driver";
import { redact } from "../src/redact";
import { discordBinding, makeHome, OWNER_DM, WaitingDiscordTransport } from "../test/helpers/bot-home";
import { testDaemonOptions } from "../test/helpers/disk";
import { turnPrompt } from "../test/helpers/turn-prompt";

export interface SoakWindowSample {
	window: number;
	cyclesCompleted: number;
	openFds: number | null;
	activeResources: number;
	activeInbound: number;
	activeDeliveries: number;
}

export interface WindowSlope {
	baseline: number;
	last: number;
	postWarmupDelta: number;
	maxWindowGrowth: number;
	meanWindowSlope: number;
}

export interface SoakBudgets {
	maxFdWindowGrowth: number;
	maxFdRetention: number;
	maxResourceWindowGrowth: number;
	maxResourceRetention: number;
}

export const DEFAULT_SOAK_BUDGETS: SoakBudgets = {
	maxFdWindowGrowth: 4,
	maxFdRetention: 8,
	maxResourceWindowGrowth: 4,
	maxResourceRetention: 8,
};

const DEFAULT_CYCLES = 200;
const DEFAULT_WINDOWS = 10;
const ROTATING_ORIGINS = 8;
const ACTIVE_INBOUND_SQL = "SELECT COUNT(*) AS n FROM inbound WHERE state IN ('pending', 'sending', 'dispatched')";
const ACTIVE_DELIVERY_SQL = "SELECT COUNT(*) AS n FROM deliveries WHERE state IN ('pending', 'claimed', 'sending', 'handed')";

function readRowCount(row: unknown): number {
	if (typeof row === "object" && row !== null && "n" in row && typeof row.n === "number") return row.n;
	throw new Error("unexpected SQLite count row");
}

function countOpenFds(): number | null {
	try {
		return readdirSync("/proc/self/fd").length;
	} catch {
		return null;
	}
}

function countActiveResources(): number {
	return typeof process.getActiveResourcesInfo === "function" ? process.getActiveResourcesInfo().length : 0;
}

/** 워밍업(첫 구간) 이후의 구간별 증가량과 끝-대-기준선 순증을 계산한다. */
export function analyzeWindowSlope(samples: readonly number[]): WindowSlope {
	if (samples.length === 0) {
		return { baseline: 0, last: 0, postWarmupDelta: 0, maxWindowGrowth: 0, meanWindowSlope: 0 };
	}
	// 3개 이상이면 첫 구간을 워밍업으로 두고 인덱스 1부터 기울기를 잰다.
	const startIdx = samples.length >= 3 ? 1 : 0;
	const baseline = samples[startIdx] ?? 0;
	const last = samples.at(-1) ?? baseline;
	const deltas: number[] = [];
	for (let i = startIdx + 1; i < samples.length; i++) {
		const prev = samples[i - 1] ?? 0;
		const curr = samples[i] ?? 0;
		deltas.push(curr - prev);
	}
	const maxWindowGrowth = deltas.reduce((max, d) => Math.max(max, d), 0);
	const meanWindowSlope = deltas.length === 0 ? 0 : deltas.reduce((sum, d) => sum + d, 0) / deltas.length;
	return {
		baseline,
		last,
		postWarmupDelta: last - baseline,
		maxWindowGrowth,
		meanWindowSlope: Math.round(meanWindowSlope * 100) / 100,
	};
}

/** 소크 구간 표본을 누수 예산과 대조해 위반 목록을 반환한다. */
export function evaluateSoakSamples(
	windows: readonly SoakWindowSample[],
	budgets: SoakBudgets = DEFAULT_SOAK_BUDGETS,
): string[] {
	if (windows.length === 0) return ["소크 표본이 비어 있습니다"];
	const failures: string[] = [];
	for (const sample of windows) {
		if (sample.activeInbound > 0) {
			failures.push(`window ${sample.window}: 미결 inbound ${sample.activeInbound}건 > 0`);
		}
		if (sample.activeDeliveries > 0) {
			failures.push(`window ${sample.window}: 미결 delivery ${sample.activeDeliveries}건 > 0`);
		}
	}
	const fds = windows.map((w) => w.openFds).filter((v): v is number => v !== null);
	if (fds.length === windows.length) {
		const slope = analyzeWindowSlope(fds);
		if (slope.maxWindowGrowth > budgets.maxFdWindowGrowth) {
			failures.push(`openFds 최대 구간 증가 ${slope.maxWindowGrowth} > 상한 ${budgets.maxFdWindowGrowth}`);
		}
		if (slope.postWarmupDelta > budgets.maxFdRetention) {
			failures.push(`openFds 워밍업 이후 순증 ${slope.postWarmupDelta} > 상한 ${budgets.maxFdRetention}`);
		}
	}
	const resSlope = analyzeWindowSlope(windows.map((w) => w.activeResources));
	if (resSlope.maxWindowGrowth > budgets.maxResourceWindowGrowth) {
		failures.push(
			`activeResources 최대 구간 증가 ${resSlope.maxWindowGrowth} > 상한 ${budgets.maxResourceWindowGrowth}`,
		);
	}
	if (resSlope.postWarmupDelta > budgets.maxResourceRetention) {
		failures.push(
			`activeResources 워밍업 이후 순증 ${resSlope.postWarmupDelta} > 상한 ${budgets.maxResourceRetention}`,
		);
	}
	return failures;
}

function parsePositiveInt(argv: readonly string[], flag: string, envName: string, fallback: number): number {
	const idx = argv.indexOf(flag);
	const raw = idx !== -1 ? argv[idx + 1] : process.env[envName];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} needs a positive integer: ${raw}`);
	return n;
}

async function waitQuiescent(check: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error("timed out waiting for soak quiescence");
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

async function runSoak(cycles: number, targetWindows: number): Promise<SoakWindowSample[]> {
	const home = makeHome("jabbu-soak-");
	const transport = new WaitingDiscordTransport();
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.now() };
	const daemon = new Daemon(
		testDaemonOptions({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			ompVersion: "omp-soak 0",
			bootId: "soak-boot",
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		}),
	);
	let observer: Database | undefined;
	const windows: SoakWindowSample[] = [];
	const windowSize = Math.max(1, Math.ceil(cycles / targetWindows));
	try {
		await daemon.start();
		observer = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		const inStmt = observer.query(ACTIVE_INBOUND_SQL);
		const delStmt = observer.query(ACTIVE_DELIVERY_SQL);
		const activeCounts = () => ({
			inbound: readRowCount(inStmt.get()),
			deliveries: readRowCount(delStmt.get()),
		});
		for (let i = 1; i <= cycles; i++) {
			const slot = (i - 1) % ROTATING_ORIGINS;
			const origin = `discord/dm/${BigInt(OWNER_DM) + BigInt(slot)}`;
			const text = `soak-${i}`;
			await daemon.inject({ origin, asOwner: true, text });
			await transport.waitForPosts((posted) => posted.includes(`ECHO ${turnPrompt(origin, text)}`));
			if (i % windowSize === 0 || i === cycles) {
				await callDaemon(daemon.socketPath, { op: "status" });
				await waitQuiescent(() => {
					const c = activeCounts();
					return c.inbound === 0 && c.deliveries === 0;
				});
				Bun.gc(true);
				const c = activeCounts();
				windows.push({
					window: windows.length + 1,
					cyclesCompleted: i,
					openFds: countOpenFds(),
					activeResources: countActiveResources(),
					activeInbound: c.inbound,
					activeDeliveries: c.deliveries,
				});
			}
		}
		return windows;
	} finally {
		observer?.close();
		await daemon.stop();
		rmSync(home.dir, { recursive: true, force: true });
	}
}

function formatMarkdown(windows: readonly SoakWindowSample[], failures: readonly string[]): string {
	const fds = windows.map((w) => w.openFds).filter((v): v is number => v !== null);
	const fdSlope = fds.length === windows.length ? analyzeWindowSlope(fds) : undefined;
	const resSlope = analyzeWindowSlope(windows.map((w) => w.activeResources));
	const lines = [
		"## Soak nightly",
		`- cycles: \`${windows.at(-1)?.cyclesCompleted ?? 0}\` (windows: \`${windows.length}\`)`,
		`- openFds: ${fdSlope === undefined ? "n/a" : `baseline=${fdSlope.baseline}, last=${fdSlope.last}, delta=${fdSlope.postWarmupDelta}, maxStep=${fdSlope.maxWindowGrowth}, meanSlope=${fdSlope.meanWindowSlope}`}`,
		`- activeResources: baseline=${resSlope.baseline}, last=${resSlope.last}, delta=${resSlope.postWarmupDelta}, maxStep=${resSlope.maxWindowGrowth}, meanSlope=${resSlope.meanWindowSlope}`,
		`- verdict: \`${failures.length === 0 ? "PASS" : "FAIL"}\``,
	];
	for (const f of failures) lines.push(`- violation: ${f}`);
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const cycles = parsePositiveInt(args, "--cycles", "JABBU_SOAK_CYCLES", DEFAULT_CYCLES);
	const targetWindows = parsePositiveInt(args, "--windows", "JABBU_SOAK_WINDOWS", DEFAULT_WINDOWS);
	const windows = await runSoak(cycles, targetWindows);
	const failures = evaluateSoakSamples(windows);
	if (args.includes("--json")) {
		process.stdout.write(`${JSON.stringify({ windows, failures })}\n`);
	} else {
		process.stdout.write(formatMarkdown(windows, failures));
	}
	process.exitCode = failures.length > 0 ? 1 : 0;
}

if (import.meta.main) {
	await main();
	process.exit(process.exitCode ?? 0);
}
