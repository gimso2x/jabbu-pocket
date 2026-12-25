import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageRef, OutboundMessage, PostTarget } from "../src/channel/port";
import type { JabbuConfig } from "../src/config";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonReleaseNotice, handleReleaseUpdateClick } from "../src/daemon/daemon-release-notice";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { createLogger } from "../src/log";
import { CODE_ROLLBACK_JOURNAL } from "../src/ops/apply";
import {
	isNewerVersion,
	isStableReleaseTag,
	newestStableRelease,
	parseReleaseUpdateActionId,
	RELEASE_CHECK_EVERY_MS,
	RELEASE_CHECK_FIRST_MS,
	RELEASE_CHECK_RETRY_MS,
	RELEASE_NOTICE_FILE,
	RELEASE_UPDATE_ACTION,
	releaseNoticeText,
	releasePageUrl,
	releaseUpdateActionId,
} from "../src/ops/release-notice";
import type { RunResult } from "../src/ops/run-types";
import { redact } from "../src/redact";

const sha = (n: number): string => String(n).repeat(40).slice(0, 40);

describe("release-notice: model-free parts", () => {
	test("the newest stable tag wins by version, an annotated tag names its peeled commit, rc tags are skipped", () => {
		const listed = [
			`${sha(1)}\trefs/tags/v0.2.9`,
			`${sha(2)}\trefs/tags/v0.2.10`,
			`${sha(3)}\trefs/tags/v0.2.10^{}`,
			`${sha(4)}\trefs/tags/v0.3.0-rc.1`,
			`${sha(5)}\trefs/tags/notes`,
			"",
		].join("\n");
		expect(newestStableRelease(listed)).toEqual({ tag: "v0.2.10", commit: sha(3) });
		expect(newestStableRelease(`${sha(6)}\trefs/tags/v1.0.0-rc.2\n`)).toBeUndefined();
		expect(newestStableRelease("")).toBeUndefined();
	});

	test("versions compare numerically with or without v; anything not X.Y.Z is never newer", () => {
		expect(isNewerVersion("v0.2.21", "0.2.19")).toBe(true);
		expect(isNewerVersion("v0.2.10", "v0.2.9")).toBe(true);
		expect(isNewerVersion("v1.0.0", "0.9.99")).toBe(true);
		expect(isNewerVersion("v0.2.19", "0.2.19")).toBe(false);
		expect(isNewerVersion("v0.2.18", "0.2.19")).toBe(false);
		expect(isNewerVersion("v0.3.0-rc.1", "0.2.19")).toBe(false);
		expect(isNewerVersion("v0.3.0", "dev")).toBe(false);
	});

	test("the release page comes from a GitHub origin (https or ssh); another host has none", () => {
		const page = "https://github.com/o/jabbu-pocket/releases/tag/v0.2.21";
		for (const url of [
			"https://github.com/o/jabbu-pocket.git\n",
			"https://github.com/o/jabbu-pocket",
			"https://github.com/o/jabbu-pocket.GIT",
			"https://GITHUB.COM/o/jabbu-pocket",
			"https://user@github.com/o/jabbu-pocket.git",
			"https://github.com:443/o/jabbu-pocket.git",
			"git@github.com:o/jabbu-pocket.git",
			"git@github.com:/o/jabbu-pocket.git",
			"ssh://git@github.com/o/jabbu-pocket.git",
			"ssh://git@github.com:22/o/jabbu-pocket.git",
			"ssh://git@ssh.github.com:443/o/jabbu-pocket.git",
			"git://github.com/o/jabbu-pocket.git",
		]) {
			expect(releasePageUrl(url, "v0.2.21"), url).toBe(page);
		}
		expect(releasePageUrl("https://gitlab.com/o/jabbu-pocket.git", "v0.2.21")).toBeUndefined();
		expect(releasePageUrl("https://ssh.github.com/o/jabbu-pocket.git", "v0.2.21")).toBeUndefined();
		expect(releasePageUrl("file:///srv/git/jabbu.git", "v0.2.21")).toBeUndefined();
		expect(releasePageUrl("/srv/git/jabbu.git", "v0.2.21")).toBeUndefined();
	});

	test("the notice names both versions, the page when known and what the button does", () => {
		expect(releaseNoticeText("0.2.19", "v0.2.21", "https://x/releases/tag/v0.2.21")).toBe(
			"🆕 새 버전이 나왔습니다: v0.2.19 → v0.2.21\nhttps://x/releases/tag/v0.2.21\n버튼을 누르면 설치하고 재시작합니다.",
		);
		expect(releaseNoticeText("0.2.19", "v0.2.21", undefined)).toBe(
			"🆕 새 버전이 나왔습니다: v0.2.19 → v0.2.21\n버튼을 누르면 설치하고 재시작합니다.",
		);
	});

	test("release update action ids pin stable tags, keep legacy untagged compatibility and reject malformed tags", () => {
		expect(isStableReleaseTag("v0.2.21")).toBe(true);
		expect(isStableReleaseTag("v0.2.21-rc.1")).toBe(false);
		expect(isStableReleaseTag("0.2.21")).toBe(false);
		expect(releaseUpdateActionId("v0.2.21")).toBe(`${RELEASE_UPDATE_ACTION}:v0.2.21`);
		expect(() => releaseUpdateActionId("v0.2.21-rc.1")).toThrow(/invalid release tag/);
		expect(() => releaseUpdateActionId("--no-code-rollback")).toThrow(/invalid release tag/);
		expect(parseReleaseUpdateActionId(`${RELEASE_UPDATE_ACTION}:v0.2.21`)).toEqual({ tag: "v0.2.21" });
		expect(parseReleaseUpdateActionId(RELEASE_UPDATE_ACTION)).toEqual({});
		expect(parseReleaseUpdateActionId(`${RELEASE_UPDATE_ACTION}:`)).toBeUndefined();
		expect(parseReleaseUpdateActionId(`${RELEASE_UPDATE_ACTION}:v0.2.21-rc.1`)).toBeUndefined();
		expect(parseReleaseUpdateActionId(`${RELEASE_UPDATE_ACTION}:--no-code-rollback`)).toBeUndefined();
		expect(parseReleaseUpdateActionId("jabbu:approval:approve:c:1")).toBeUndefined();
	});
});

describe("release-notice: daemon check", () => {
	let root: string;
	let home: string;
	let repo: string;
	let gitDir: string;
	let now: number;
	let config: Partial<JabbuConfig>;
	let tags: string;
	let lsRemoteRc: number;
	let postOk: boolean;
	let posts: Array<{ target: PostTarget; msg: OutboundMessage }>;
	/** `<channel>|<text>` of each posted notice, after checking it carries the update button pinned to its tag. */
	const notices = (expectedTags: readonly string[] = ["v0.2.21"]): string[] =>
		posts.map(({ target, msg }, index) => {
			const tag = expectedTags[index] ?? expectedTags.at(-1) ?? "v0.2.21";
			expect(msg.buttons).toEqual([
				{ actionId: releaseUpdateActionId(tag), label: "⬆️ 업데이트", value: msg.text, style: "primary" },
			]);
			return `${target.conversationId}|${msg.text}`;
		});
	let commands: string[][];
	let notice: DaemonReleaseNotice;

	const run = async (cmd: string[]): Promise<RunResult> => {
		commands.push(cmd);
		const sub = cmd.slice(3).join(" ");
		if (sub === "ls-remote --tags origin v*")
			return { code: lsRemoteRc, stdout: tags, stderr: lsRemoteRc ? "boom" : "" };
		if (sub === "rev-parse --absolute-git-dir") return { code: 0, stdout: `${gitDir}\n`, stderr: "" };
		if (sub === "remote get-url origin")
			return { code: 0, stdout: "https://github.com/o/jabbu-pocket.git\n", stderr: "" };
		throw new Error(`unexpected command ${cmd.join(" ")}`);
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "jabbu-release-notice-"));
		home = join(root, "home");
		repo = join(root, "repo");
		gitDir = join(repo, ".git");
		mkdirSync(home);
		mkdirSync(gitDir, { recursive: true });
		writeFileSync(join(repo, "package.json"), JSON.stringify({ version: "0.2.19" }));
		now = Date.parse("2026-12-16T00:00:00Z");
		config = { homeDir: home, channels: { discord: { alertChannelId: "alert-channel" } } } as Partial<JabbuConfig>;
		tags = `${sha(1)}\trefs/tags/v0.2.19\n${sha(2)}\trefs/tags/v0.2.21\n`;
		lsRemoteRc = 0;
		postOk = true;
		posts = [];
		commands = [];
		const clock = { now: () => now };
		const port = {
			platform: "discord",
			post: async (target: PostTarget, msg: OutboundMessage) => {
				if (!postOk) throw new Error("discord 500");
				posts.push({ target, msg });
				return { platform: "discord", conversationId: target.conversationId, messageId: "900000000000000001" };
			},
		};
		const ctx = {
			options: { config: config as JabbuConfig } as DaemonOptions,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			adapters: new Map([["discord", {}]]),
			channels: { forConversation: (id: string) => ({ port, target: { conversationId: id } }) },
			store: {},
		} as unknown as DaemonContext;
		notice = new DaemonReleaseNotice(ctx, { repoDir: repo, pathEnv: "/usr/bin", run });
	});

	afterEach(async () => {
		await notice.idle();
		rmSync(root, { recursive: true, force: true });
	});

	/** One sweep beat at `at`, waiting for the check it started. */
	async function tickAt(at: number): Promise<void> {
		now = at;
		notice.maybeTick();
		await notice.idle();
	}

	const announced = (): unknown => JSON.parse(readFileSync(join(home, RELEASE_NOTICE_FILE), "utf8"));

	test("the first check waits RELEASE_CHECK_FIRST_MS, posts once per version, then checks daily", async () => {
		const start = now;
		await tickAt(start);
		await tickAt(start + RELEASE_CHECK_FIRST_MS - 1);
		expect(commands).toEqual([]);
		await tickAt(start + RELEASE_CHECK_FIRST_MS);
		expect(notices()).toEqual([
			"alert-channel|🆕 새 버전이 나왔습니다: v0.2.19 → v0.2.21\nhttps://github.com/o/jabbu-pocket/releases/tag/v0.2.21\n버튼을 누르면 설치하고 재시작합니다.",
		]);
		expect(announced()).toEqual({ announced: "v0.2.21" });
		expect(commands[0]?.slice(0, 3)).toEqual(["git", "-C", repo]);

		// Within the day nothing runs; the next day the same tag is not announced again.
		const checked = commands.length;
		await tickAt(start + RELEASE_CHECK_FIRST_MS + RELEASE_CHECK_EVERY_MS - 1);
		expect(commands).toHaveLength(checked);
		await tickAt(start + RELEASE_CHECK_FIRST_MS + RELEASE_CHECK_EVERY_MS);
		expect(commands.length).toBeGreaterThan(checked);
		expect(notices()).toHaveLength(1);

		// A newer tag the day after is announced.
		tags += `${sha(3)}\trefs/tags/v0.2.22\n`;
		await tickAt(start + RELEASE_CHECK_FIRST_MS + 2 * RELEASE_CHECK_EVERY_MS);
		const both = notices(["v0.2.21", "v0.2.22"]);
		expect(both).toHaveLength(2);
		expect(both[1]).toContain("v0.2.19 → v0.2.22");
		expect(announced()).toEqual({ announced: "v0.2.22" });
	});

	test("releaseNotice: false makes no request at all", async () => {
		config.releaseNotice = false;
		await tickAt(now);
		await tickAt(now + RELEASE_CHECK_FIRST_MS);
		expect(commands).toEqual([]);
		expect(notices()).toEqual([]);
	});

	test("no newer stable release: nothing is posted or recorded", async () => {
		tags = `${sha(1)}\trefs/tags/v0.2.19\n${sha(4)}\trefs/tags/v0.3.0-rc.1\n`;
		await tickAt(now);
		await tickAt(now + RELEASE_CHECK_FIRST_MS);
		expect(notices()).toEqual([]);
		expect(existsSync(join(home, RELEASE_NOTICE_FILE))).toBe(false);
	});

	test("the tag the code rollback came from is never announced", async () => {
		writeFileSync(
			join(gitDir, CODE_ROLLBACK_JOURNAL),
			JSON.stringify({ lastGood: sha(1), head: sha(2), stamp: "20261215-000000", home }),
		);
		await tickAt(now);
		await tickAt(now + RELEASE_CHECK_FIRST_MS);
		expect(notices()).toEqual([]);
		expect(existsSync(join(home, RELEASE_NOTICE_FILE))).toBe(false);
	});

	test("a failed ls-remote or post retries after RELEASE_CHECK_RETRY_MS and records nothing", async () => {
		const start = now;
		lsRemoteRc = 128;
		await tickAt(start);
		await tickAt(start + RELEASE_CHECK_FIRST_MS);
		expect(notices()).toEqual([]);

		lsRemoteRc = 0;
		postOk = false;
		await tickAt(start + RELEASE_CHECK_FIRST_MS + RELEASE_CHECK_RETRY_MS);
		expect(existsSync(join(home, RELEASE_NOTICE_FILE))).toBe(false);

		postOk = true;
		await tickAt(start + RELEASE_CHECK_FIRST_MS + 2 * RELEASE_CHECK_RETRY_MS);
		expect(notices()).toHaveLength(1);
		expect(announced()).toEqual({ announced: "v0.2.21" });
	});
});

describe("release-notice: update button", () => {
	const CHANNEL = "300000000000000001";
	const NOTICE_ID = "900000000000000001";
	const NOTICE = "🆕 새 버전이 나왔습니다: v0.2.19 → v0.2.21\n버튼을 누르면 설치하고 재시작합니다.";

	let edits: Array<{ ref: MessageRef; msg: OutboundMessage }>;
	let ephemeral: string[];
	let launches: Array<[string, string, string | undefined]>;
	let dmOrigins: Set<string>;

	const ctxOf = (): DaemonContext => {
		const clock = { now: () => 0 };
		const port = {
			platform: "discord",
			edit: async (ref: MessageRef, msg: OutboundMessage) => void edits.push({ ref, msg }),
		};
		return {
			log: createLogger({ sink: () => {}, clock, redact }),
			channels: { forConversation: (id: string) => ({ port, target: { conversationId: id } }) },
			store: { getOrigin: (key: string) => (dmOrigins.has(key) ? { originKey: key } : undefined) },
		} as unknown as DaemonContext;
	};

	const click = (answer: { text: string; launched: boolean }, tag?: string) =>
		handleReleaseUpdateClick(
			ctxOf(),
			async (origin, threadRef, launchedTag) => {
				launches.push([origin, threadRef, launchedTag]);
				return answer;
			},
			{
				channel: CHANNEL,
				messageTs: NOTICE_ID,
				value: NOTICE,
				...(tag === undefined ? {} : { tag }),
				replyEphemeral: (text) => void ephemeral.push(text),
			},
		);

	beforeEach(() => {
		edits = [];
		ephemeral = [];
		launches = [];
		dmOrigins = new Set();
	});

	test("a launched update redraws the notice with the answer and without the button; the notice is the report thread", async () => {
		await click({ text: "🔄 업데이트를 접수했습니다(update-x).", launched: true }, "v0.2.21");
		expect(launches).toEqual([[`discord/ch/${CHANNEL}`, `${CHANNEL}:${NOTICE_ID}`, "v0.2.21"]]);
		expect(edits).toEqual([
			{
				ref: { platform: "discord", conversationId: CHANNEL, messageId: NOTICE_ID },
				msg: { text: `${NOTICE}\n🔄 업데이트를 접수했습니다(update-x).`, buttons: [] },
			},
		]);
		expect(ephemeral).toEqual([]);
	});

	test("a refused update keeps the button and tells only the owner why", async () => {
		await click({ text: "이미 재시작이 진행 중입니다(apply-x)", launched: false });
		expect(launches).toEqual([[`discord/ch/${CHANNEL}`, `${CHANNEL}:${NOTICE_ID}`, undefined]]);
		expect(edits).toEqual([]);
		expect(ephemeral).toEqual(["이미 재시작이 진행 중입니다(apply-x)"]);
	});

	test("a notice in the owner's DM reports to the DM origin", async () => {
		dmOrigins.add(`discord/dm/${CHANNEL}`);
		await click({ text: "🔄", launched: true });
		expect(launches).toEqual([[`discord/dm/${CHANNEL}`, `${CHANNEL}:${NOTICE_ID}`, undefined]]);
	});
});
