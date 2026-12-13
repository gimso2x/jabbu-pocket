// AC-1 of the lane `omp-작업-세션-신호-중계`: `jabbu-pocket lanes agents <lane|origin>` lists the sub-agents the
// session has now, read from its transcript folder (no omp RPC, no child, daemon not required).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DaemonAnswer, lanesCommand } from "../src/cli/lanes";
import { LANES_USAGE } from "../src/cli/usage";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { listSubAgents, renderSubAgentLines } from "../src/ops/subagents";
import { makeHome, type TestHome } from "./helpers/bot-home";

const LANE = "agents-lane";
const LANE_ORIGIN = `jabbu/work/${LANE}`;
/** What omp writes into a transcript; the listing never parses it, only its size and write time count. */
const ASSISTANT = `${JSON.stringify({ type: "message", message: { role: "assistant" } })}\n`;
const USER = `${JSON.stringify({ type: "message", message: { role: "user" } })}\n`;
const bytes = (text: string): string => `${Buffer.byteLength(text, "utf8")}B`;
/** A fixed instant for mtimes: 2026-12-13T12:00:00Z is 21:00 KST the same day. */
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

describe("jabbu-pocket lanes agents", () => {
	let home: TestHome;
	let laneDir: string;
	let sessionFile: string;

	beforeEach(() => {
		home = makeHome("jabbu-lanes-agents-");
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		laneDir = sessionDirFor(join(home.dir, "sessions"), LANE_ORIGIN, 1);
		mkdirSync(laneDir, { recursive: true });
		sessionFile = join(laneDir, "lane.jsonl");
		writeFileSync(sessionFile, USER);
		store.insertLane({
			name: LANE,
			title: "agents test",
			threadRef: "C1:T11",
			originKey: LANE_ORIGIN,
			cwd: home.dir,
			sessionDir: laneDir,
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		store.newEpoch(LANE_ORIGIN, laneDir, undefined, sessionFile);
		store.close();
	});

	afterEach(() => home.remove());

	test("AC-1: the help names the subcommand; an unknown name exits 1 with one error line", async () => {
		expect(LANES_USAGE).toContain("lanes agents <lane|origin>");
		const err: string[] = [];
		const code = await lanesCommand(["agents", "no-such-lane"], home.dir, { error: (l) => err.push(l) });
		expect(code).toBe(1);
		expect(err).toEqual(["lanes agents: no lane or origin named no-such-lane"]);
	});

	test("AC-1: lists the session's sub-agent transcripts newest first, a nested one by its path", async () => {
		const stem = sessionFile.replace(/\.jsonl$/, "");
		mkdirSync(join(stem, "phase-1"), { recursive: true });
		const older = join(stem, "explore.jsonl");
		const newer = join(stem, "phase-1", "review.jsonl");
		writeFileSync(older, ASSISTANT);
		writeFileSync(newer, ASSISTANT + USER);
		utimesSync(older, new Date(T0), new Date(T0));
		utimesSync(newer, new Date(T0 + 60_000), new Date(T0 + 60_000));
		const out: string[] = [];
		const code = await lanesCommand(["agents", LANE], home.dir, {
			write: (l) => out.push(l),
			askDaemon: async () => ({ kind: "none" }),
		});
		expect(code).toBe(0);
		expect(out).toEqual([
			`session ${sessionFile} (no running child; the file the next child resumes)`,
			`하위 에이전트 2개 — lane ${LANE} (${LANE_ORIGIN})`,
			`• phase-1/review · 2026-12-13 21:01 · ${bytes(ASSISTANT + USER)}`,
			`• explore · 2026-12-13 21:00 · ${bytes(ASSISTANT)}`,
		]);
	});

	test("AC-1: the daemon's open file is the one listed, and a session without sub-agents says so", async () => {
		const epoch2 = sessionDirFor(join(home.dir, "sessions"), LANE_ORIGIN, 2);
		mkdirSync(join(epoch2, "run"), { recursive: true });
		const running = join(epoch2, "run.jsonl");
		writeFileSync(running, USER);
		const scout = join(epoch2, "run", "scout.jsonl");
		writeFileSync(scout, ASSISTANT);
		utimesSync(scout, new Date(T0), new Date(T0));
		const open = async (): Promise<DaemonAnswer> => ({ kind: "open", file: running });
		const listed: string[] = [];
		expect(await lanesCommand(["agents", LANE], home.dir, { write: (l) => listed.push(l), askDaemon: open })).toBe(0);
		expect(listed).toEqual([
			`session ${running} (open in the running child)`,
			`하위 에이전트 1개 — lane ${LANE} (${LANE_ORIGIN})`,
			`• scout · 2026-12-13 21:00 · ${bytes(ASSISTANT)}`,
		]);

		const empty: string[] = [];
		expect(
			await lanesCommand(["agents", LANE], home.dir, {
				write: (l) => empty.push(l),
				askDaemon: async () => ({ kind: "none" }),
			}),
		).toBe(0);
		expect(empty.at(-1)).toBe(`하위 에이전트 없음 — lane ${LANE} (${LANE_ORIGIN})`);
	});

	test("AC-1: a path that names no session file has no sub-agents", () => {
		expect(listSubAgents(join(home.dir, "not-a-session"))).toEqual([]);
		expect(renderSubAgentLines([], "lane x", "Asia/Seoul")).toEqual(["하위 에이전트 없음 — lane x"]);
	});
});
