import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	ApprovalBroker,
	type ApprovalResult,
	type ApprovalStore,
	approvalActionId,
	parseApprovalActionId,
} from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ApprovalRetryHarness, ASK_THREAD, actionIds, contextText, ESC } from "./helpers/approval-retry";
import { ManualTimers } from "./helpers/approval-timers";
import { BOT, CHANNEL, GUILD, hasButtons, OWNER, OWNER_DM, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";

// Approval cards in the asking thread: the escalation card stays the
// canonical one, a mirror card with the same buttons lands in the asking thread, one decision settles both, and a
// timed-out card offers `다시 요청`. Broker tests drive timeouts with manual timers; daemon tests click through the
// Discord adapter. Waits are on transport calls and log lines (bounded), never sleeps.
describe("approval-in-thread", () => {
	const REQ = CHANNEL;
	const THREAD = "700000000000000077";
	const WAIT_MS = 4_000;
	const ROW_1 = "900000000000000101";
	const ROW_2 = "900000000000000102";
	const ROW_3 = "900000000000000103";
	const ROW_4 = "900000000000000104";
	const MIRROR_ID = "900000000000000108";

	type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;
	type Update = Extract<FakeDiscordCall, { method: "editMessage" }>;

	/** The id a post is answered under: the message it replies to (a thread in a server channel), if any. */
	const threadOf = (post: Post): string | undefined => post.messageReference?.messageId;
	const textOf = (post: Post | Update | undefined): string => post?.content ?? "";

	/** Fake transport whose calls wake bounded waiters; `failMirror` makes the mirror card post (thread + buttons) fail. */
	class WatchTransport extends WaitingDiscordTransport {
		failMirror = false;
		readonly #waiters = new Set<() => void>();

		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			if (this.failMirror && args.messageReference !== undefined && hasButtons(args.components)) {
				throw new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001);
			}
			const result = await super.createMessage(args);
			this.#wake();
			return result;
		}

		override async editMessage(args: EditMessageArgs): Promise<void> {
			await super.editMessage(args);
			this.#wake();
		}

		#wake(): void {
			for (const waiter of [...this.#waiters]) waiter();
		}

		edits(channel: string, messageId: string): Update[] {
			return this.calls.filter(
				(call): call is Update =>
					call.method === "editMessage" && call.channelId === channel && call.messageId === messageId,
			);
		}

		until(done: () => boolean, what: string): Promise<void> {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const check = () => {
				if (!done()) return;
				clearTimeout(timer);
				this.#waiters.delete(check);
				resolve();
			};
			const timer = setTimeout(() => {
				this.#waiters.delete(check);
				reject(new Error(`timed out waiting for ${what}`));
			}, WAIT_MS);
			this.#waiters.add(check);
			check();
			return promise;
		}
	}

	describe("broker: mirror card in the asking thread", () => {
		let dir: string;
		let store: Store;
		let transport: WatchTransport;
		let timers: ManualTimers;
		let lines: string[];
		let logWaiters: Set<() => void>;

		/** Resolves once a log line matches (bounded): the broker logs `approval_mirrored` after recording the mirror. */
		function untilLog(match: RegExp): Promise<void> {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const check = () => {
				if (!lines.some((line) => match.test(line))) return;
				clearTimeout(timer);
				logWaiters.delete(check);
				resolve();
			};
			const timer = setTimeout(() => {
				logWaiters.delete(check);
				reject(new Error(`timed out waiting for ${match}`));
			}, WAIT_MS);
			logWaiters.add(check);
			check();
			return promise;
		}

		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "jabbu-approval-thread-"));
			store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
			transport = new WatchTransport();
			transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
			transport.setChannel({ id: REQ, type: 0, guildId: GUILD });
			timers = new ManualTimers();
			lines = [];
			logWaiters = new Set();
		});

		afterEach(() => {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		});

		/** `null`: no escalation channel configured. */
		function broker(escalationChannel: string | null = ESC): ApprovalBroker {
			return new ApprovalBroker({
				timezone: "Asia/Seoul",
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				ownerUserId: OWNER,
				escalationChannel: escalationChannel === null ? undefined : { discord: escalationChannel },
				log: createLogger({
					sink: (line) => {
						lines.push(line);
						for (const waiter of [...logWaiters]) waiter();
					},
					clock: { now: () => 0 },
					redact,
				}),
				store: store as unknown as ApprovalStore,
				clock: { now: () => 2_000 },
				timers,
			});
		}

		const origin = { originKey: `discord/ch/${REQ}/t/${THREAD}`, channel: REQ, threadTs: THREAD };
		const detail = { action: "git push --force origin main", impact: "main 이력이 바뀜" };
		const canonicalPost = () => transport.posts().find((p) => p.channelId === ESC && threadOf(p) === undefined);
		const mirrorPost = () => transport.posts().find((p) => p.channelId === REQ && threadOf(p) === THREAD);

		/** Asks with an origin thread and waits until both cards are up; returns the canonical and mirror ts. */
		async function askInThread(b: ApprovalBroker, signal?: AbortSignal) {
			const result = b.ask(REQ, "force push main\n자세히", { origin, detail, signal });
			await untilLog(/event=approval_mirror(ed|_failed) /);
			const canonical = canonicalPost();
			if (canonical === undefined) throw new Error("no canonical card");
			return { result, canonicalTs: canonical.id, mirrorTs: mirrorPost()?.id };
		}

		test("AC-1: the mirror card lands in the asking thread with the same title and fields, buttons carrying the canonical key, no owner mention; the row records mirror_ref", async () => {
			const b = broker();
			const { result, canonicalTs, mirrorTs } = await askInThread(b);
			const canonical = canonicalPost() as Post;
			const mirror = mirrorPost() as Post;
			expect(textOf(canonical).split("\n")[0]).toBe(`🔐 승인 요청 <@${OWNER}>`);
			expect(JSON.stringify(transport.edits(ESC, canonicalTs).at(-1)?.embeds)).toContain(`<@${OWNER}>`);
			expect(textOf(mirror)).not.toContain(`<@${OWNER}>`);
			expect(JSON.stringify(mirror.embeds)).not.toContain(`<@${OWNER}>`);
			expect(JSON.stringify(mirror.embeds)).not.toContain("요청 위치");
			// Same header and field section as the canonical card.
			const canonicalEmbed = transport.edits(ESC, canonicalTs).at(-1)?.embeds?.[0] as {
				title?: string;
				fields?: unknown;
			};
			const mirrorEmbed = mirror.embeds?.[0] as { title?: string; fields?: unknown };
			expect(mirrorEmbed.title).toEqual(canonicalEmbed.title);
			expect(mirrorEmbed.fields).toEqual(canonicalEmbed.fields);
			expect(actionIds(mirror.components)).toEqual([
				approvalActionId("approve", ESC, canonicalTs),
				approvalActionId("deny", ESC, canonicalTs),
			]);
			expect(contextText(mirror.embeds)).toContain("버튼으로 답해 주세요(이 스레드의 글 답장은 승인으로 세지 않음)");
			expect(contextText(mirror.embeds)).toContain(`https://discord.com/channels/${GUILD}/${ESC}/${canonicalTs}`);
			expect(b.handleAction({ actionId: approvalActionId("approve", ESC, canonicalTs), userId: OWNER })).toBe(true);
			expect(await result).toBe("approved");
			expect(store.getApproval(`${ESC}:${canonicalTs}`)?.mirrorRef).toBe(`${REQ}:${mirrorTs}`);
			// No pointer line once the mirror is up.
			expect(transport.posts((text) => text.startsWith("🔐 승인 요청을"))).toHaveLength(0);
		});

		test("AC-1: a failed mirror post falls back to the pointer line; the row keeps no mirror_ref", async () => {
			transport.failMirror = true;
			const b = broker();
			const { result, canonicalTs } = await askInThread(b);
			await transport.until(() => transport.posts((text) => text.startsWith("🔐 승인 요청을")).length > 0, "pointer");
			const pointers = transport.posts((text) => text.startsWith("🔐 승인 요청을"));
			expect(pointers).toHaveLength(1);
			expect(pointers[0]).toMatchObject({ channelId: REQ, messageReference: { messageId: THREAD } });
			expect(textOf(pointers[0])).toStartWith(`🔐 승인 요청을 <#${ESC}>에 올렸습니다 — force push main`);
			expect(hasButtons(pointers[0]?.components)).toBe(false);
			expect(store.getApproval(`${ESC}:${canonicalTs}`)?.mirrorRef).toBeNull();
			b.handleAction({ actionId: approvalActionId("deny", ESC, canonicalTs), userId: OWNER });
			expect(await result).toBe("denied");
		});

		test("AC-2: no origin, an origin without a thread, no escalation channel or the escalation channel itself: one card, no mirror", async () => {
			const settleAll = async (pending: Promise<ApprovalResult>) => {
				await transport.until(
					() => transport.calls.some((c) => c.method === "editMessage" && hasButtons(c.components)),
					"buttons",
				);
				timers.fireAll();
				await pending;
			};
			// No origin: the card stays in the request channel, nothing else is posted.
			await settleAll(broker().ask(REQ, "a"));
			expect(transport.posts().map((p) => [p.channelId, threadOf(p)])).toEqual([[REQ, undefined]]);

			// An origin without a thread (channel top level): the escalation card + today's pointer line, no mirror.
			transport.calls.length = 0;
			const top = broker();
			const pendingTop = top.ask(REQ, "b", { origin: { originKey: `discord/ch/${REQ}`, channel: REQ } });
			await transport.until(() => transport.posts((text) => text.startsWith("🔐 승인 요청을")).length > 0, "pointer");
			expect(transport.posts().map((p) => [p.channelId, threadOf(p), hasButtons(p.components)])).toEqual([
				[ESC, undefined, false],
				[REQ, undefined, false],
			]);
			timers.fireAll();
			await pendingTop;

			// No escalation channel, and an escalation channel equal to the request channel: one card in the thread's channel.
			for (const escalation of [null, REQ]) {
				transport.calls.length = 0;
				const b = broker(escalation);
				await settleAll(b.ask(REQ, "c", { origin }));
				expect(transport.posts().map((p) => p.channelId)).toEqual([REQ]);
				expect(transport.posts((text) => text.startsWith("🔐 승인 요청을"))).toHaveLength(0);
			}
		});

		test("AC-3: a mirror click and a canonical click settle once; the second click only logs", async () => {
			const b = broker();
			const { result, canonicalTs } = await askInThread(b);
			const approve = approvalActionId("approve", ESC, canonicalTs);
			// The mirror's button carries the canonical key, so a mirror click is this very call.
			expect(actionIds(mirrorPost()?.components)[0]).toBe(approve);
			expect(b.handleAction({ actionId: approve, userId: OWNER })).toBe(true);
			expect(b.handleAction({ actionId: approve, userId: OWNER })).toBe(false);
			expect(await result).toBe("approved");
			expect(store.getApproval(`${ESC}:${canonicalTs}`)?.status).toBe("approved");
			expect(lines.filter((l) => l.includes("event=approval_click "))).toHaveLength(1);
			expect(lines.some((l) => l.includes("reason=already_decided"))).toBe(true);
		});

		test("AC-3: two clicks at once (mirror + canonical) decide the ledger once", async () => {
			const b = broker();
			const { result, canonicalTs } = await askInThread(b);
			const approve = approvalActionId("approve", ESC, canonicalTs);
			const deny = approvalActionId("deny", ESC, canonicalTs);
			const clicks = await Promise.all([
				Promise.resolve().then(() => b.handleAction({ actionId: approve, userId: OWNER })),
				Promise.resolve().then(() => b.handleAction({ actionId: deny, userId: OWNER })),
			]);
			expect(clicks).toEqual([true, false]);
			expect(await result).toBe("approved");
			expect(store.getApproval(`${ESC}:${canonicalTs}`)?.status).toBe("approved");
			expect(lines.filter((l) => l.includes("event=approval_click "))).toHaveLength(1);
			expect(
				lines.filter((l) => l.includes("reason=already_decided") || l.includes("reason=ledger_not_pending")),
			).toHaveLength(1);
		});

		for (const [name, act, line] of [
			[
				"approve",
				(b: ApprovalBroker, key: string) =>
					b.handleAction({ actionId: approvalActionId("approve", ESC, key.split(":")[1] ?? ""), userId: OWNER }),
				"✅ 승인됨",
			],
			[
				"deny",
				(b: ApprovalBroker, key: string) =>
					b.handleAction({ actionId: approvalActionId("deny", ESC, key.split(":")[1] ?? ""), userId: OWNER }),
				"⛔ 거절됨",
			],
			[
				"replied",
				(b: ApprovalBroker, key: string) => b.handleCardReply({ approvalId: key, ts: "9.9", text: "그 브랜치만" }),
				"💬 답장으로 처리됨: 그 브랜치만",
			],
		] as const) {
			test(`AC-4/AC-5: ${name} redraws canonical and mirror with the same result line, no buttons`, async () => {
				const b = broker();
				const { result, canonicalTs, mirrorTs } = await askInThread(b);
				act(b, `${ESC}:${canonicalTs}`);
				await result;
				const canonical = transport.edits(ESC, canonicalTs).at(-1);
				const mirror = transport.edits(REQ, mirrorTs ?? "").at(-1);
				expect(contextText(canonical?.embeds)).toContain(line);
				expect(contextText(mirror?.embeds)).toBe(contextText(canonical?.embeds));
				expect(actionIds(canonical?.components)).toEqual([]);
				expect(actionIds(mirror?.components)).toEqual([]);
			});
		}

		test("AC-4/AC-5: an aborted wait redraws both cards with the abort line and no button", async () => {
			const controller = new AbortController();
			const b = broker();
			const { result, canonicalTs, mirrorTs } = await askInThread(b, controller.signal);
			controller.abort();
			expect(await result).toBe("denied");
			const canonical = transport.edits(ESC, canonicalTs).at(-1);
			const mirror = transport.edits(REQ, mirrorTs ?? "").at(-1);
			expect(contextText(canonical?.embeds)).toContain("기다리던 작업이 중단돼 만료됨");
			expect(contextText(mirror?.embeds)).toBe(contextText(canonical?.embeds));
			expect(actionIds(canonical?.components)).toEqual([]);
			expect(actionIds(mirror?.components)).toEqual([]);
		});

		test("AC-5: a timed-out card keeps one `다시 요청` button on both cards, carrying the canonical key", async () => {
			const b = broker();
			const { result, canonicalTs, mirrorTs } = await askInThread(b);
			timers.fireAll();
			expect(await result).toBe("timeout");
			const retry = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
			const canonical = transport.edits(ESC, canonicalTs).at(-1);
			const mirror = transport.edits(REQ, mirrorTs ?? "").at(-1);
			expect(actionIds(canonical?.components)).toEqual([retry]);
			expect(actionIds(mirror?.components)).toEqual([retry]);
			expect(contextText(mirror?.embeds)).toBe(contextText(canonical?.embeds));
			expect(contextText(canonical?.embeds)).toContain("⌛ 시간 초과: 거절로 처리됨");
			expect(store.getApproval(`${ESC}:${canonicalTs}`)?.status).toBe("expired");
			// The broker leaves the retry click to the daemon.
			expect(parseApprovalActionId(retry)).toEqual({ decision: "retry", channel: ESC, ts: canonicalTs });
			expect(b.handleAction({ actionId: retry, userId: OWNER })).toBe(false);
		});

		test("AC-5: a timed-out card with no asking thread gets no retry button", async () => {
			const b = broker(null);
			const pending = b.ask(REQ, "d");
			await transport.until(
				() => transport.calls.some((c) => c.method === "editMessage" && hasButtons(c.components)),
				"buttons",
			);
			timers.fireAll();
			expect(await pending).toBe("timeout");
			const card = transport.posts()[0] as Post;
			expect(actionIds(transport.edits(REQ, card.id).at(-1)?.components)).toEqual([]);
		});

		test("AC-4/AC-5: a restart expiry redraws the mirror of rows that recorded one; old rows only their card; retry only with an asking thread", async () => {
			const row = (id: string, summary: string, threadRef?: string) =>
				store.createApproval({
					approvalId: `${ESC}:${id}`,
					channel: ESC,
					messageTs: id,
					summary,
					createdAt: 1_000,
					expiresAt: 999_000,
					...(threadRef === undefined ? {} : { originKey: origin.originKey, originThreadRef: threadRef }),
				});
			row(ROW_1, "with mirror", `${REQ}:${THREAD}`);
			expect(store.setApprovalMirrorRef(`${ESC}:${ROW_1}`, `${REQ}:${MIRROR_ID}`)).toBe(true);
			row(ROW_2, "old row", `${REQ}:${THREAD}`);
			row(ROW_3, "no thread");
			row(ROW_4, "❓ 질문 카드", `${REQ}:${THREAD}`);
			expect(await broker().expireStale(false)).toBe(4);
			const retryOf = (ts: string) => [`jabbu:approval:retry:${ESC}:${ts}`];
			expect(actionIds(transport.edits(ESC, ROW_1).at(-1)?.components)).toEqual(retryOf(ROW_1));
			expect(actionIds(transport.edits(REQ, MIRROR_ID).at(-1)?.components)).toEqual(retryOf(ROW_1));
			expect(transport.edits(REQ, MIRROR_ID).at(-1)?.content).toBe(transport.edits(ESC, ROW_1).at(-1)?.content);
			expect(actionIds(transport.edits(ESC, ROW_2).at(-1)?.components)).toEqual(retryOf(ROW_2));
			expect(actionIds(transport.edits(ESC, ROW_3).at(-1)?.components)).toEqual([]);
			expect(actionIds(transport.edits(ESC, ROW_4).at(-1)?.components)).toEqual([]);
			// Only the first row has a mirror: five edits in all, one per card.
			expect(transport.calls.filter((c) => c.method === "editMessage")).toHaveLength(5);
			// mirror_ref is written only on a pending row.
			expect(store.setApprovalMirrorRef(`${ESC}:${ROW_2}`, `${REQ}:900000000000000199`)).toBe(false);
		});

		test("AC-5: a restart expiry edits the mirror in its thread, not the parent channel, with a cold message cache", async () => {
			transport.setChannel({ id: THREAD, type: 11, parentId: REQ, guildId: GUILD });
			const b = broker();
			const result = b.ask(REQ, "force push main\n자세히", { origin, detail });
			await untilLog(/event=approval_mirror(ed|_failed) /);
			const canonical = canonicalPost();
			if (canonical === undefined) throw new Error("no canonical card");
			const canonicalTs = canonical.id;
			const mirror = transport.posts().find((p) => p.channelId === THREAD);
			if (mirror === undefined) throw new Error("no mirror card in the thread");
			const mirrorTs = mirror.id;
			// Restart: a fresh broker over the same store has an empty message cache.
			const rebooted = broker();
			expect(await rebooted.expireStale(false)).toBe(1);
			const retry = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
			expect(actionIds(transport.edits(THREAD, mirrorTs).at(-1)?.components)).toEqual([retry]);
			expect(transport.edits(REQ, mirrorTs)).toHaveLength(0);
			expect(actionIds(transport.edits(ESC, canonicalTs).at(-1)?.components)).toEqual([retry]);
			timers.fireAll();
			expect(await result).toBe("timeout");
		});

		test("AC-5: a restart expiry edits a choice card in its thread, not the parent channel, with a cold message cache", async () => {
			transport.setChannel({ id: THREAD, type: 11, parentId: REQ, guildId: GUILD });
			const b = broker();
			await b.choose(origin, { text: "❓ 배포 방식을 고르세요", buttons: ["blue-green", "canary"], fallback: "취소" });
			const card = transport.posts().find((p) => p.channelId === THREAD);
			if (card === undefined) throw new Error("no choice card in the thread");
			const cardTs = card.id;
			// Restart: a fresh broker over the same store has an empty message cache.
			const rebooted = broker();
			expect(await rebooted.expireStale(false)).toBe(1);
			// The first THREAD edit attaches the buttons; the last one is the restart expiry.
			const expiry = transport.edits(THREAD, cardTs).at(-1);
			expect(transport.edits(REQ, cardTs)).toHaveLength(0);
			expect(textOf(expiry)).toContain("배포 방식");
			expect(textOf(expiry)).toContain("만료됨");
			expect(actionIds(expiry?.components)).toEqual([]);
		});

		test("AC-6: a reply in the boot window — a pending row with no live waiter — routes instead of settling", async () => {
			const b = broker();
			const { result, canonicalTs } = await askInThread(b);
			const key = `${ESC}:${canonicalTs}`;
			expect(store.getApproval(key)?.status).toBe("pending");
			// Restart: a fresh broker over the same store has no live waiter for the row.
			const rebooted = broker();
			expect(rebooted.handleCardReply({ approvalId: key, ts: "9.9", text: "그 브랜치만" })).toEqual({
				kind: "route",
				originKey: origin.originKey,
			});
			// The reply settled nothing, so the ledger still says pending and the boot sweep can expire the row.
			expect(store.getApproval(key)?.status).toBe("pending");
			expect(await rebooted.expireStale(false)).toBe(1);
			expect(store.getApproval(key)?.status).toBe("expired");
			// The asking turn died with the restart; the reply never resolves it — the timeout does.
			timers.fireAll();
			expect(await result).toBe("timeout");
		});
	});

	describe("daemon: 다시 요청 on a timed-out approval card", () => {
		const DM = OWNER_DM;
		const ORIGIN = `discord/dm/${DM}`;
		const MISSING_CARD = "900000000000009999";
		let h: ApprovalRetryHarness;

		beforeEach(async () => {
			h = await ApprovalRetryHarness.start({ prefix: "jabbu-approval-retry-" });
		});

		afterEach(() => h.stop());

		test("AC-6: a retry click puts one 🔘 marker and one owner '다시 요청: …' in the asking thread and redraws both cards without buttons", async () => {
			const { canonicalTs, mirrorTs } = await h.seed();
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
			expect(h.markers()).toHaveLength(1);
			expect(h.markers()[0]).toMatchObject({ channelId: DM, messageReference: { messageId: ASK_THREAD } });
			const inbound = h.retryInbounds();
			expect(inbound).toHaveLength(1);
			// A Discord DM has no threads: the owner message is its own thread root, anchored on the marker it follows.
			expect(inbound[0]).toMatchObject({ originKey: ORIGIN, threadRef: `${DM}:${h.markers()[0]?.id}` });
			expect(inbound[0]?.textRef).toContain("jabbu_request_approval");
			for (const [channel, ts] of [
				[ESC, canonicalTs],
				[DM, mirrorTs],
			] as const) {
				const edit = h.lastEdit(channel, ts);
				expect(actionIds(edit?.components)).toEqual([]);
				expect(contextText(edit?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
			}
			expect(h.logs.some((l) => l.includes("event=action_ignored"))).toBe(false);
		});

		test("AC-6: canonical and mirror clicked at once: one inbound, the second is a logged duplicate", async () => {
			const { canonicalTs, mirrorTs } = await h.seed();
			await Promise.all([
				h.retry(canonicalTs, { channel: ESC, ts: canonicalTs }),
				h.retry(canonicalTs, { channel: DM, ts: mirrorTs }),
			]);
			expect(h.markers()).toHaveLength(1);
			expect(h.retryInbounds()).toHaveLength(1);
			expect(
				h.logs.filter((l) => l.includes("event=approval_retry_ignored") && l.includes("reason=duplicate")),
			).toHaveLength(1);
		});

		test("AC-6: a row that is not expired, a missing row and an asking thread that does not parse: no inbound, approval_retry_ignored, ⚠️ note", async () => {
			const pending = await h.seed({ expire: false, mirror: false });
			await h.retry(pending.canonicalTs, { channel: ESC, ts: pending.canonicalTs });
			expect(contextText(h.lastEdit(ESC, pending.canonicalTs)?.embeds)).toContain("⚠️ 다시 요청할 수 없음");
			const badThread = await h.seed({ threadRef: "not-a-thread", mirror: false });
			await h.retry(badThread.canonicalTs, { channel: ESC, ts: badThread.canonicalTs });
			expect(contextText(h.lastEdit(ESC, badThread.canonicalTs)?.embeds)).toContain("⚠️ 다시 요청할 수 없음");
			await h.retry(MISSING_CARD, { channel: ESC, ts: MISSING_CARD });
			expect(h.lastEdit(ESC, MISSING_CARD)?.content).toContain("⚠️ 다시 요청할 수 없음");
			expect(h.markers()).toHaveLength(0);
			expect(h.retryInbounds()).toHaveLength(0);
			expect(h.logs.filter((l) => l.includes("event=approval_retry_ignored"))).toHaveLength(3);
			expect(h.daemon.store.getApproval(`${ESC}:${pending.canonicalTs}`)?.status).toBe("pending");
		});

		test("AC-6: the marker post fails: no inbound, approval_retry_inject_rejected, both cards say it did not go in and keep the retry button", async () => {
			const { canonicalTs, mirrorTs } = await h.seed();
			h.transport.failNext.createMessage = [
				new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001),
			];
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
			expect(h.retryInbounds()).toHaveLength(0);
			expect(h.logs.filter((l) => l.includes("event=approval_retry_inject_rejected"))).toHaveLength(1);
			for (const [channel, ts] of [
				[ESC, canonicalTs],
				[DM, mirrorTs],
			] as const) {
				const edit = h.lastEdit(channel, ts);
				expect(actionIds(edit?.components)).toEqual([`jabbu:approval:retry:${ESC}:${canonicalTs}`]);
				expect(contextText(edit?.embeds)).toContain("⚠️ 다시 요청을 넣지 못함");
			}
		});

		test("AC-6: a click by anyone but the owner is denied before it reaches the daemon", async () => {
			const { canonicalTs, mirrorTs } = await h.seed();
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs }, { user: "100000000000000002" });
			expect(h.logs.some((l) => l.includes("event=action_denied"))).toBe(true);
			expect(h.markers()).toHaveLength(0);
			expect(h.retryInbounds()).toHaveLength(0);
		});
	});

	describe("daemon: inlineReplyChannels 만료 승인 카드 다시 요청", () => {
		const INLINE_CH = CHANNEL;
		const ROOT_MSG = "700000000000000055";
		let h: ApprovalRetryHarness;

		beforeEach(async () => {
			h = await ApprovalRetryHarness.start({
				prefix: "jabbu-inline-approval-retry-",
				askChannel: INLINE_CH,
				inlineReply: true,
			});
		});

		afterEach(() => h.stop());

		test("미캐시 일반 메시지 origin_thread_ref에서도 404:10003 없이 채널 본문 답장으로 다시 요청된다", async () => {
			const { canonicalTs, mirrorTs } = await h.seed({ rootId: ROOT_MSG });
			await h.retry(canonicalTs, { channel: INLINE_CH, ts: mirrorTs });

			const markers = h.markers();
			expect(markers).toHaveLength(1);
			expect(markers[0]).toMatchObject({ channelId: INLINE_CH, messageReference: { messageId: ROOT_MSG } });
			expect(h.transport.calls.filter((c) => c.method === "startThread")).toHaveLength(0);
			expect(h.logs.some((l) => l.includes("approval_retry_inject_rejected") || l.includes("10003"))).toBe(false);

			const retryInbounds = h.retryInbounds();
			expect(retryInbounds).toHaveLength(1);
			expect(retryInbounds[0]).toMatchObject({
				originKey: `discord/ch/${INLINE_CH}`,
				threadRef: `${INLINE_CH}:${markers[0]?.id}`,
			});
			for (const [ch, ts] of [
				[ESC, canonicalTs],
				[INLINE_CH, mirrorTs],
			] as const) {
				const edit = h.lastEdit(ch, ts);
				expect(actionIds(edit?.components)).toEqual([]);
				expect(contextText(edit?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
			}
		});

		test("같은 프로세스에서 InlineRoots가 GUILD_TEXT로 캐시한 루트 메시지도 채널 본문 답장으로 다시 요청된다", async () => {
			await h.transport.emitMessage({
				id: ROOT_MSG,
				channel_id: INLINE_CH,
				guild_id: GUILD,
				author: { id: OWNER },
				content: `<@${BOT}> 작업 진행해`,
				type: 0,
			});
			const { canonicalTs, mirrorTs } = await h.seed({ rootId: ROOT_MSG });
			await h.retry(canonicalTs, { channel: INLINE_CH, ts: mirrorTs });

			const markers = h.markers();
			expect(markers).toHaveLength(1);
			expect(markers[0]).toMatchObject({ channelId: INLINE_CH, messageReference: { messageId: ROOT_MSG } });
			expect(h.transport.calls.filter((c) => c.method === "startThread")).toHaveLength(0);
			expect(h.logs.some((l) => l.includes("approval_retry_inject_rejected"))).toBe(false);

			const retryInbounds = h.retryInbounds();
			expect(retryInbounds).toHaveLength(1);
			expect(retryInbounds[0]).toMatchObject({
				originKey: `discord/ch/${INLINE_CH}`,
				threadRef: `${INLINE_CH}:${markers[0]?.id}`,
			});
			expect(contextText(h.lastEdit(INLINE_CH, mirrorTs)?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
		});
	});
});

// R34 F5: a failed re-ask must not consume the only retry. Before the fix `handleApprovalRetry` marked
// the retry consumed and stripped the button before ingesting, so a failed ingest left a card with the
// failure note and no way to retry except typing the request by hand. The test fails the first re-ask
// (marker post refused), then retries the same card: the second click must go through.
describe("approval-r34-f5", () => {
	const DM = OWNER_DM;
	let h: ApprovalRetryHarness;

	beforeEach(async () => {
		h = await ApprovalRetryHarness.start({ prefix: "jabbu-approval-r34-f5-" });
	});

	afterEach(() => h.stop());

	describe("r34 F5: a failed re-ask keeps the retry", () => {
		test("marker post fails, then the same card retries fine: one marker, one inbound, no duplicate", async () => {
			const { canonicalTs, mirrorTs } = await h.seed();
			const retryId = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
			h.transport.failNext.createMessage = [
				new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001),
			];
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
			expect(h.retryInbounds()).toHaveLength(0);
			expect(h.logs.filter((l) => l.includes("event=approval_retry_inject_rejected"))).toHaveLength(1);
			// The failure note is shown, but the retry button stays on both cards.
			for (const [channel, ts] of [
				[ESC, canonicalTs],
				[DM, mirrorTs],
			] as const) {
				const edit = h.lastEdit(channel, ts);
				expect(actionIds(edit?.components)).toEqual([retryId]);
				expect(contextText(edit?.embeds)).toContain("⚠️ 다시 요청을 넣지 못함");
			}

			// The same card retries: the failed attempt did not consume the retry. (The failed marker post is
			// still recorded in `calls`, so the inbound — not the marker count — is the success signal.)
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
			const inbound = h.retryInbounds();
			expect(inbound).toHaveLength(1);
			expect(inbound[0]?.threadRef).toBe(`${DM}:${h.markers().at(-1)?.id}`);
			expect(h.logs.filter((l) => l.includes("event=approval_retry_ignored"))).toHaveLength(0);
			for (const [channel, ts] of [
				[ESC, canonicalTs],
				[DM, mirrorTs],
			] as const) {
				const edit = h.lastEdit(channel, ts);
				expect(actionIds(edit?.components)).toEqual([]);
				expect(contextText(edit?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
			}
		});
	});
});

// R34 F6: retry consumption must survive a restart. Before the fix `#retryClicks` was process-memory
// only, so a retry button left on a card by a failed redraw re-fired after a restart and re-asked the
// same approval. The fix records consumption durably with the store's cursor KV (`approval_retry:<id>`).
// The test fails the mirror's redraw edit, restarts the daemon, and clicks the surviving mirror button.
describe("approval-r34-f6", () => {
	const DM = OWNER_DM;

	/** Fails the edit of one message (the mirror), so its retry button survives the redraw. */
	class MirrorEditFailTransport extends WaitingDiscordTransport {
		failMirrorTs: string | undefined;
		override async editMessage(args: EditMessageArgs): Promise<void> {
			if (args.messageId === this.failMirrorTs)
				throw new DiscordCallError("definitive", "discord_http_500:500 Internal Server Error", 500, 0);
			await super.editMessage(args);
		}
	}

	let h: ApprovalRetryHarness<MirrorEditFailTransport>;

	beforeEach(async () => {
		h = await ApprovalRetryHarness.start({
			prefix: "jabbu-approval-r34-f6-",
			transport: new MirrorEditFailTransport(),
		});
	});

	afterEach(() => h.stop());

	describe("r34 F6: retry consumption survives a restart", () => {
		test("a surviving mirror button re-fires once, then the restarted daemon ignores it", async () => {
			const { approvalId, canonicalTs, mirrorTs } = await h.seed();
			const retryId = `jabbu:approval:retry:${ESC}:${canonicalTs}`;
			h.transport.failMirrorTs = mirrorTs;
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs });
			// The re-ask went in, the canonical card was redrawn, but the mirror's edit failed: its button survives.
			expect(h.retryInbounds()).toHaveLength(1);
			expect(
				h.logs.filter((l) => l.includes("event=approval_redraw_failed") && l.includes(`ts=${mirrorTs}`)),
			).toHaveLength(1);
			expect(actionIds(h.lastEdit(ESC, canonicalTs)?.components)).toEqual([]);
			expect(contextText(h.lastEdit(ESC, canonicalTs)?.embeds)).toMatch(/^-# ▶ 다시 요청됨 · \d\d:\d\d$/);
			expect(h.lastEdit(DM, mirrorTs)).toBeUndefined();
			expect(h.daemon.store.getApproval(approvalId)?.status).toBe("expired");
			// The consumption is recorded durably, not just in the process's set.
			expect(h.daemon.store.getCursor(`approval_retry:${approvalId}`)).toBeDefined();

			// Restart: a fresh process with an empty in-memory set.
			const transport2 = new MirrorEditFailTransport();
			const { logs: logs2 } = await h.restart(transport2);
			expect(h.daemon.store.getCursor(`approval_retry:${approvalId}`)).toBeDefined();

			// The surviving mirror button is clicked again: ignored as a duplicate, nothing re-asked.
			await h.retry(canonicalTs, { channel: DM, ts: mirrorTs }, { transport: transport2 });
			expect(
				logs2.filter((l) => l.includes("event=approval_retry_ignored") && l.includes("reason=duplicate")),
			).toHaveLength(1);
			expect(h.retryInbounds()).toHaveLength(1);
			expect(h.markers(transport2)).toHaveLength(0);
			expect(retryId).toBeDefined();
		});
	});
});

// 승인 재요청(`다시 요청`)에 인용하는 승인 요약 첫 줄의 200자 컷이 이모지(서로게이트 쌍) 중간을 끊으면
// 고아 서로게이트가 정규화 과정에서 U+FFFD(�)가 되어 인바운드 행(프롬프트로 이어짐)에 남는다. 컷은 이모지를 통째로 버려야 한다.
describe("approval-retry-emoji", () => {
	const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

	let h: ApprovalRetryHarness;

	beforeEach(async () => {
		h = await ApprovalRetryHarness.start({ prefix: "jabbu-approval-retry-emoji-" });
	});

	afterEach(() => h.stop());

	test("다시 요청 인용 컷은 이모지를 통째로 버린다(200자 경계)", async () => {
		const { canonicalTs, mirrorTs } = await h.seed({ summary: `${"가".repeat(199)}😀\n자세히` });
		await h.retry(canonicalTs, { channel: OWNER_DM, ts: mirrorTs });
		const rows = h.daemon.store.listInbound().filter((row) => row.textRef.startsWith("다시 요청: "));
		expect(rows).toHaveLength(1);
		const quoted = rows[0]?.textRef.split("\n")[0] ?? "";
		expect(quoted).toBe(`다시 요청: ${"가".repeat(199)}`);
		expect(quoted).not.toContain("\uFFFD");
		expect(LONE.test(quoted)).toBe(false);
	});

	test("짧은 요약은 그대로 인용된다", async () => {
		const { canonicalTs, mirrorTs } = await h.seed({ summary: "짧은 요약 😀\n자세히" });
		await h.retry(canonicalTs, { channel: OWNER_DM, ts: mirrorTs });
		const rows = h.daemon.store.listInbound().filter((row) => row.textRef.startsWith("다시 요청: "));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textRef.split("\n")[0]).toBe("다시 요청: 짧은 요약 😀");
	});
});
