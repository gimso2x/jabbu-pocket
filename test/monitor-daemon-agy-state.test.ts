import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyTranscriptFile } from "../src/dashboard/agy-conversation";
import { readPeerHealth } from "../src/dashboard/peer-health";
import { readAgyBlockedOverlay } from "../src/ops/usage-limits-agy";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const NOW = Date.parse("2026-01-15T00:00:00Z");
const LATER = NOW + 3_600_000;
const BOM = "\uFEFF";

const tempDir = useTempDirs();

const state = (current: string): string => JSON.stringify({ current, blocked: { "acct-b": LATER } });

/** A home holding `config` as config.json, plus the default quota-state file naming `acct-default`. */
function home(config: unknown, prefix = ""): string {
	const dir = tempDir("agy-state-");
	writeFileSync(join(dir, "config.json"), `${prefix}${JSON.stringify(config)}`);
	writeFileSync(join(dir, "agy-quota-state.json"), state("acct-default"));
	return dir;
}

/** What the dashboard shows for `dir`: the usage overlay and the bot's health row. */
function shown(dir: string) {
	const peer = { name: "bot-a", home: dir, workspaceDir: join(dir, "workspace"), timezone: "UTC" };
	return {
		overlay: readAgyBlockedOverlay(dir, [], NOW),
		account: readPeerHealth([peer], NOW)[0]?.agyAccount,
	};
}

const visible = (current: string) => ({
	overlay: { current, blocked: { "acct-b": LATER } },
	account: { current, blockedCount: 1 },
});

describe("agy state on the dashboard", () => {
	test("an omitted statePath reads the home's default quota-state file", () => {
		expect(shown(home({ agyAccounts: { dir: "/tmp/accounts" } }))).toEqual(visible("acct-default"));
	});

	test("a config.json with a BOM is still read", () => {
		const dir = home({}, BOM);
		const statePath = join(dir, "custom-state.json");
		writeFileSync(statePath, state("acct-custom"));
		writeFileSync(join(dir, "config.json"), `${BOM}${JSON.stringify({ agyAccounts: { statePath } })}`);
		expect(shown(dir)).toEqual(visible("acct-custom"));
	});

	test("an explicit statePath wins over the default file", () => {
		const dir = home({});
		const statePath = join(dir, "custom-state.json");
		writeFileSync(statePath, state("acct-custom"));
		writeFileSync(join(dir, "config.json"), JSON.stringify({ agyAccounts: { statePath } }));
		expect(shown(dir)).toEqual(visible("acct-custom"));
	});

	test("an explicit statePath that is missing or unusable does not fall back to the default file", () => {
		for (const statePath of [join(tempDir("agy-state-"), "absent.json"), "", 7]) {
			expect(shown(home({ agyAccounts: { statePath } }))).toEqual({ overlay: { blocked: {} }, account: undefined });
		}
	});

	test("without an agyAccounts block the default file is not read", () => {
		expect(shown(home({ dashboard: {} }))).toEqual({ overlay: { blocked: {} }, account: undefined });
	});

	test("an appDataPrefix in a config.json with a BOM locates the transcript", () => {
		const dir = home({ agyAccounts: { appDataPrefix: "custom-acct-" } }, BOM);
		const session = join(dir, "sessions", "s1");
		mkdirSync(session, { recursive: true });
		writeFileSync(
			join(session, "agy-conversation.json"),
			JSON.stringify({ conversationId: "conv-12345678", account: "acct1" }),
		);
		const geminiDir = join(dir, "gemini");
		const logs = join(geminiDir, "custom-acct-acct1", "brain", "conv-12345678", ".system_generated", "logs");
		mkdirSync(logs, { recursive: true });
		const transcript = join(logs, "transcript.jsonl");
		writeFileSync(transcript, "");
		expect(agyTranscriptFile(session, dir, { geminiDir })).toBe(transcript);
	});
});
