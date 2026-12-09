// Host-signal parsing shared by the local metrics probe (`dashboard/host-metrics`) and the single-shot
// remote SSH probe (`ops/remote-capacity`), so local and pool nodes classify pressure and browsers identically.
import { readFileSync } from "node:fs";
import type { ProcessRunner } from "../omp/process-runner-types";

const PS_TIMEOUT_MS = 3_000;
const PS_STDOUT_CAP = 512_000;

export interface BrowserBreakdown {
	total: number;
	rssMb: number;
	chrome: number;
	headless: number;
	playwright: number;
	agentBrowser: number;
}

export const ZERO_BROWSERS: BrowserBreakdown = {
	total: 0,
	rssMb: 0,
	chrome: 0,
	headless: 0,
	playwright: 0,
	agentBrowser: 0,
};

/** Load-per-core percentage with the same 999% clamp the local metrics probe uses. */
export const cpuPctOf = (load1: number, cpuCores: number): number =>
	Math.min(999, Math.max(0, Math.round((load1 / Math.max(1, cpuCores)) * 100)));

/** Parses `/proc/pressure/memory` into `normal | some | full`. */
export function parseMemoryPressure(text: string): "normal" | "some" | "full" | undefined {
	const some = /\bsome\b[^\n]*?\bavg10=([\d.]+)/.exec(text)?.[1];
	const full = /\bfull\b[^\n]*?\bavg10=([\d.]+)/.exec(text)?.[1];
	if (some === undefined && full === undefined) return undefined;
	const someVal = some === undefined ? 0 : Number(some);
	const fullVal = full === undefined ? 0 : Number(full);
	if (Number.isFinite(fullVal) && fullVal >= 5) return "full";
	if (Number.isFinite(someVal) && someVal >= 10) return "some";
	return "normal";
}

/** Reads `/proc/pressure/memory` (or an override path) and judges it; `undefined` when unreadable. */
export function readMemoryPressure(path = "/proc/pressure/memory"): "normal" | "some" | "full" | undefined {
	try {
		return parseMemoryPressure(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

const BROWSER_BIN_RE = /^(?:(?:google-)?chrom(?:e|ium)|headless_shell|chrome-headless|agent-browser|playwright)/i;
const RUNTIME_WRAPPER_RE = /^(?:node|nodejs|deno|bun|python\d*(?:\.\d+)?)$/i;
const WRAPPER_AGENT_BROWSER_RE = /(?:^|[\s/])agent-browser(?:\s|$)/i;
const WRAPPER_PLAYWRIGHT_RE =
	/(?:^|[\s/])playwright(?:-core)?(?:\/cli\.js|\/driver|\s+(?:run-driver|open|codegen|install|show-report|screenshot|pdf)|$)/i;

/**
 * Classifies browser processes from `ps -eo rss=,comm=,args=` into mutually exclusive buckets
 * (`agentBrowser`, `playwright`, `headless`, `chrome`) excluding crashpad helpers and non-browser tools (e.g. `grep`, tests).
 */
export function parseBrowserPs(stdout: string): BrowserBreakdown {
	let total = 0;
	let rssKb = 0;
	let chrome = 0;
	let headless = 0;
	let playwright = 0;
	let agentBrowser = 0;
	for (const line of stdout.split("\n")) {
		const m = /^\s*(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
		if (m?.[1] === undefined || m[2] === undefined) continue;
		const comm = m[2];
		const args = m[3] ?? "";
		const cmd = `${comm} ${args}`;
		if (/crashpad/i.test(cmd)) continue;
		const argv0 = (args.trim().split(/\s+/)[0] ?? "").split("/").at(-1) ?? "";
		const isNativeBrowser = BROWSER_BIN_RE.test(comm) || BROWSER_BIN_RE.test(argv0);
		const isAutomationWrapper =
			!isNativeBrowser &&
			RUNTIME_WRAPPER_RE.test(comm) &&
			(WRAPPER_AGENT_BROWSER_RE.test(args) || WRAPPER_PLAYWRIGHT_RE.test(args));
		if (!isNativeBrowser && !isAutomationWrapper) continue;
		total += 1;
		rssKb += Number(m[1]);
		if (WRAPPER_AGENT_BROWSER_RE.test(args) || /^agent-browser/i.test(comm)) agentBrowser += 1;
		else if (/playwright/i.test(cmd)) playwright += 1;
		else if (/--headless|headless_shell|headless/i.test(cmd)) headless += 1;
		else chrome += 1;
	}
	return {
		total,
		rssMb: Math.round((rssKb / 1024) * 10) / 10,
		chrome,
		headless,
		playwright,
		agentBrowser,
	};
}

/** Runs `ps -eo rss=,comm=,args=` and classifies browser processes; zero breakdown on failure/timeout. */
export async function readBrowserBreakdown(run: ProcessRunner): Promise<BrowserBreakdown> {
	try {
		const out = await run(["ps", "-eo", "rss=,comm=,args="], { timeoutMs: PS_TIMEOUT_MS, stdoutCap: PS_STDOUT_CAP });
		if (!out.timedOut && out.code === 0) return parseBrowserPs(out.stdout);
	} catch {
		// catch-ok: no ps (e.g. unsupported platform) reports zero browsers
	}
	return { ...ZERO_BROWSERS };
}
