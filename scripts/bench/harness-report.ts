// `bun scripts/bench/harness-report.ts <pr.json> [<base.json>]`: a Markdown table of `bun run bench` results
// (PR, and main when it could be measured) for the job summary, with one verdict line against the budget multiples of
// docs/architecture.md §8. It only reports; it never fails on a regression.
import { readFileSync } from "node:fs";
import { round } from "./harness-stats";

/** Metric key, label, and the budget: the multiple of main's value a PR may reach before the verdict names it. */
const ROWS = [
	["rssMb", "idle RSS (MB)", 1.5],
	["cpuPct", "idle CPU (%)", 1.5],
	["statusP50Ms", "status p50 (ms)", 2],
	["statusP95Ms", "status p95 (ms)", 2],
	["dispatchP50Ms", "inbound→prompt p50 (ms)", 2],
	["dispatchP95Ms", "inbound→prompt p95 (ms)", 2],
] as const;

type Result = Record<(typeof ROWS)[number][0], number>;

export function renderReport(pr: Result, base?: Result): string {
	if (base === undefined) {
		const lines = ["| metric | PR |", "|---|---:|", ...ROWS.map(([key, label]) => `| ${label} | ${pr[key]} |`)];
		return `${lines.join("\n")}\n(main has no bench harness yet: PR values only)\n`;
	}
	const lines = ["| metric | main | PR | change |", "|---|---:|---:|---:|"];
	const over: string[] = [];
	for (const [key, label, budget] of ROWS) {
		const change = base[key] === 0 ? "n/a" : `${round(((pr[key] - base[key]) / base[key]) * 100, 1)}%`;
		lines.push(`| ${label} | ${base[key]} | ${pr[key]} | ${change} |`);
		if (base[key] > 0 && pr[key] > base[key] * budget)
			over.push(`${label} ${round(pr[key] / base[key])}x (budget ${budget}x)`);
	}
	const verdict = over.length === 0 ? "within budget (idle 1.5x, latency 2x of main)" : `over budget: ${over.join(", ")}`;
	return `${lines.join("\n")}\n\nverdict: ${verdict}\n`;
}

if (import.meta.main) {
	const [prPath, basePath] = process.argv.slice(2);
	if (prPath === undefined) throw new Error("usage: harness-report.ts <pr.json> [<base.json>]");
	const read = (path: string): Result => JSON.parse(readFileSync(path, "utf8")) as Result;
	process.stdout.write(renderReport(read(prPath), basePath === undefined ? undefined : read(basePath)));
}
