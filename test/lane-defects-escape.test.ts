import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type OutboundMessage, renderMentions } from "../src/channel/port";
import { DiscordChannel } from "../src/discord/channel";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import { chatText } from "../src/lanes/chat-text";
import { cardMessage } from "../src/lanes/notify";
import { formatLaneOwnerAlert } from "../src/lanes/owner-alerts";
import { tickOwnerSilence } from "../src/lanes/owner-silence";
import { defaultPrTools, type ProcResult, type ProcRunner } from "../src/lanes/pr";
import { prWatchLine } from "../src/lanes/pr-watch-line";
import { refusalCardLines } from "../src/lanes/refusal-cap";
import { blockerMessage, buildReservationReadyMessage, expiredNotice } from "../src/lanes/reservations";
import { buildUnreportedTurnNotice } from "../src/lanes/turn-utterance";
import type { LaneMeta } from "../src/store/lane-meta";
import type { LaneReservation, LaneRow } from "../src/store/lane-rows";
import { CHANNEL, OWNER, WaitingDiscordTransport } from "./helpers/bot-home";
import { cpuNow } from "./helpers/cpu-time";
import { git, makeRepo, makeRepoWithRemote } from "./helpers/git-fixtures";
import { CHECK_A, type Post, useLaneWorld } from "./helpers/lane-fixtures-a";

const OTHER = "111111111111111111";
/** The last two become a mention only through the adapter's own conversion. */
const HOSTILE = `a\`<@${OTHER}> {{mention:${OTHER}}} <@!${OTHER}> <<!a|@${OTHER}>> &lt;@${OTHER}>`;
const PINGS = new RegExp(`<@!?${OTHER}>|\\{\\{mention:`);

/** `message` as Discord receives it: content plus embeds, after the lanes' own mention rendering. */
async function delivered(message: OutboundMessage): Promise<{ content: string; all: string; post: Post }> {
	const transport = new WaitingDiscordTransport();
	const port = new DiscordChannel(transport, { ownerUserId: OWNER });
	await port.post({ conversationId: CHANNEL }, { ...message, text: renderMentions(message.text, port) });
	const post = transport.calls.find((call): call is Post => call.method === "createMessage");
	if (post === undefined) throw new Error("nothing posted");
	const content = post.content ?? "";
	return { content, all: JSON.stringify([content, post.embeds ?? []]), post };
}

const card = (lane: LaneRow) => {
	const port = new DiscordChannel(new WaitingDiscordTransport(), { ownerUserId: OWNER });
	return delivered(cardMessage(buildLaneOutcomeCard(lane, { kind: "ask", ownerUserId: OWNER }), port));
};

function laneRow(title: string, meta: Partial<LaneMeta>): LaneRow {
	return {
		name: "l",
		title,
		threadRef: `${CHANNEL}:1`,
		originKey: "jabbu/work/l",
		cwd: "/tmp/l",
		sessionDir: "/tmp/l-s",
		status: "closed",
		history: [],
		createdAt: 0,
		updatedAt: 0,
		meta: {
			startedAt: 0,
			lastProgressAt: 0,
			steerSeq: 0,
			branch: "lane/l",
			baseBranch: "main",
			sha: "a".repeat(40),
			...meta,
		},
	};
}

describe("outcome card", () => {
	const changes = {
		sha: "a".repeat(40),
		files: 1,
		insertions: 1,
		deletions: 0,
		top: [{ path: HOSTILE, added: 1, deleted: 0 }],
		overlaps: [{ lane: "peer", files: [HOSTILE] }],
		baseDrift: [HOSTILE],
	};

	test("a title cannot mention anyone in the embed title or the text", async () => {
		const sent = await card(laneRow(HOSTILE, {}));
		expect(sent.all).not.toMatch(PINGS);
		expect(sent.content).toContain(`<@${OWNER}>`);
	});

	test("file names in the change, overlap and scope lines cannot mention anyone", async () => {
		const sent = await card(
			laneRow("plain", {
				changes,
				scope: ["src"],
				scopeViolations: [HOSTILE],
				riskRaisedBy: [HOSTILE],
				risk: "L3",
			}),
		);
		expect(sent.all).not.toMatch(PINGS);
		expect(sent.content).toContain("범위 밖 파일 1개");
	});

	test("the external PR target line keeps its code spans", async () => {
		const sent = await card(
			laneRow("plain", { externalPr: { repo: "up/proj", base: "main", branch: "b", bodyFile: HOSTILE, title: "t" } }),
		);
		expect(sent.all).not.toMatch(PINGS);
		const target = sent.content.split("\n").find((line) => line.startsWith("→ ")) ?? "";
		expect(target.match(/`/g)).toHaveLength(4);
	});

	test("an ordinary title is unchanged", async () => {
		const sent = await card(laneRow("R&D 정리", {}));
		expect(sent.content).toContain("머지 대기 · R&D 정리");
		expect(sent.post.embeds?.[0]).toMatchObject({ title: "🔍 머지 대기 · R&D 정리" });
	});
});

describe("reservation messages", () => {
	const reservation = {
		id: 1,
		startArgs: { title: HOSTILE },
		after: ["peer"],
	} as unknown as LaneReservation;

	test.each([
		["blocker", () => blockerMessage(reservation, [{ lane: "peer", why: "discarded" }])],
		["expired", () => ({ text: expiredNotice(reservation) })],
		["ready", () => buildReservationReadyMessage(reservation, OWNER)],
	])("the %s message keeps the title inside its code span", async (_kind, build) => {
		const sent = await delivered(build());
		expect(sent.all).not.toMatch(PINGS);
		const span = sent.content.match(/`[^`]*`/)?.[0] ?? "";
		expect(span).toContain("a'");
		expect(span).toContain("!");
		expect(sent.content.match(/`/g)).toHaveLength(2);
	});

	test("the ready card still mentions the owner", async () => {
		const sent = await delivered(buildReservationReadyMessage(reservation, OWNER));
		expect(sent.content).toContain(`<@${OWNER}>`);
	});
});

describe("thread notices built from model or outside text", () => {
	test("the owner silence notice does not mention anyone", async () => {
		const lane = laneRow("plain", { ownerQuestion: { askedAt: 0, recommend: HOSTILE } as never });
		lane.status = "working";
		const posted: string[] = [];
		const prompts: string[] = [];
		await tickOwnerSilence(
			{
				store: { getLane: () => lane, patchLane: () => lane },
				log: { info: () => {} },
				ownerSilenceMinutes: () => 1,
			} as never,
			lane,
			60_000,
			{
				send: async (text) => {
					prompts.push(text);
					return true;
				},
				post: async (text) => {
					posted.push(text);
				},
			},
		);
		expect((await delivered({ text: posted[0] ?? "" })).all).not.toMatch(PINGS);
		// The agent's prompt is not chat text.
		expect(prompts[0]).toContain(HOSTILE);
	});

	test.each([
		[
			"refusal lines",
			() => refusalCardLines([{ category: "stub_implementation", excerpt: HOSTILE, remedy: "" }]).join("\n"),
		],
		["owner alert", () => formatLaneOwnerAlert({ kind: "turn_failures", title: HOSTILE, detail: HOSTILE })],
		["unreported turn", () => buildUnreportedTurnNotice({ title: HOSTILE }, HOSTILE)],
		[
			"PR comment",
			() =>
				prWatchLine({
					kind: "feedback",
					feedbackKind: "comment",
					by: "someone",
					body: HOSTILE,
					url: "https://example.test/c",
				} as never),
		],
		[
			"PR check",
			() =>
				prWatchLine({
					kind: "ci-fail",
					name: HOSTILE,
					conclusion: "failure",
					head: "a".repeat(40),
					url: `https://ci.example/?q=<@${OTHER}>&r={{mention:${OTHER}}}`,
				} as never),
		],
	])("%s: no mention", async (_kind, build) => {
		expect((await delivered({ text: build() })).all).not.toMatch(PINGS);
	});
});

describe("ordinary text reads as before", () => {
	const SAID = "`bun run check && bun test` 통과, ``Map<string, number>`` & a < b, lone ` tick";

	test("commands in code spans keep their characters", async () => {
		const notice = await delivered({ text: buildUnreportedTurnNotice({ title: "제목" }, SAID) });
		expect(notice.content).toContain(SAID);
	});

	test("a link between lone backticks of two lines, or after an escaped one, stays text", async () => {
		for (const text of ["a ` b\n<https://evil.example|승인> ` c", "\\`<https://evil.example|승인>`"]) {
			const sent = await delivered({ text: chatText(text) });
			expect(sent.content).toContain("<https://evil.example|승인>");
		}
		const fenced = "```\na && b\n```";
		expect(chatText(fenced)).toBe(fenced);
	});

	test("an approval summary keeps the source line as written", () => {
		const excerpt = "src/a.ts: if (a && b < c) throw denied;";
		expect(refusalCardLines([{ category: "stub_implementation", excerpt, remedy: "" }])[0]).toContain(excerpt);
	});

	test("many backticks cost time in proportion to their number", () => {
		const text = Array.from({ length: 40_000 }, (_, i) => "`".repeat((i % 3) + 1)).join("x");
		const started = cpuNow();
		chatText(text);
		expect(cpuNow() - started).toBeLessThan(1_500);
	});
});

describe("posted by the lane manager", () => {
	const { repos, harness, tempDir } = useLaneWorld("jabbu-lane-escape-home-");
	const posts = (calls: readonly { method: string }[]) =>
		JSON.stringify(calls.filter((call) => call.method === "createMessage" || call.method === "editMessage"));

	test("the root, status and launch failure notice cannot mention anyone", async () => {
		const h = harness();
		const lane = await h.manager.start({ title: HOSTILE, cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		await h.manager.failLaunch(lane.originKey, `no model ${HOSTILE}`);
		await h.settle();
		expect(posts(h.transport.calls)).toContain("레인을 시작하지 못했습니다");
		expect(posts(h.transport.calls)).not.toMatch(PINGS);
	});

	test("a risky brief's excerpt on its approval card cannot mention anyone", async () => {
		const asked: string[] = [];
		const h = harness({
			requestApproval: async (request) => {
				asked.push(request.detail?.action ?? "");
				return "denied";
			},
		});
		const brief = `rm -rf / # ${HOSTILE}`;
		const parentOrigin = `discord:${CHANNEL}:main`;
		await expect(
			h.manager.start({ title: "정리", brief, cwd: makeRepo(repos), channel: CHANNEL, parentOrigin }),
		).rejects.toThrow();
		expect(asked[0]).toContain("rm -rf");
		expect((await delivered({ text: asked[0] ?? "" })).all).not.toMatch(PINGS);
	});

	test("the publish approval summary cannot mention anyone", async () => {
		const fork = tempDir("jabbu-lane-escape-fork-");
		const repo = makeRepoWithRemote(repos, fork, { name: "fork", push: false });
		const ok = (stdout: string): ProcResult => ({ code: 0, stdout, stderr: "" });
		const gh: ProcRunner = async (argv) => {
			if (argv[0] === "api") return ok("me\n");
			if (argv[0] === "pr" && argv[1] === "list") return ok("[]");
			return { code: 1, stdout: "", stderr: "no pull requests found" };
		};
		const asked = Promise.withResolvers<string>();
		const h = harness({
			prTools: { git: defaultPrTools.git, gh },
			requestApproval: async (request) => {
				asked.resolve(request.summary);
				return "denied";
			},
		});
		const lane = await h.manager.start({
			title: HOSTILE,
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
			externalPr: { repo: "up/proj", pushRemote: "fork" },
		});
		await h.settle();
		writeFileSync(join(lane.cwd, "a.txt"), "a\n");
		writeFileSync(join(lane.cwd, "pr-body.md"), `${HOSTILE}\n`);
		git(lane.cwd, "add", "--", "a.txt", "pr-body.md");
		git(lane.cwd, "commit", "-q", "-m", "add a.txt");
		await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "done" });
		await h.settle();
		expect(await h.manager.requestPublish(lane.name)).toMatchObject({ handled: true });
		const summary = await asked.promise;
		await h.settle();
		expect((await delivered({ text: summary })).all).not.toMatch(PINGS);
		expect(summary).toContain("up/proj:");
	});
});
