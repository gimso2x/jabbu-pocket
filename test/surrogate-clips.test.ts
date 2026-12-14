import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { oneLine } from "../src/channel/text";
import { summarizeEntry } from "../src/cli/session-lines";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { peerThreadTitle } from "../src/discord/peer-thread";
import { AUDIT_CMD_CHARS, createDispatchAudit } from "../src/dispatch/audit";
import { critiquePrompt } from "../src/dispatch/council";
import { createLogger } from "../src/log";
import { maskCheckErrorMessage } from "../src/monitors/monitor-text";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { cardMessage } from "../src/tasks/notify";
import { CHANNEL, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// A cap that lands between the halves of an emoji must drop the whole emoji: a lone high surrogate in a prompt line or a
// notice is rejected by JSON consumers downstream (a provider answers 400 "no low surrogate").
describe("surrogate-clips", () => {
	const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	describe("caps never split a surrogate pair", () => {
		test("oneLine cuts before the emoji that straddles the cap", () => {
			const out = oneLine(`${"a".repeat(9)}😀tail`, 10);
			expect(out).toBe("a".repeat(9));
			expect(LONE_SURROGATE.test(out)).toBe(false);
			expect(oneLine(`${"a".repeat(8)}😀tail`, 10)).toBe(`${"a".repeat(8)}😀`);
		});
	});
});

describe("surrogate-cuts", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	test("a display cut that lands inside an emoji drops the whole emoji, not half of it", () => {
		expect(maskCheckErrorMessage(`${"x".repeat(119)}😀tail`)).not.toMatch(LONE);
		expect(peerThreadTitle(`${"a".repeat(99)}😀😀`)).not.toMatch(LONE);
		const line = summarizeEntry(
			{ type: "message", message: { role: "user", content: `${"x".repeat(198)}😀tail` } },
			"UTC",
		);
		expect(line.join("\n")).not.toMatch(LONE);
		expect(critiquePrompt("q", "A", [{ label: "B", text: `${"x".repeat(5_999)}😀tail` }])).not.toMatch(LONE);
	});
});

describe("surrogate-audit-cmd", () => {
	test("a clipped audit command never ends in a lone surrogate", () => {
		const lines: string[] = [];
		const audit = createDispatchAudit({
			homeDir: "/unused",
			log: { warn: () => {} },
			sink: (line) => lines.push(line),
		});
		audit.record(["echo", `${"a".repeat(AUDIT_CMD_CHARS - 6)}😀tail`], { code: 0, timedOut: false }, 1);
		const entry = JSON.parse(lines[0] ?? "{}") as { cmd: string };
		expect(entry.cmd.isWellFormed()).toBe(true);
		expect(entry.cmd.endsWith("…")).toBe(true);
	});
});

// The inject marker echoes a 120-unit preview of the owner text. An emoji straddling the cut must not leave a lone
// surrogate in the posted marker.
describe("surrogate-inject-preview", () => {
	const DISCORD_DM = "123456789012345678"; // gitleaks:allow (fake snowflake)

	let home: TestHome;
	let daemon: Daemon;
	let discord: WaitingDiscordTransport;

	beforeEach(async () => {
		home = makeHome("jabbu-inject-surrogate-");
		discord = new WaitingDiscordTransport();
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }))],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	describe("inject preview clip", () => {
		test("an emoji across the 120-unit cut is dropped whole, not split", async () => {
			const text = `${"a".repeat(119)}😀 끝`;
			const { nonce } = await daemon.inject({ origin: `discord/dm/${DISCORD_DM}`, asOwner: true, text });
			const marker = discord.posts((body) => body.startsWith(`🧪 inject ${nonce}`))[0];
			expect(marker?.content).toBe(`🧪 inject ${nonce}\n> ${"a".repeat(119)}…`);
			expect((marker?.content ?? "").isWellFormed()).toBe(true);
		});
	});
});

describe("surrogate-lane-clips", () => {
	// A cap that lands inside an emoji must drop the whole pair, never leave a lone high surrogate.
	const loneHigh = (text: string) => {
		const last = text.charCodeAt(text.length - 1);
		return last >= 0xd800 && last <= 0xdbff;
	};

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-surrogate-lane-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("lane title and milestone caps never end in a lone high surrogate", async () => {
		const h = laneHarness(home.dir);
		const lane = await h.manager.start({
			title: `${"a".repeat(119)}😀tail`,
			cwd: makeRepo(repos),
			channel: CHANNEL,
		});
		await h.settle();
		expect(lane.title.length).toBeLessThanOrEqual(120);
		expect(loneHigh(lane.title)).toBe(false);
		await h.manager.progress(lane.originKey, `${"b".repeat(299)}😀tail`, { needsOwner: true });
		const milestone = h.store.getLane(lane.name)?.meta.milestone ?? "";
		expect(milestone.length).toBeGreaterThan(0);
		expect(loneHigh(milestone)).toBe(false);
		h.close();
	});
});

describe("surrogate-task-card", () => {
	const port = { mentionUser: (id: string) => `<@${id}>` };

	test("a task card body cut at the cap never ends in a lone surrogate", () => {
		const body = `${"a".repeat(2998)}😀tail`;
		const message = cardMessage({ text: "t", title: "T", body }, port);
		expect(message.body?.isWellFormed()).toBe(true);
		expect(message.body?.endsWith("…")).toBe(true);
	});
});
