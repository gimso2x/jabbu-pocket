// `bun scripts/bench/session-read.ts`: the raw-text gate (src/omp/session-line-gate.ts) before and after, on one 12 MB session
// jsonl of the shape omp writes — many short messages, a few multi-hundred-KB `toolResult` lines, one long assistant
// message that carries usage, and edit tool calls. "Before" is the pre-gate loop each reader ran — on the same file,
// every line parsed — and "after" is the shipped reader, so both sides pay the same read. Prints a progress line per
// measurement and one JSON line per reader.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../../src/atomic-write";
import { updateCostLedger } from "../../src/dashboard/cost-ledger";
import { readWrites } from "../../src/dashboard/edit-overlap";
import { iterJsonlRecords, readJsonlRecords } from "../../src/dashboard/jsonl";
import { healSessionModelFile } from "../../src/omp/session-heal";
import { parseSessionLine } from "../../src/omp/session-tail";
import { isRecord } from "../../src/omp/type-guards";
import { readSessionTailLinesSync } from "../../src/turn/session-tail";
import { num, summarizeSessionFiles, USAGE_NEEDLE, usageOf } from "../../src/turn/usage";
import { percentile, round } from "./harness-stats";

const MB = 1024 * 1024;
const TARGET_BYTES = 12 * MB;
const ROUNDS = 3;
const CHUNK = 3;
const NOW = Date.parse("2026-12-10T03:00:00Z");
const TZ = "Asia/Seoul";
const SAMPLES = ROUNDS * CHUNK;
const POOL = SAMPLES + 1; // one warm-up call per side, then every sample
const ORIGIN = "discord/ch/1/t/2";
const WRITE_NEEDLE = ['"toolCall"'];

const usage = (total: number) => ({ input: 900, output: 20, cacheRead: 300, cacheWrite: 40, cost: { total } });
const at = new Date(NOW).toISOString();

/** One session's text: ~1/40 of the lines are long tool output, one long assistant message carries usage. */
function makeSession(): { text: string; cursorId: string } {
	const lines: string[] = [];
	let bytes = 0;
	for (let i = 0; bytes < TARGET_BYTES; i++) {
		let record: object;
		if (i % 40 === 0) record = { type: "toolResult", id: `r${i}`, timestamp: at, output: `가${"x".repeat(300_000)}` };
		else if (i % 205 === 0)
			record = {
				type: "message",
				id: `a${i}`,
				timestamp: at,
				message: {
					role: "assistant",
					content: [{ type: "text", text: `답 ${i} ${"가".repeat(150_000)}` }],
					usage: usage(0.25),
				},
			};
		else if (i % 190 === 0)
			record = { type: "model_change", id: `m${i}`, model: `provider/m${i}`, role: "default", timestamp: at };
		else if (i % 50 === 0)
			record = {
				type: "message",
				id: `w${i}`,
				timestamp: at,
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `c${i}`, name: "edit", arguments: { path: "/repo/a.ts" } }],
				},
			};
		else if (i % 7 === 0)
			record = {
				type: "message",
				id: `s${i}`,
				timestamp: at,
				message: { role: "assistant", content: [{ type: "text", text: "짧은 답" }], usage: usage(0.01) },
			};
		else
			record = {
				type: "message",
				id: `u${i}`,
				timestamp: at,
				message: { role: "user", content: `질문 ${i} ${"가".repeat(400)}` },
			};
		const line = JSON.stringify(record);
		lines.push(line);
		bytes += line.length + 1;
	}
	return { text: lines.join("\n"), cursorId: "s1001" };
}

/**
 * Median ms per side over {@link ROUNDS} rounds of {@link CHUNK} samples, the side that goes first alternating each
 * round: a file-cache or JIT warm-up then lands on both sides. A full `gc` before each sample keeps one side's
 * garbage out of the other's clock, and both sides must return the same answer or the comparison is not one.
 */
async function compare(
	reader: string,
	before: () => Promise<unknown> | unknown,
	after: () => Promise<unknown> | unknown,
	options: { same?: boolean; rounds?: number; chunk?: number } = {},
): Promise<void> {
	const { same = true, rounds = ROUNDS, chunk = CHUNK } = options;
	const first = await before();
	const second = await after();
	if (same && JSON.stringify(first) !== JSON.stringify(second)) {
		throw new Error(`${reader}: before ${JSON.stringify(first)} vs after ${JSON.stringify(second)}`);
	}
	const sample = async (run: () => Promise<unknown> | unknown): Promise<number> => {
		Bun.gc(true); // a full gc before each sample: otherwise one side's garbage lands in the other's clock
		const start = performance.now();
		await run();
		return performance.now() - start;
	};
	const samples: { before: number[]; after: number[] } = { before: [], after: [] };
	for (let round = 0; round < rounds; round++) {
		const order: Array<"before" | "after"> = round % 2 === 0 ? ["before", "after"] : ["after", "before"];
		for (const side of order) {
			for (let i = 0; i < chunk; i++) samples[side].push(await sample(side === "before" ? before : after));
		}
	}
	const [slow, fast] = [percentile(samples.before, 50), percentile(samples.after, 50)];
	process.stdout.write(
		`${JSON.stringify({ reader, beforeMs: round(slow), afterMs: round(fast), speedup: round(slow / fast) })}\n`,
	);
}

/** The pre-gate heal: the loop of `omp/session-heal.ts` before the gate, and the same rewrite and backup after it. */
function healBefore(file: string, fallback: string, backupDir: string, now: Date): { from: string; to: string } | undefined {
	const lines = readFileSync(file, "utf8").split("\n");
	const changes: Array<{ index: number; model: string; role: string }> = [];
	for (const [index, line] of lines.entries()) {
		if (line === "") continue;
		const record = parseSessionLine(line);
		if (record === undefined || record.type !== "model_change" || typeof record.model !== "string") continue;
		changes.push({ index, model: record.model, role: typeof record.role === "string" ? record.role : "default" });
	}
	const target =
		changes.at(-1)?.role === "fallback" ? changes.findLast((change) => change.role === "default") : changes.at(-1);
	if (target === undefined) return undefined;
	// The session this bench writes holds each `model_change` once, so the needle replacement is the branch it takes
	// (`rewriteModel`'s re-stringify fallback is not exercised here).
	const needle = `"model":${JSON.stringify(target.model)}`;
	lines[target.index] = (lines[target.index] as string).replace(needle, `"model":${JSON.stringify(fallback)}`);
	const stamp = now.toISOString().replaceAll(":", "").replaceAll(".", "");
	mkdirSync(backupDir, { recursive: true });
	writeFileAtomic(join(backupDir, `${stamp}.jsonl`), readFileSync(file), { mode: statSync(file).mode & 0o777 });
	writeFileAtomic(file, lines.join("\n"), { mode: statSync(file).mode & 0o777 });
	return { from: target.model, to: fallback };
}

/** The pre-gate usage read: every line parsed (`turn/usage.ts` `summarizeSessionFiles` before the gate). */
async function usageBefore(file: string): Promise<{ calls: number; costTotal: number; input: number }> {
	const totals = { calls: 0, costTotal: 0, input: 0 };
	for (const line of (await readFile(file, "utf8")).split("\n")) {
		if (line.trim() === "") continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		const fields = usageOf(record);
		if (fields === undefined) continue;
		totals.calls += 1;
		totals.costTotal += num(fields.cost?.total);
		totals.input += num(fields.input);
	}
	return totals;
}

/** The pre-gate cursor search: every line parsed (the body of `turn/session-tail.ts` `findCursorLine`). */
function cursorBefore(file: string, cursorId: string): number {
	const lines = readFileSync(file, "utf8").split("\n");
	const at = lines.findIndex((line) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return false;
		}
		return isRecord(parsed) && parsed.id === cursorId;
	});
	return at === -1 ? 0 : lines.length - at;
}

/** The pre-gate ledger read: every line parsed (`dashboard/cost-ledger.ts` `readAppended` before the gate). */
function ledgerBefore(file: string): number {
	let total = 0;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line.trim() === "") continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		const fields = usageOf(record);
		const when = isRecord(record) && typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
		if (fields !== undefined && !Number.isNaN(when)) total += num(fields.cost?.total);
	}
	return total;
}

/** The pre-gate write scan: every line parsed (`dashboard/edit-overlap.ts` `readWrites` before the gate). */
function writesBefore(file: string): number {
	let writes = 0;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(record) || record.type !== "message" || !isRecord(record.message)) continue;
		const content = record.message.content;
		if (!Array.isArray(content)) continue;
		for (const part of content) if (isRecord(part) && part.type === "toolCall" && part.name === "edit") writes += 1;
	}
	return writes;
}

/** `count` fresh copies, made before the clock starts: a reader that caches or rewrites its file needs a new one. */
function copiesOf(file: string, dir: string, count: number, tag: string): string[] {
	return Array.from({ length: count }, (_, i) => {
		const copy = join(dir, `${tag}-${i}.jsonl`);
		copyFileSync(file, copy);
		return copy;
	});
}

/** A home the ledger reads from scratch: one session file, no state yet. */
function makeHome(dir: string, file: string, index: number): string {
	const home = join(dir, `home-${index}`);
	mkdirSync(join(home, "sessions", encodeURIComponent(ORIGIN), "e1"), { recursive: true });
	copyFileSync(file, join(home, "sessions", encodeURIComponent(ORIGIN), "e1", "s.jsonl"));
	return home;
}

async function main(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-bench-session-"));
	try {
		const { text, cursorId } = makeSession();
		const file = join(dir, "s.jsonl");
		writeFileSync(file, text);
		process.stdout.write(
			`session ${(Buffer.byteLength(text) / MB).toFixed(2)} MB, ${text.split("\n").length} lines, ${SAMPLES} samples each (${ROUNDS} rounds x ${CHUNK})\n`,
		);

		await compare(
			"usage-summary",
			() => usageBefore(file),
			async () => {
				const totals = await summarizeSessionFiles([file]);
				return { calls: totals.calls, costTotal: totals.costTotal, input: totals.input };
			},
		);

		// One whole-file window: the comparison is then the same single pass the pre-gate loop makes.
		const size = statSync(file).size;
		await compare(
			"cursor-search",
			() => cursorBefore(file, cursorId),
			() => readSessionTailLinesSync(file, cursorId, { initialBytes: size }).lines.length,
		);

		// A ledger run reads from the start of an empty state: one home per run, its copy made before the clock starts.
		const homes = Array.from({ length: POOL }, (_, i) => makeHome(dir, file, i));
		await compare("ledger-appended", () => ledgerBefore(file), async () => {
			const { info } = await updateCostLedger(homes.pop() as string, NOW, TZ);
			return info.total;
		});

		// readWrites caches per (path, size, mtime): each run gets its own copy, made before the clock starts.
		const writeCopies = copiesOf(file, dir, POOL, "writes");
		await compare("write-tools", () => writesBefore(file), () => readWrites(writeCopies.pop() as string, 0).length);

		await compare(
			"jsonl-stream",
			() => readJsonlRecords(file).length,
			() => [...iterJsonlRecords(file, { needles: WRITE_NEEDLE })].length,
			{ same: false },
		);

		// Heal rewrites its file and its backup (30 MB a run), so it goes last: its writes must not evict the file the
		// rows above read.
		const healCopies = copiesOf(file, dir, 2 * POOL, "heal");
		const heals = { before: healCopies.slice(0, POOL), after: healCopies.slice(POOL) };
		// Heal reads 15 MB and writes 15 MB and its backup, so the parse is a small part of it: the row answers
		// "does the gate cost the recovery path anything", not "how much does it save there".
		await compare(
			"heal-recovery",
			() => healBefore(heals.before.pop() as string, "provider/live", join(dir, "backup"), new Date(NOW))?.from,
			() =>
				healSessionModelFile(heals.after.pop() as string, "provider/live", join(dir, "backup"), new Date(NOW))?.from,
			{ rounds: 2, chunk: 1 },
		);
		process.stdout.write(`needles: usage ${USAGE_NEEDLE.join(",")} / write ${WRITE_NEEDLE.join(",")}\n`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

await main();
