import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectInboundNotes, downloadFile } from "../src/channel/attachments";
import { snowflakeAt } from "../src/channel/discord-ids";
import { DeliveryPump, type DeliverySender } from "../src/channel/pump";
import type { CoreSink, DeliveryItem, DeliverySource, InboundMessage, PeerInboundMessage } from "../src/channel/types";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { DiscordAdapter } from "../src/discord/adapter";
import type { DiscordAdapterOptions } from "../src/discord/adapter-options";
import { snowflakeTime } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import { mrkdwnToDiscord } from "../src/discord/format";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { type MonitorRow, openMonitorLedger } from "../src/monitors/ledger";
import { exportMonitors, type PortableContext } from "../src/monitors/portable";
import { parseMonitorSpec } from "../src/monitors/spec";
import { pruneSessionBackups } from "../src/ops/session-backups";
import { redact } from "../src/redact";
import { MONITOR_CHECK_ERROR_OP_PREFIX, openStore, type Store } from "../src/store/db";
import type { DeliveryRow } from "../src/store/db-rows";
import { incidentSignature } from "../src/store/incidents";
import {
	type CacheCall,
	CacheMonitor,
	cacheCallOf,
	formatCacheMissNotice,
	formatColdCacheNotice,
} from "../src/turn/cache-monitor";
import { diskHeadroom, diskLow } from "../src/turn/host-resources";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { disposableTempDir } from "./helpers/tracked-temp-dir";

// Regressions of the QA sweep over the Discord path: Slack link tokens on their way to Discord, an owner edit that
// arrived during a downtime, attachment paths and redirect hops, a split peer answer cut by a backfill page, and the
// gateway's heartbeat interval.
describe("qaaf-discord", () => {
	describe("Slack link tokens to Discord", () => {
		test("a label with brackets or parentheses becomes the link text", () => {
			expect(mrkdwnToDiscord("see <https://x.test|a [b] c>")).toBe("see [a [b] c](https://x.test)");
			expect(mrkdwnToDiscord("<https://x.test|f(x) [note]>")).toBe("[f(x) [note]](https://x.test)");
		});

		test("a label carrying `](` stays a raw token: the link target could move into the label", () => {
			const raw = "<https://good.example|click](https://evil.example) [x]>";
			expect(mrkdwnToDiscord(raw)).toBe(raw);
		});

		test("a bare link whose URL holds a raw `>` is left as written: no URL is synthesized across the cut", () => {
			expect(mrkdwnToDiscord("<https://e.com/a>b>")).toBe("<https://e.com/a>b>");
			expect(mrkdwnToDiscord("<https://e.com/a>b|label>")).toBe("<https://e.com/a>b|label>");
		});

		test("a bare link followed by a space, punctuation or another token converts as before", () => {
			expect(mrkdwnToDiscord("<https://e.com/a> b>")).toBe("https://e.com/a b>");
			expect(mrkdwnToDiscord("<https://e.com/a>,<https://b.com/>")).toBe("https://e.com/a,https://b.com/");
		});
	});

	const OWNER = "100000000000000001";
	const BOT = "500000000000000000";
	const DM = "123456789012345678";
	const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

	/** A store-like core: the duplicate check, and an edit finding its original's text. */
	function core(inbound: InboundMessage[]): CoreSink {
		const seen = new Set<string>();
		return {
			onInbound: (message) => {
				if (seen.has(message.platformMessageId)) return { duplicate: true };
				seen.add(message.platformMessageId);
				inbound.push(message);
				return undefined;
			},
			onCommand: () => undefined,
			onAction: () => {},
			hasInbound: (id) => inbound.some((m) => m.platformMessageId === id),
			inboundText: (id) => inbound.find((m) => m.platformMessageId === id)?.text,
		};
	}

	/** The adapter over one channel (a DM by default), its backfill reading `transport.history` after the cursor. */
	async function boot(
		transport: FakeDiscordTransport,
		inbound: InboundMessage[],
		cursors: Map<string, string>,
		mediaRoot?: string,
		extra: {
			adapter?: Partial<DiscordAdapterOptions>;
			target?: { channelId: string; dm?: boolean };
			logs?: string[];
		} = {},
	) {
		const made = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core: core(inbound),
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => 1_800_000_000_000 },
			log: createLogger({ sink: (line) => extra.logs?.push(line), clock: { now: () => 0 }, redact }),
			mediaRoot,
			recovery: {
				cursors: {
					getCursor: (key) => cursors.get(key),
					setCursor: (key, value) => void cursors.set(key, value),
					deleteCursor: (key) => void cursors.delete(key),
				},
				targets: () => [extra.target ?? { channelId: DM, dm: true }],
			},
			...extra.adapter,
		});
		await made.start();
		return made;
	}

	describe("an owner edit that arrived during a downtime", () => {
		const ORIGINAL = "100000000000000001";
		const MARKER = "[오너가 앞 글을 고쳤다 — 이미 답했다면 바뀐 부분만 반영한다]";

		const row = (content: string, editedAt?: string): DiscordMessageEvent => ({
			id: ORIGINAL,
			channel_id: DM,
			author: { id: OWNER },
			content,
			type: 0,
			...(editedAt === undefined ? {} : { edited_timestamp: editedAt }),
		});
		const editedAt = (afterMs: number) => new Date(snowflakeTime(ORIGINAL) + afterMs).toISOString();

		/** Records `history` as the channel's rows behind the watermark and runs one recovery pass. */
		async function recover(transport: FakeDiscordTransport, inbound: InboundMessage[], history: DiscordMessageEvent[]) {
			const cursors = new Map<string, string>([[`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000)]]);
			const adapter = await boot(transport, inbound, cursors);
			transport.history.set(DM, history);
			adapter.recover();
			await adapter.recoveryIdle();
			expect(cursors.get(`dc:${DM}`)).toBe(ORIGINAL);
		}

		test("the backfill takes it as an edit of the recorded original, under the original's keys", async () => {
			const inbound: InboundMessage[] = [];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			const cursors = new Map<string, string>();
			const adapter = await boot(transport, inbound, cursors);
			await transport.emitMessage(row("old text"));
			expect(inbound.map((m) => m.text)).toEqual(["old text"]);
			// The cursor stayed behind the live message; the history row carries the edit made while the bot was down.
			cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
			transport.history.set(DM, [row("new text", editedAt(60_000))]);
			adapter.recover();
			await adapter.recoveryIdle();
			const edit = `${DM}:${ORIGINAL}#edit:${editedAt(60_000)}`;
			expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([
				[`${DM}:${ORIGINAL}`, "old text"],
				[edit, `${MARKER}\nnew text`],
			]);
			expect(inbound[1]?.threadRef).toBe(inbound[0]?.threadRef);
			expect(inbound[1]?.originKey).toBe(inbound[0]?.originKey);
		});

		test("an edit later than the window is not taken: the row is the recorded original once more", async () => {
			const inbound: InboundMessage[] = [];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			const cursors = new Map<string, string>();
			const adapter = await boot(transport, inbound, cursors);
			await transport.emitMessage(row("old text"));
			cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
			transport.history.set(DM, [row("too late", editedAt(30 * 60_000 + 1))]);
			adapter.recover();
			await adapter.recoveryIdle();
			expect(inbound.map((m) => m.text)).toEqual(["old text"]);
		});

		test("an edit into a command is not taken, as on the live path", async () => {
			const inbound: InboundMessage[] = [];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			const cursors = new Map<string, string>();
			const adapter = await boot(transport, inbound, cursors);
			await transport.emitMessage(row("old text"));
			cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
			transport.history.set(DM, [row("!model", editedAt(60_000))]);
			adapter.recover();
			await adapter.recoveryIdle();
			expect(inbound.map((m) => m.text)).toEqual(["old text"]);
		});

		test("a row the bot never recorded is taken once as the message itself, edited text included", async () => {
			const inbound: InboundMessage[] = [];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			await recover(transport, inbound, [row("edited while down", editedAt(60_000))]);
			expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([[`${DM}:${ORIGINAL}`, "edited while down"]]);
		});
	});

	describe("inbound attachment paths", () => {
		const FILE = "https://cdn.discordapp.com/attachments/1/2/note.txt";
		const withFile = (id: string): DiscordMessageEvent => ({
			id,
			channel_id: DM,
			author: { id: OWNER },
			content: "look",
			type: 0,
			attachments: [{ id: "a1", filename: "note.txt", size: 4, url: FILE, content_type: "text/plain" }],
		});

		/** The adapter over the DM channel, saving attachments under `mediaRoot`; its one inbound's text. */
		async function takenAs(mediaRoot: string, event: DiscordMessageEvent): Promise<string> {
			const inbound: InboundMessage[] = [];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: DM, type: 1 });
			transport.downloads.set(FILE, new TextEncoder().encode("note"));
			await boot(transport, inbound, new Map(), mediaRoot);
			await transport.emitMessage(event);
			return inbound[0]?.text ?? "";
		}

		test("a message id Discord never mints names a hashed directory under the media root, never a path out of it", async () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-attach-"));
			try {
				const mediaRoot = join(dir, "media");
				const text = await takenAs(mediaRoot, withFile("../.."));
				const path = /\[첨부: (.*?) \(/.exec(text)?.[1];
				expect(path).toMatch(/^\/.*\/media\/inbound\/[0-9a-f]{16}\/doc_[0-9a-f]{12}\.txt$/);
				expect(existsSync(path ?? "")).toBe(true);
				expect(readdirSync(dir)).toEqual(["media"]);
				expect(readdirSync(join(mediaRoot, "inbound"))).toHaveLength(1);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("a snowflake id names its own directory, as before", async () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-attach-"));
			try {
				const mediaRoot = join(dir, "media");
				const text = await takenAs(mediaRoot, withFile("100000000000000001"));
				expect(text).toMatch(
					/\[첨부: \/.*\/media\/inbound\/100000000000000001\/doc_[0-9a-f]{12}\.txt \(text\/plain\)\]/,
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("a message directory that leaves the media root is refused before any file is saved", async () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-attach-"));
			try {
				const mediaRoot = join(dir, "media");
				const saved: number[] = [];
				const notes = await collectInboundNotes({
					mediaRoot,
					dir: (root) => join(root, "inbound", "..", "..", ".."),
					files: [1, 2],
					saveOne: (file) => {
						saved.push(file);
						return "saved";
					},
				});
				expect(notes).toEqual(["[첨부 실패: 2개 — 메시지 디렉터리가 미디어 루트 밖입니다]"]);
				expect(saved).toEqual([]);
				expect(readdirSync(dir)).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	describe("downloadFile redirect hops", () => {
		// An allowlist that judges the host only: the download itself must hold every hop to https.
		const hostOnly = (url: URL) => url.hostname === "cdn.example.com";

		for (const [scheme, location] of [
			["http", "http://cdn.example.com/f"],
			["file", "file:///etc/passwd"],
			["data", "data:text/plain,hi"],
		]) {
			test(`a redirect to ${scheme}: is refused before the second request`, async () => {
				const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-hop-"));
				try {
					const seen: string[] = [];
					const fetchImpl = (async (input: string | URL | Request) => {
						const url = String(input);
						seen.push(url);
						return new Response(null, { status: 302, headers: { location } });
					}) as typeof fetch;
					const result = await downloadFile({
						url: "https://cdn.example.com/f",
						destPath: join(dir, "x"),
						maxBytes: 1024,
						hostAllowed: hostOnly,
						fetchImpl,
					});
					expect(result).toEqual({ ok: false, error: "redirect_not_https" });
					expect(seen).toEqual(["https://cdn.example.com/f"]);
					expect(readdirSync(dir)).toEqual([]);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			});
		}
	});

	describe("a split peer answer cut by a full backfill page", () => {
		const GUILD = "900000000000000000";
		const CH = "111111111111111111";
		const PEER = "600000000000000000";
		let seq = 0n;
		const peerPost = (content: string): DiscordMessageEvent => {
			seq += 1n;
			return {
				id: String(700_000_000_000_000_000n + seq),
				channel_id: CH,
				guild_id: GUILD,
				author: { id: PEER, bot: true },
				content,
				type: 0,
			};
		};

		/** One recovery pass over `history` on a server channel, the cursor sitting before it; what the peers received. */
		async function recover(history: DiscordMessageEvent[]) {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			transport.history.set(CH, history);
			const peers: PeerInboundMessage[] = [];
			const logs: string[] = [];
			const cursors = new Map<string, string>([[`dc:${CH}`, "1"]]);
			const made = await boot(transport, [], cursors, undefined, {
				target: { channelId: CH, dm: false },
				logs,
				adapter: {
					peerBots: [{ userId: PEER, name: "떡" }],
					core: {
						...core([]),
						onPeerInbound: (message) => {
							peers.push(message);
							return {};
						},
						onPeerSeen: () => {},
					},
				},
			});
			made.recover();
			await made.recoveryIdle();
			return { peers, logs, cursors };
		}

		test("the parts that open the next page join the one peer answer; none is dropped as unmentioned", async () => {
			const head = peerPost(`<@${BOT}> 긴 답`);
			const parts = Array.from({ length: 101 }, (_, i) => peerPost(`조각 ${i}`));
			const { peers, logs, cursors } = await recover([head, ...parts]);
			expect(peers.map((p) => p.platformMessageId)).toEqual([`${CH}:${head.id}`]);
			const text = peers[0]?.text ?? "";
			expect(text).toContain("조각 98");
			expect(text).toContain("조각 100");
			expect(logs.some((line) => line.includes("reason=peer_not_mentioned"))).toBe(false);
			expect(cursors.get(`dc:${CH}`)).toBe(parts[100]?.id);
		});

		test("a full page that is one peer answer and nothing after it is taken once, as before", async () => {
			const head = peerPost(`<@${BOT}> 긴 답`);
			const parts = Array.from({ length: 99 }, (_, i) => peerPost(`조각 ${i}`));
			const { peers, logs, cursors } = await recover([head, ...parts]);
			expect(peers.map((p) => p.platformMessageId)).toEqual([`${CH}:${head.id}`]);
			expect(peers[0]?.text ?? "").toContain("조각 98");
			expect(logs.some((line) => line.includes("reason=peer_not_mentioned"))).toBe(false);
			expect(cursors.get(`dc:${CH}`)).toBe(parts[98]?.id);
		});
	});
});

describe("qaaf-ops", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	const tempDir = (prefix: string): string => disposableTempDir(cleanups, prefix);

	function tempHome(prefix: string): TestHome {
		const h = makeHome(prefix);
		cleanups.push(h.remove);
		mkdirSync(join(h.dir, "scripts"), { recursive: true });
		return h;
	}

	function ctxOf(h: TestHome): PortableContext {
		return { scriptsRoot: join(h.dir, "scripts"), workspaceDir: h.config.workspaceDir, defaultTimezone: "Asia/Seoul" };
	}

	/** A monitor of the owner's ledger with an owner home (so notices are recorded), its incident rows read raw. */
	function monitorOf(h: TestHome, store: Store): MonitorRow {
		const origin = `discord/dm/${OWNER_DM}`;
		store.ensureOrigin(origin, "sess/e1");
		store.recordInbound({
			originKey: origin,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});
		return store.monitors.addMonitor(
			parseMonitorSpec(
				{ name: "m", trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "check" },
				ctxOf(h),
			),
		);
	}

	/** Five definitive failures expire a notice undelivered: the owner never saw it. */
	function expire(store: Store, advance: () => void, notice: DeliveryRow): void {
		for (let i = 0; i < 5; i++) {
			advance();
			store.claimDue();
			expect(store.failDelivery(notice.deliveryId, "down").state).toBe(i === 4 ? "expired" : "pending");
		}
	}

	describe("an expired monitor notice resolves only the incident it carried", () => {
		const setup = (prefix: string) => {
			const h = tempHome(prefix);
			let now = 1_700_000_000_000;
			const dbPath = join(h.dir, "jabbu.db");
			const store = openStore({ path: dbPath, clock: { now: () => now }, timezone: "Asia/Seoul", redact });
			cleanups.push(() => store.close());
			const mon = monitorOf(h, store);
			const raw = new Database(dbPath, { readonly: true, strict: true });
			cleanups.push(() => raw.close());
			const advance = () => {
				now += 60_000;
			};
			/** The monitor's incident rows, oldest first. */
			const incidents = () =>
				raw
					.query("SELECT signature, status FROM monitor_incidents WHERE monitor_id = ? ORDER BY incident_id")
					.all(mon.id) as Array<{
					signature: string;
					status: string;
				}>;
			const checkErrorNotices = () =>
				store
					.listDeliveries({ originKey: monitorOrigin(mon.id) })
					.filter((d) => d.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX));
			/** Three failed checks in a row: the owner is told once (a check-error incident and its notice). */
			const alertCheckErrors = () => {
				for (let i = 0; i < 3; i++) {
					advance();
					store.monitors.recordCheckError(mon.id, "check boom");
				}
				return checkErrorNotices()[0];
			};
			/** A terminal run failure: the owner is told once (a failure incident and its notice). */
			const failTerminally = () => {
				advance();
				const event = store.monitors.admitManual(mon.id, "p");
				store.monitors.markDispatched(event.eventId, `monitor:${mon.id}:${event.eventId}:1`);
				return store.failMonitorEvent(event.eventId, "[turn failed] boom-term", { retry: false });
			};
			return { store, mon, advance, incidents, checkErrorNotices, alertCheckErrors, failTerminally };
		};

		test("the failure notice's expiry leaves the monitor's check-error incident open", () => {
			const { store, mon, advance, incidents, alertCheckErrors, failTerminally } = setup("qaaf-a1-term-");
			const checkNotice = alertCheckErrors();
			const failureNotice = failTerminally();
			if (checkNotice === undefined || failureNotice === undefined) throw new Error("no notice");
			expect(incidents().map((row) => row.status)).toEqual(["alerted", "alerted"]);

			expire(store, advance, failureNotice);

			expect(incidents()).toEqual([
				{ signature: incidentSignature(mon.id, "check_error: check boom"), status: "alerted" },
				{ signature: incidentSignature(mon.id, "[turn failed] boom-term"), status: "resolved" },
			]);
		});

		test("the check-error notice's expiry leaves the monitor's failure incident open and re-arms the streak", () => {
			const { store, mon, advance, incidents, checkErrorNotices, alertCheckErrors, failTerminally } =
				setup("qaaf-a1-check-");
			const checkNotice = alertCheckErrors();
			const failureNotice = failTerminally();
			if (checkNotice === undefined || failureNotice === undefined) throw new Error("no notice");
			expect(store.getDelivery(failureNotice.deliveryId)?.state).toBe("pending");

			expire(store, advance, checkNotice);

			expect(incidents().map((row) => row.status)).toEqual(["resolved", "alerted"]);
			expect(store.monitors.getMonitor(mon.id)?.checkErrorStreak).toBe(2);
			// The re-armed streak alerts again on the next error, as before.
			advance();
			store.monitors.recordCheckError(mon.id, "check boom");
			expect(checkErrorNotices()).toHaveLength(2);
		});

		test("the check-error notice names the error that alerted, not a later one of the same streak", () => {
			const { store, mon, advance, incidents, checkErrorNotices, alertCheckErrors } = setup("qaaf-a1-later-");
			const checkNotice = alertCheckErrors();
			if (checkNotice === undefined) throw new Error("no notice");
			// A fourth error of the same streak is quiet but becomes the monitor's stored last error.
			advance();
			store.monitors.recordCheckError(mon.id, "later failure");
			expect(store.monitors.getMonitor(mon.id)?.lastCheckError).toBe("later failure");
			expect(incidents()).toEqual([
				{ signature: incidentSignature(mon.id, "check_error: check boom"), status: "alerted" },
			]);

			expire(store, advance, checkNotice);

			expect(incidents()).toEqual([
				{ signature: incidentSignature(mon.id, "check_error: check boom"), status: "resolved" },
			]);
			advance();
			store.monitors.recordCheckError(mon.id, "check boom");
			expect(checkErrorNotices()).toHaveLength(2);
		});
	});

	describe("session backup pruning stays inside the backups root", () => {
		function backupsHome(prefix: string, linkOrigin: boolean): { home: string; outside: string; names: string[] } {
			const root = tempDir(prefix);
			const home = join(root, "home");
			const outside = join(root, "outside");
			mkdirSync(home);
			mkdirSync(outside);
			const backupsRoot = join(home, "session-backups");
			mkdirSync(backupsRoot);
			const origin = "discord%2Fdm%2F1";
			const names = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000000Z.jsonl`);
			for (const name of names) writeFileSync(join(outside, name), "{}\n");
			if (linkOrigin) symlinkSync(outside, join(backupsRoot, origin));
			else {
				mkdirSync(join(backupsRoot, origin));
				for (const name of names) writeFileSync(join(backupsRoot, origin, name), "{}\n");
			}
			return { home, outside, names };
		}

		test("an origin directory that links outside the home is skipped and keeps its files", () => {
			const { home, outside, names } = backupsHome("qaaf-a2-link-", true);

			expect(pruneSessionBackups(home)).toEqual([]);
			expect(readdirSync(outside).sort()).toEqual(names);
		});

		test("a plain origin directory still prunes past the newest five", () => {
			const { home, names } = backupsHome("qaaf-a2-plain-", false);

			expect(pruneSessionBackups(home)).toEqual(
				names.slice(0, 2).map((name) => join("session-backups", "discord%2Fdm%2F1", name)),
			);
			expect(readdirSync(join(home, "session-backups", "discord%2Fdm%2F1")).sort()).toEqual(names.slice(2));
		});

		test("a backups root that is itself a link still prunes the files that really live under it", () => {
			const { home, outside } = backupsHome("qaaf-a2-root-", false);
			const real = join(home, "session-backups");
			rmSync(real, { recursive: true });
			symlinkSync(outside, real);
			mkdirSync(join(outside, "discord%2Fdm%2F1"));
			const names = Array.from({ length: 7 }, (_, i) => `2026113${i}T000000000Z.jsonl`);
			for (const name of names) writeFileSync(join(outside, "discord%2Fdm%2F1", name), "{}\n");

			expect(pruneSessionBackups(home)).toEqual(
				names.slice(0, 2).map((name) => join("session-backups", "discord%2Fdm%2F1", name)),
			);
			expect(readdirSync(join(outside, "discord%2Fdm%2F1")).sort()).toEqual(names.slice(2));
		});
	});

	describe("the cache monitor reads only well-formed usage", () => {
		const T0 = Date.parse("2026-11-10T03:00:00Z");
		const message = (usage: unknown) => ({ role: "assistant", provider: "anthropic", model: "m", usage });
		const good = { input: 12, cacheRead: 300_000, cacheWrite: 30_000 };
		const call = (over: Partial<CacheCall>): CacheCall => ({
			at: T0,
			provider: "anthropic",
			model: "m",
			input: 12,
			cacheRead: 300_000,
			cacheWrite: 30_000,
			costCacheWrite: 0,
			...over,
		});

		test("an array in place of usage, or usage without the token counts, is no call", () => {
			expect(cacheCallOf(message([]), T0)).toBeUndefined();
			expect(cacheCallOf(message({}), T0)).toBeUndefined();
			expect(cacheCallOf(message({ input: 12 }), T0)).toBeUndefined();
			// All counts at zero is an interrupted request that never reached the model: no call.
			expect(cacheCallOf(message({ input: 0, cacheRead: 0, cacheWrite: 0 }), T0)).toBeUndefined();
			// The cost block stays optional.
			expect(cacheCallOf(message({ input: 1, cacheRead: 0, cacheWrite: 0 }), T0)).toMatchObject({
				input: 1,
				costCacheWrite: 0,
			});
		});

		test("a negative count is no call, not a zero one", () => {
			expect(cacheCallOf(message({ ...good, cacheRead: -5000 }), T0)).toBeUndefined();
			expect(cacheCallOf(message({ ...good, input: -1 }), T0)).toBeUndefined();
		});

		test("a count beyond the safe integer range, NaN or Infinity is no call", () => {
			const huge = { input: 1e308, cacheRead: 1e308, cacheWrite: 1e308 };
			expect(cacheCallOf(message(huge), T0)).toBeUndefined();
			expect(cacheCallOf(message({ ...good, cacheRead: Number.POSITIVE_INFINITY }), T0)).toBeUndefined();
			expect(cacheCallOf(message({ ...good, cacheWrite: Number.NaN }), T0)).toBeUndefined();
			expect(cacheCallOf(message({ ...good, cacheWrite: Number.MAX_SAFE_INTEGER + 2 }), T0)).toBeUndefined();
			expect(cacheCallOf(message({ ...good, cost: { cacheWrite: "1.5" } }), T0)).toBeUndefined();
		});

		test("a call whose prefix does not add up to a finite number leaves no baseline", () => {
			const monitor = new CacheMonitor();
			monitor.seed(call({ cacheRead: 1e308, cacheWrite: 1e308 }));
			expect(monitor.baseline).toBeUndefined();
			// Without the poisoned baseline the next good call is not an unexplained miss.
			expect(monitor.observe(call({ at: T0 + 60_000 }))).toBeUndefined();
		});

		test("a poisoned baseline does not survive a later call", () => {
			const monitor = new CacheMonitor();
			monitor.observe(call({ cacheRead: 1e308, cacheWrite: 1e308 }));
			expect(monitor.baseline).toBeUndefined();
			expect(monitor.observe(call({ at: T0 + 60_000, cacheRead: 0 }))).toBeUndefined();
		});

		test("the miss line leaves out a token count or cost that is not a sane number", () => {
			expect(
				formatCacheMissNotice({
					reason: "unexplained",
					missedTokens: Number.POSITIVE_INFINITY,
					cacheWrite: 0,
					costCacheWrite: Number.NaN,
				}),
			).toBe("⚠️ 프롬프트 캐시 미스 — 원인 unexplained");
			expect(
				formatCacheMissNotice({ reason: "unexplained", missedTokens: -1, cacheWrite: 302_000, costCacheWrite: -2 }),
			).toBe("⚠️ 프롬프트 캐시 재작성 302k 토큰 — 원인 unexplained");
		});

		test("the cold cache line leaves out a context, idle time or cost that is not a sane number", () => {
			expect(formatColdCacheNotice({ prefixTokens: Number.NaN, idleMs: Number.NaN, estimatedCost: Number.NaN })).toBe(
				"ℹ️ 캐시가 식은 대화입니다. 새로 시작하려면 /new-jabbu",
			);
			expect(
				formatColdCacheNotice({ prefixTokens: 312_000, idleMs: Number.POSITIVE_INFINITY, estimatedCost: 2.5 }),
			).toBe("ℹ️ 캐시가 식은 대화입니다(컨텍스트 312k). 이번 턴에 약 $2.50 재작성 — 새로 시작하려면 /new-jabbu");
			expect(formatColdCacheNotice({ prefixTokens: -5, idleMs: 2 * 60 * 60_000 })).toBe(
				"ℹ️ 캐시가 식은 대화입니다(마지막 호출 2시간 전). 새로 시작하려면 /new-jabbu",
			);
		});
	});

	describe("a filesystem that reports no size is not judged low", () => {
		test("diskLow is false when totalBytes is 0 however little is free", () => {
			expect(diskLow({ path: "/proc", freeBytes: 0, totalBytes: 0 })).toBe(false);
			// The real thing: a pseudo filesystem such as /proc reports 0 blocks.
			const proc = diskHeadroom("/proc");
			expect(proc.totalBytes).toBe(0);
			expect(diskLow(proc)).toBe(false);
		});
	});

	describe("stale export cleanup deletes only a file an export could have written", () => {
		test("an owner's JSON whose keys merely are spec keys, or which is empty, stays", () => {
			const dir = tempDir("qaaf-stale-");
			const owner: Record<string, string> = {
				"empty.json": "{}\n",
				"named.json": JSON.stringify({ name: "notes" }),
				"toggle.json": JSON.stringify({ enabled: true }),
				"trigger-only.json": JSON.stringify({ trigger: { kind: "cron", schedule: "30 9 * * *" } }),
			};
			for (const [name, text] of Object.entries(owner)) writeFileSync(join(dir, name), text);
			const stale = join(dir, "gone.json");
			writeFileSync(
				stale,
				JSON.stringify({ name: "gone", trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "x" }),
			);
			const home = tempDir("qaaf-stale-home-");
			const ledger = openMonitorLedger(join(home, "jabbu.db"));
			try {
				const res = exportMonitors(ledger, dir, {
					scriptsRoot: join(home, "scripts"),
					workspaceDir: join(home, "workspace"),
					defaultTimezone: "Asia/Seoul",
				});
				expect(res.removed).toBe(1);
				expect(existsSync(stale)).toBe(false);
				for (const name of Object.keys(owner)) expect(existsSync(join(dir, name))).toBe(true);
			} finally {
				ledger.close();
			}
		});
	});

	describe("a pump that runs out of batch budget hands back the rows it did not attempt", () => {
		test("rows claimed past the budget are pending again, so recovery does not flag them redelivered", async () => {
			let now = 1_800_000_000_000;
			const store = openStore({
				path: join(tempDir("qaaf-budget-"), "jabbu.db"),
				clock: { now: () => now },
				timezone: "Asia/Seoul",
				redact,
			});
			const DM = "123456789012345678";
			try {
				for (let i = 0; i < 20; i++)
					store.recordInterim({
						originKey: `discord/dm/${DM}`,
						opRef: `op-${i}`,
						threadRef: `${DM}:-`,
						index: 0,
						body: `답 ${i}`,
					});
				const item = (row: DeliveryRow): DeliveryItem => ({
					deliveryId: row.deliveryId,
					originKey: row.originKey,
					threadRef: row.threadRef,
					body: row.body,
					redelivered: row.redelivered,
					sentParts: row.sentParts,
					replyTs: row.replyTs,
				});
				const source: DeliverySource = {
					claimDue: () => store.claimDue(undefined, "discord").map(item),
					releaseClaimed: (ids) => void store.releaseClaimed(ids),
					confirm: (id) => void store.confirmDelivery(id),
					fail: (id, error, outcome, sentParts, replyTs) =>
						outcome === "ambiguous"
							? store.markAmbiguous(id, error, sentParts, replyTs) !== undefined
							: store.failDelivery(id, error).state === "expired",
					defer: (id, error, retry) => store.deferDelivery(id, error, retry).state === "expired",
				};
				const sent: number[] = [];
				// A slow answer: 20s each, so two of the twenty fit the 30s batch budget.
				const sender: DeliverySender = {
					isBlocked: () => false,
					blockedUntil: () => now,
					blockedReason: () => "none",
					send: async (d) => {
						sent.push(d.deliveryId);
						now += 20_000;
						return { kind: "sent", parts: 1 };
					},
					afterSent: async () => undefined,
					afterUndelivered: async () => undefined,
				};
				const pump = new DeliveryPump({
					source,
					sender,
					clock: { now: () => now },
					log: createLogger({ sink: () => undefined, clock: { now: () => now }, redact }),
				});
				expect(await pump.pump()).toBe(2);
				expect(sent).toHaveLength(2);
				const rows = store.listDeliveries();
				expect(rows.filter((r) => r.state === "inflight")).toEqual([]);
				expect(rows.filter((r) => r.state === "pending")).toHaveLength(18);
				// Nothing is left in flight, so the sweep's recovery flags nothing as possibly duplicated.
				expect(store.recoverInflight()).toBe(0);
				expect(rows.filter((r) => r.redelivered)).toEqual([]);
			} finally {
				store.close();
			}
		});
	});
});
