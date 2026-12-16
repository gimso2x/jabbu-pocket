import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../src/log";
import { backgroundResumeLine, jabbuCli, PINNED_OWNER_DOCS_FILE, spawnSystemPrompt } from "../src/safety/prompt";
import { soulFilesOf } from "../src/safety/prompt-files";

const NOW = Date.parse("2026-11-11T08:00:00.000Z");
const MINUTE = 60_000;
const LANE = "jabbu/work/ac10-lane";
const DM = "discord/dm/200000000000000001";
const THREAD = "discord/ch/300000000000000001/t/400000000000000001";

describe("qa-aj AC-10: lane souls and English resume line", () => {
	let dir: string;
	let log: Logger;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-ac10-"));
		mkdirSync(join(dir, "workspace", "souls"), { recursive: true });
		writeFileSync(join(dir, "workspace", "soul.md"), "CHAT-SOUL-V1");
		const noop = () => {};
		log = { debug: noop, info: noop, warn: noop, error: noop };
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const sessionDir = (origin: string): string => join(dir, "sessions", encodeURIComponent(origin), "e1");

	function warmSession(dirPath: string): void {
		mkdirSync(dirPath, { recursive: true });
		const at = new Date(NOW - 5 * MINUTE).toISOString();
		const lines = [
			{ type: "session", id: "s1", timestamp: at },
			{
				type: "message",
				id: "a1",
				timestamp: at,
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-test",
					content: [{ type: "text", text: "ok" }],
					usage: { input: 10, cacheRead: 30_000, cacheWrite: 100 },
				},
			},
		];
		writeFileSync(
			join(dirPath, "2026-11-11T07-55-00-000Z_s1.jsonl"),
			`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
		);
	}

	const spawn = (origin: string): string => {
		const sd = sessionDir(origin);
		warmSession(sd);
		return spawnSystemPrompt({
			secretsDir: "/home/test/.jabbu/secrets",
			originKey: origin,
			sessionDir: sd,
			files: { ...soulFilesOf(dir), soul: join(dir, "workspace", "soul.md") },
			now: NOW,
			log,
		});
	};
	const laneSoul = (text: string): void => writeFileSync(join(dir, "workspace", "souls", "lane.md"), text);

	test("a warm lane session writes no sidecar and sees an edited souls/lane.md at once", () => {
		laneSoul("LANE-SOUL-V1");
		expect(spawn(LANE)).toContain("LANE-SOUL-V1");
		laneSoul("LANE-SOUL-V2");
		const second = spawn(LANE);
		expect(second).toContain("LANE-SOUL-V2");
		expect(second).not.toContain("LANE-SOUL-V1");
		expect(existsSync(join(sessionDir(LANE), PINNED_OWNER_DOCS_FILE))).toBe(false);
	});

	test("a chat origin keeps its pin while warm", () => {
		const first = spawn(DM);
		expect(first).toContain("CHAT-SOUL-V1");
		expect(existsSync(join(sessionDir(DM), PINNED_OWNER_DOCS_FILE))).toBe(true);
		writeFileSync(join(dir, "workspace", "soul.md"), "CHAT-SOUL-V2");
		const second = spawn(DM);
		expect(second).toContain("CHAT-SOUL-V1");
		expect(second).not.toContain("CHAT-SOUL-V2");
	});

	test("a lane without souls/lane.md gets no owner docs and no sidecar", () => {
		expect(spawn(LANE)).not.toContain("CHAT-SOUL-V1");
		expect(existsSync(join(sessionDir(LANE), PINNED_OWNER_DOCS_FILE))).toBe(false);
	});

	test("English DM and thread resume lines carry a runnable inject command", () => {
		const cli = jabbuCli({});
		const dm = backgroundResumeLine(DM, {}, "en") as string;
		expect(dm).toContain(`${cli} inject <exact value of this turn's header [inject 대상] line> --as-owner --text`);
		expect(dm).not.toContain("--followup-id");
		const thread = backgroundResumeLine(THREAD, {}, "en") as string;
		expect(thread).toContain(
			`${cli} inject <exact value of this turn's header [inject 대상] line> --as-owner --followup-id <id> --text`,
		);
		expect(thread).toContain("followup arm");
		expect(thread).toContain("disarm");
		expect(thread).toContain("notify");
	});
});
