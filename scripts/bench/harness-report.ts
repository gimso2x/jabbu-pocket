// `bun scripts/bench/harness-report.ts <pr.json> [<base.json>]`: a Markdown table of `bun run bench` results
// (PR, and main when it could be measured) for the job summary. It only reports; it never fails on a regression.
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

export function renderReport(pr: Result, base?: Result): string {
	if (base === undefined) {
		const lines = ["| metric | PR |", "|---|---:|", ...ROWS.map(([key, label]) => `| ${label} | ${pr[key]} |`)];
		return `${lines.join("\n")}\n(main has no bench harness yet: PR values only)\n`;
	}
	const lines = ["| metric | main | PR | change |", "|---|---:|---:|---:|"];
	for (const [key, label] of ROWS) {
		const change = base[key] === 0 ? "n/a" : `${round(((pr[key] - base[key]) / base[key]) * 100, 1)}%`;
		lines.push(`| ${label} | ${base[key]} | ${pr[key]} | ${change} |`);
	}
	return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
	const [prPath, basePath] = process.argv.slice(2);
	if (prPath === undefined) throw new Error("usage: harness-report.ts <pr.json> [<base.json>]");
	const read = (path: string): Result => JSON.parse(readFileSync(path, "utf8")) as Result;
	process.stdout.write(renderReport(read(prPath), basePath === undefined ? undefined : read(basePath)));
}
