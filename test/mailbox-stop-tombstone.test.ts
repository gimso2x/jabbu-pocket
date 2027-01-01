import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import type { ChannelBinding } from "../src/channel/adapter";
import type { CoreSink } from "../src/channel/types";
import { readCancelWatermark } from "../src/core/mailbox-stop";
import type { Daemon } from "../src/daemon/daemon";
import { discordSentAt, snowflakeTime } from "../src/discord/backfill";
import type { DownloadAttachmentArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	discordBinding,
	makeHome,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { within } from "./helpers/within";

describe("pre-admission cancel watermark for !stop and !new", () => {
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const MSG = (n: number): string => String(740_000_000_000_000_000n + BigInt(n));
	const idOf = (n: number): string => `${OWNER_DM}:${MSG(n)}`;
	const clock = { now: () => Date.now() };

	let home: TestHome;
	let daemons: Daemon[];
	let drivers: Map<string, FakeOmpDriver>;
	let transport: WaitingDiscordTransport;
	let sessions: FakeSessionStore;
	let logs: string[];
	let core: CoreSink | undefined;
	let downloadHook: ((args: DownloadAttachmentArgs) => Promise<void>) | undefined;

	beforeEach(() => {
		home = makeHome("jabbu-stop-tombstone-");
		daemons = [];
		drivers = new Map();
		core = undefined;
		downloadHook = undefined;
		transport = new (class extends WaitingDiscordTransport {
			override async downloadAttachment(args: DownloadAttachmentArgs): Promise<void> {
				if (downloadHook !== undefined) return downloadHook(args);
				writeFileSync(args.destPath, "ok");
			}
		})();
		sessions = new FakeSessionStore();
		logs = [];
	});

	afterEach(async () => {
		for (const driver of drivers.values()) driver.release();
		for (const daemon of daemons) await daemon.stop();
		home.remove();
	});

	async function startDaemon(hold = true, Driver: typeof FakeOmpDriver = FakeOmpDriver): Promise<Daemon> {
		const base = discordBinding(transport);
		const capturing: ChannelBinding = {
			port: base.port,
			createAdapter: (deps) => {
				core = deps.core;
				return base.createAdapter(deps);
			},
			readThread: base.readThread,
		};
		const daemon = testDaemon({
			config: home.config,
			channels: [capturing],
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			stopDrainMs: 10,
			driverFactory: (origin, sessionDir) => {
				const driver = new Driver({ sessionDir, store: sessions, holdTurns: hold });
				drivers.set(origin, driver);
				return driver;
			},
		});
		daemons.push(daemon);
		await daemon.start();
		return daemon;
	}

	const needCore = (): CoreSink => {
		if (core === undefined) throw new Error("core sink not captured");
		return core;
	};

	const prompts = (origin: string): string[] =>
		drivers.get(origin)?.calls.filter((call) => call.startsWith("prompt:")) ?? [];

	const withAttachment = (n: number, text: string) => ({
		...ownerMessage(MSG(n), text),
		attachments: [
			{ id: `att-${n}`, filename: "note.txt", size: 4, url: "https://cdn.discordapp.com/attachments/1/note.txt" },
		],
	});

	test("M1 delayed by attachment download is discarded when later !stop completes first; M3 still runs", async () => {
		const daemon = await startDaemon(true);
		const startedDownload = Promise.withResolvers<void>();
		const releaseDownload = Promise.withResolvers<void>();
		downloadHook = async (args) => {
			startedDownload.resolve();
			await releaseDownload.promise;
			writeFileSync(args.destPath, "late");
		};

		const m1Promise = transport.emitMessage(withAttachment(1, "느린 첨부 요청"));
		await within(startedDownload.promise, 2_000, "M1 attachment download started");

		// Simulate a later !stop reaching the same origin before M1's download finishes (e.g. concurrent intake / reconnect).
		await needCore().onInbound({
			platformMessageId: idOf(2),
			originKey: DM_ORIGIN,
			ownerVerified: true,
			text: "!stop",
			threadRef: `${OWNER_DM}:-`,
		});
		await transport.waitForPosts((text) => text.includes("없습니다"));
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)).toEqual({
			id: idOf(2),
			opRef: `stop:${idOf(2)}`,
		});

		const postsBeforeM1 = transport.posts(() => true).length;
		releaseDownload.resolve();
		await m1Promise;

		const m1Row = daemon.store.getInbound(idOf(1));
		expect(m1Row?.state).toBe("discarded");
		expect(m1Row?.opRef).toBe(`stop:${idOf(2)}`);
		expect(prompts(DM_ORIGIN)).toEqual([]);
		expect(transport.posts(() => true).length).toBe(postsBeforeM1);

		await transport.emitMessage(ownerMessage(MSG(3), "새 요청"));
		const deadline = Date.now() + 2_000;
		while (prompts(DM_ORIGIN).length < 1 && Date.now() < deadline) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(prompts(DM_ORIGIN)).toHaveLength(1);
		expect(prompts(DM_ORIGIN)[0]).toContain("새 요청");
	});

	test("delayed M1 before !new is discarded after !new finishes; M3 starts fresh", async () => {
		const daemon = await startDaemon(true);
		const startedDownload = Promise.withResolvers<void>();
		const releaseDownload = Promise.withResolvers<void>();
		downloadHook = async (args) => {
			startedDownload.resolve();
			await releaseDownload.promise;
			writeFileSync(args.destPath, "late");
		};

		const m1Promise = transport.emitMessage(withAttachment(10, "이전 첨부"));
		await within(startedDownload.promise, 2_000, "M10 download started");

		await needCore().onInbound({
			platformMessageId: idOf(11),
			originKey: DM_ORIGIN,
			ownerVerified: true,
			text: "!new",
			threadRef: `${OWNER_DM}:-`,
		});
		await transport.waitForPosts((text) => text.includes("새 대화를 시작했습니다"));
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)).toEqual({
			id: idOf(11),
			opRef: `new:${idOf(11)}`,
		});

		releaseDownload.resolve();
		await m1Promise;

		const m10 = daemon.store.getInbound(idOf(10));
		expect(m10?.state).toBe("discarded");
		expect(m10?.opRef).toBe(`new:${idOf(11)}`);
		expect(prompts(DM_ORIGIN)).toEqual([]);

		await transport.emitMessage(ownerMessage(MSG(12), "다음 대화"));
		const deadline = Date.now() + 2_000;
		while (prompts(DM_ORIGIN).length < 1 && Date.now() < deadline) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(prompts(DM_ORIGIN)).toHaveLength(1);
		expect(prompts(DM_ORIGIN)[0]).toContain("다음 대화");
	});

	test("stale !stop and stale !new do not advance the cancel watermark", async () => {
		const daemon = await startDaemon(true);
		await transport.emitMessage(ownerMessage(MSG(20), "최신 작업"));
		const deadline = Date.now() + 2_000;
		while (prompts(DM_ORIGIN).length < 1 && Date.now() < deadline) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}

		await transport.emitMessage(ownerMessage(MSG(18), "!stop"));
		await transport.waitForPosts((text) => text.includes("먼저 보낸 것"));
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)).toBeUndefined();

		await transport.emitMessage(ownerMessage(MSG(19), "!new"));
		await transport.waitForPosts((text) => text.includes("새 대화 요청은 지금 작업보다"));
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)).toBeUndefined();
	});

	test("watermark stays monotonic across older backfilled !stop, persists across restart, and spares live-only and later edits", async () => {
		const first = await startDaemon(false);
		await first.stop();
		daemons.pop();

		const daemon = await startDaemon(false);
		await transport.emitMessage(ownerMessage(MSG(30), "!stop"));
		await transport.waitForPosts((text) => text.includes("없습니다"));
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)?.id).toBe(idOf(30));

		// Older backfilled !stop must not regress watermark from 30 back to 10.
		await transport.emitMessage(ownerMessage(MSG(10), "!stop"));
		const deadline1 = Date.now() + 2_000;
		while (daemon.store.getInbound(idOf(10))?.state !== "answered" && Date.now() < deadline1) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)?.id).toBe(idOf(30));

		// Restart: watermark survives and still drops MSG(25).
		await daemon.stop();
		daemons.pop();
		const restarted = await startDaemon(false);
		expect(readCancelWatermark(restarted.store, DM_ORIGIN)?.id).toBe(idOf(30));

		await transport.emitMessage(ownerMessage(MSG(25), "재시작 뒤 백필"));
		expect(restarted.store.getInbound(idOf(25))?.state).toBe("discarded");
		expect(restarted.store.getInbound(idOf(25))?.opRef).toBe(`stop:${idOf(30)}`);

		// Edit made after MSG(30) is preserved even when the original message snowflake was earlier.
		const afterEditIso = new Date(snowflakeTime(MSG(30)) + 5_000).toISOString();
		const editId = `${idOf(5)}#edit:${afterEditIso}`;
		expect(discordSentAt(editId)).toBeGreaterThan(discordSentAt(idOf(30)) ?? 0);
		await needCore().onInbound({
			platformMessageId: editId,
			originKey: DM_ORIGIN,
			ownerVerified: true,
			text: "수정된 요청",
			threadRef: `${OWNER_DM}:${MSG(5)}`,
		});
		expect(restarted.store.getInbound(editId)?.state).not.toBe("discarded");
		expect(restarted.store.getInbound(editId)).toBeDefined();

		// Live-only IDs (slash:, lane:, w_) are never dropped by a Discord watermark.
		for (const liveId of ["slash:123:abc", "lane:L-1:parent:landed:1", "w_abc:1"]) {
			await needCore().onInbound({
				platformMessageId: liveId,
				originKey: DM_ORIGIN,
				ownerVerified: true,
				text: `live ${liveId}`,
				threadRef: `${OWNER_DM}:${MSG(40)}`,
			});
			expect(restarted.store.getInbound(liveId)).toBeDefined();
			expect(restarted.store.getInbound(liveId)?.state).not.toBe("discarded");
		}
	});

	// L2 QA 20261228: a slash command's id (`slash:<interaction id>`) carries its send time like a message id does.
	const slashOf = (n: number, text: string) => ({
		platformMessageId: `slash:${MSG(n)}`,
		originKey: DM_ORIGIN,
		ownerVerified: true as const,
		text,
		threadRef: `${OWNER_DM}:-`,
	});
	const messageOf = (n: number, text: string) => ({
		...slashOf(n, text),
		platformMessageId: idOf(n),
		threadRef: idOf(n),
	});

	for (const command of ["new", "stop"] as const) {
		test(`slash /${command}: a message sent after it runs although it arrived before the abort finished; an earlier one is dropped`, async () => {
			const abortStarted = Promise.withResolvers<void>();
			const releaseAbort = Promise.withResolvers<void>();
			const prompted: string[] = [];
			const ranAfter = Promise.withResolvers<void>();
			class GatedAbortDriver extends FakeOmpDriver {
				override async prompt(text: string): Promise<string> {
					const opRef = await super.prompt(text);
					prompted.push(text);
					if (text.includes("명령 뒤 요청")) ranAfter.resolve();
					return opRef;
				}
				override async abort(): Promise<void> {
					abortStarted.resolve();
					await releaseAbort.promise;
					await super.abort();
				}
				override async abortAndClearQueue(): Promise<void> {
					abortStarted.resolve();
					await releaseAbort.promise;
					await super.abortAndClearQueue();
				}
			}
			const daemon = await startDaemon(true, GatedAbortDriver);
			await needCore().onInbound(messageOf(100, "돌고 있는 작업"));
			const cancel = needCore().onInbound(slashOf(102, `!${command}`));
			await within(abortStarted.promise, 2_000, "abort started");
			// The sink records a row before its first await, so both rows exist while the abort is still open.
			const before = needCore().onInbound(messageOf(101, "명령 앞 요청"));
			const after = needCore().onInbound(messageOf(103, "명령 뒤 요청"));
			releaseAbort.resolve();
			await Promise.all([cancel, before, after]);

			await within(ranAfter.promise, 2_000, "the later message's prompt");
			expect(prompted).toHaveLength(2);
			expect(daemon.store.getInbound(idOf(101))?.state).toBe("discarded");
			expect(daemon.store.getInbound(idOf(101))?.opRef).toBe(`${command}:slash:${MSG(102)}`);
			expect(daemon.store.getInbound(idOf(103))?.state).toBe("dispatched");
			expect(daemon.store.getOrigin(DM_ORIGIN)?.epoch).toBe(command === "new" ? 2 : 1);
		});
	}

	for (const [form, newCommand] of [
		["typed !new", messageOf(102, "!new")],
		["slash /new", slashOf(102, "!new")],
	] as const) {
		test(`${form}: a slash command accepted before it but recorded while it aborts is not dropped`, async () => {
			const abortStarted = Promise.withResolvers<void>();
			const releaseAbort = Promise.withResolvers<void>();
			class GatedAbortDriver extends FakeOmpDriver {
				override async abort(): Promise<void> {
					abortStarted.resolve();
					await releaseAbort.promise;
					await super.abort();
				}
				override async abortAndClearQueue(): Promise<void> {
					abortStarted.resolve();
					await releaseAbort.promise;
					await super.abortAndClearQueue();
				}
			}
			const daemon = await startDaemon(true, GatedAbortDriver);
			await needCore().onInbound(messageOf(100, "돌고 있는 작업"));
			const cancel = needCore().onInbound(newCommand);
			await within(abortStarted.promise, 2_000, "abort started");
			const late = needCore().onInbound(slashOf(101, "!model"));
			releaseAbort.resolve();
			await Promise.all([cancel, late]);
			await transport.waitForPosts((text) => text.includes("새 대화를 시작했습니다"));
			expect(daemon.store.getOrigin(DM_ORIGIN)?.epoch).toBe(2);

			expect(daemon.store.getInbound(`slash:${MSG(101)}`)?.state).not.toBe("discarded");
		});
	}

	test("slash /new leaves a cancel watermark: a message sent before it is dropped, an earlier slash row is not", async () => {
		const daemon = await startDaemon(false);
		await needCore().onInbound(slashOf(202, "!new"));
		await transport.waitForPosts((text) => text.includes("새 대화를 시작했습니다"));
		expect(readCancelWatermark(daemon.store, DM_ORIGIN)?.id).toBe(`slash:${MSG(202)}`);

		await needCore().onInbound(messageOf(201, "늦게 읽힌 요청"));
		expect(daemon.store.getInbound(idOf(201))?.state).toBe("discarded");

		await needCore().onInbound(slashOf(200, "!model"));
		expect(daemon.store.getInbound(`slash:${MSG(200)}`)?.state).not.toBe("discarded");
	});
});
