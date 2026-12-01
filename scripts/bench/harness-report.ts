// `bun scripts/bench/harness-report.ts <base.json> <pr.json>`: a Markdown table of two `bun run bench` results
// (main vs PR) for the job summary. It only reports; it never fails on a regression.
import { readFileSync } from "node:fs";
import { round } from "./harness-stats";

const ROWS = [
	["rssMb", "idle RSS (MB)"],
	["cpuPct", "idle CPU (%)"],
	["statusP50Ms", "status p50 (ms)"],
	["statusP95Ms", "status p95 (ms)"],
	["dispatchP50Ms", "inbound→prompt p50 (ms)"],
	["dispatchP95Ms", "inbound→prompt p95 (ms)"],
] as const;

type Result = Record<(typeof ROWS)[number][0], number>;

export function renderReport(base: Result, pr: Result): string {
	const lines = ["| metric | main | PR | change |", "|---|---:|---:|---:|"];
	for (const [key, label] of ROWS) {
		const change = base[key] === 0 ? "n/a" : `${round(((pr[key] - base[key]) / base[key]) * 100, 1)}%`;
		lines.push(`| ${label} | ${base[key]} | ${pr[key]} | ${change} |`);
	}
	return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
	const [basePath, prPath] = process.argv.slice(2);
	if (basePath === undefined || prPath === undefined) throw new Error("usage: harness-report.ts <base.json> <pr.json>");
	const read = (path: string): Result => JSON.parse(readFileSync(path, "utf8")) as Result;
	process.stdout.write(renderReport(read(basePath), read(prPath)));
}
