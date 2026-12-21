import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelBinding } from "../src/channel/adapter";
import { snowflakeAt } from "../src/channel/discord-ids";
import { DENIED_TEXT } from "../src/channel/text";
import { monitorOrigin } from "../src/core/origin-prefixes";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordInteraction } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { type MonitorRow, specOfRow } from "../src/monitors/ledger";
import { monitorRefreshActionId, parseMonitorRefreshActionId, refreshReply } from "../src/monitors/refresh-button";
import { MonitorSpecError, mergeMonitorSpec, parseMonitorSpec, type SpecContext } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";
import { writeExecScript } from "./helpers/write-exec-script";

const MINUTE = 60_000;
const CHANNEL_ID = "300000000000000001";
const COPY_ID = "300000000000000002";
const ECHO_REFRESH = `#!/bin/sh\necho "refresh=\${JABBU_MONITOR_REFRESH:-none}"\n`;

describe("refreshButton: spec", () => {
	let rig: MonitorRig;
	let script: string;
	let ctx: SpecContext;
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-refresh-spec-");
		script = rig.writeScript("board.sh", ECHO_REFRESH);
		ctx = { scriptsRoot: join(rig.dir, "scripts"), defaultTimezone: "UTC" };
	});
	afterEach(() => rig.cleanup());

	const scriptSpec = (extra: Record<string, unknown> = {}) => ({
		name: "board",
		trigger: { kind: "script", command: [script], intervalMs: MINUTE },
		instruction: "x",
		deliver: "verbatim",
		...extra,
	});

	test("a verbatim script monitor and a verbatim cron command take it; without it the spec has no key", () => {
		expect(parseMonitorSpec(scriptSpec({ refreshButton: true }), ctx).refreshButton).toBe(true);
		const cron = {
			name: "daily",
			trigger: { kind: "cron", schedule: "0 8 * * *", command: [script] },
			instruction: "x",
			deliver: "verbatim",
			refreshButton: true,
		};
		expect(parseMonitorSpec(cron, ctx).refreshButton).toBe(true);
		expect("refreshButton" in parseMonitorSpec(scriptSpec(), ctx)).toBe(false);
		expect("refreshButton" in parseMonitorSpec(scriptSpec({ refreshButton: false }), ctx)).toBe(false);
	});

	test("a turn monitor, or a value that is not a boolean, is refused", () => {
		expect(() => parseMonitorSpec(scriptSpec({ deliver: "turn", refreshButton: true }), ctx)).toThrow(
			/refreshButton needs deliver "verbatim"/,
		);
		expect(() => parseMonitorSpec(scriptSpec({ refreshButton: "yes" }), ctx)).toThrow(MonitorSpecError);
		const at = { name: "once", trigger: { kind: "at", at: "2030-01-01T00:00:00Z" }, instruction: "x" };
		expect(() => parseMonitorSpec({ ...at, refreshButton: true }, ctx)).toThrow(/needs deliver "verbatim"/);
	});

	test("an update keeps the option, null drops it, and switching the monitor to turn while it is on is refused", () => {
		const current = parseMonitorSpec(scriptSpec({ refreshButton: true }), ctx);
		expect(mergeMonitorSpec(current, { instruction: "y" }, ctx).refreshButton).toBe(true);
		expect("refreshButton" in mergeMonitorSpec(current, { refreshButton: null }, ctx)).toBe(false);
		expect(() => mergeMonitorSpec(current, { deliver: "turn" }, ctx)).toThrow(/refreshButton needs deliver "verbatim"/);
		expect("refreshButton" in mergeMonitorSpec(current, { deliver: "turn", refreshButton: null }, ctx)).toBe(false);
	});

	test("the stored row round-trips the option", () => {
		const row = rig.store.monitors.addMonitor({ ...parseMonitorSpec(scriptSpec({ refreshButton: true }), ctx) });
		expect(row.refreshButton).toBe(true);
		expect(specOfRow(rig.store.monitors.getMonitor(row.id) as MonitorRow).refreshButton).toBe(true);
		const plain = rig.store.monitors.addMonitor({ ...parseMonitorSpec(scriptSpec({ name: "plain" }), ctx) });
		expect(plain.refreshButton).toBe(false);
	});

	test("the action id carries the monitor id and nothing else parses as one", () => {
		expect(parseMonitorRefreshActionId(monitorRefreshActionId("m0123abcd"))).toBe("m0123abcd");
		expect(parseMonitorRefreshActionId("monitor-refresh:../x")).toBeUndefined();
		expect(parseMonitorRefreshActionId("release:update")).toBeUndefined();
	});
});

describe("refreshButton: the scheduler's manual fire", () => {
	let rig: MonitorRig;
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-refresh-sched-");
	});
	afterEach(() => rig.cleanup());

	const bodies = (monitorId: string): string[] =>
		rig.store.listDeliveries({ originKey: monitorOrigin(monitorId) }).map((row) => row.body);

	const scriptMonitor = (
		script: string,
		extra: { refreshButton?: boolean; suppressUnchanged?: boolean; fire?: "every" | "edge" } = {},
	) =>
		rig.store.monitors.addMonitor({
			name: "board",
			trigger: {
				kind: "script",
				command: [script],
				intervalMs: MINUTE,
				fire: extra.fire ?? "every",
				...(extra.suppressUnchanged === true ? { suppressUnchanged: true } : {}),
			},
			instruction: "x",
			overlap: "queue",
			enabled: true,
			channel: CHANNEL_ID,
			deliver: "verbatim",
			...(extra.refreshButton === true ? { refreshButton: true } : {}),
		});

	test("a refresh runs the script with JABBU_MONITOR_REFRESH=1 even though the unchanged-output gate would skip it; a scheduled run never has it", async () => {
		const monitor = scriptMonitor(rig.writeScript("board.sh", ECHO_REFRESH), {
			refreshButton: true,
			suppressUnchanged: true,
		});
		rig.clock.advance(MINUTE);
		await rig.tick();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nrefresh=none"]);
		rig.clock.advance(MINUTE);
		await rig.tick();
		expect(bodies(monitor.id)).toHaveLength(1); // unchanged: skipped

		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "started" });
		expect(bodies(monitor.id)).toEqual(["⏰ board\nrefresh=none", "⏰ board\nrefresh=1"]);
		const event = rig.store.monitors.listEvents({ monitorId: monitor.id }).at(-1);
		expect([event?.manual, event?.refresh, event?.stage]).toEqual([true, true, "authored"]);
	});

	test("a refresh records the output it posted, so the next scheduled check of the same output posts nothing (fire every + suppressUnchanged)", async () => {
		const stateFile = join(rig.dir, "state.txt");
		writeFileSync(stateFile, "A\n");
		const monitor = scriptMonitor(rig.writeScript("cat.sh", `#!/bin/sh\ncat ${stateFile}\n`), {
			refreshButton: true,
			suppressUnchanged: true,
		});
		rig.clock.advance(MINUTE);
		await rig.tick();
		writeFileSync(stateFile, "B\n");
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "started" });
		rig.clock.advance(MINUTE);
		await rig.tick();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nA", "⏰ board\nB"]);
	});

	test("a refresh that met the condition arms the edge, so the next scheduled check does not fire it again (fire edge)", async () => {
		const stateFile = join(rig.dir, "met.txt");
		const monitor = scriptMonitor(rig.writeScript("edge.sh", `#!/bin/sh\n[ -f ${stateFile} ] && echo up || exit 1\n`), {
			refreshButton: true,
			fire: "edge",
		});
		rig.clock.advance(MINUTE);
		await rig.tick(); // unmet
		writeFileSync(stateFile, "");
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "started" });
		rig.clock.advance(MINUTE);
		await rig.tick();
		expect(bodies(monitor.id)).toEqual(["⏰ board\nup"]);
	});

	test("a refresh of a monitor that still owes an event says it is busy and queues nothing", async () => {
		const monitor = scriptMonitor(rig.writeScript("board.sh", ECHO_REFRESH), { refreshButton: true });
		rig.store.monitors.admitManual(monitor.id, "queued"); // not dispatched yet
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "busy" });
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toHaveLength(1);
		rig.scheduler.kick();
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "started" });
	});

	test("a monitor without the option, a script that exits non-zero and a script that answers wakeAgent false post nothing", async () => {
		const plain = scriptMonitor(rig.writeScript("board.sh", ECHO_REFRESH));
		expect(await rig.scheduler.refresh(plain.id)).toEqual({ kind: "unavailable" });
		expect(await rig.scheduler.refresh("m00000000")).toEqual({ kind: "unavailable" });

		const failing = rig.store.monitors.addMonitor({
			name: "failing",
			trigger: { kind: "script", command: [rig.writeScript("bad.sh", "#!/bin/sh\nexit 3\n")], intervalMs: MINUTE },
			instruction: "x",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
			refreshButton: true,
		});
		expect(await rig.scheduler.refresh(failing.id)).toEqual({ kind: "unmet", exitCode: 3 });

		const quiet = rig.store.monitors.addMonitor({
			name: "quiet",
			trigger: {
				kind: "script",
				command: [rig.writeScript("quiet.sh", '#!/bin/sh\necho "x"\necho \'{"wakeAgent": false}\'\n')],
				intervalMs: MINUTE,
			},
			instruction: "x",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
			refreshButton: true,
		});
		expect(await rig.scheduler.refresh(quiet.id)).toEqual({ kind: "suppressed" });
		for (const monitor of [plain, failing, quiet]) {
			expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		}
	});

	test("a turned-off monitor's old button fires nothing", async () => {
		const monitor = scriptMonitor(rig.writeScript("board.sh", ECHO_REFRESH), { refreshButton: true });
		rig.store.monitors.setEnabled(monitor.id, false);
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "disabled" });
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		expect(refreshReply({ kind: "disabled" })).toContain("꺼진 모니터");
	});

	test("a check cut off by shutdown is a restart notice, not a failure; a hard error is still a failure", async () => {
		const monitor = scriptMonitor(rig.writeScript("slow.sh", "#!/bin/sh\nsleep 30\n"), { refreshButton: true });
		const pending = rig.scheduler.refresh(monitor.id);
		rig.scheduler.stop();
		expect(await pending).toEqual({ kind: "restarting" });
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "restarting" });
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		expect(rig.logLines.filter((line) => line.includes("monitor_refresh_check_failed"))).toEqual([]);
	});

	test("a script that dies on a signal is a failure, a clean non-zero exit is 'condition not met'", async () => {
		const monitor = scriptMonitor(rig.writeScript("kill.sh", "#!/bin/sh\nkill -9 $$\n"), { refreshButton: true });
		expect(await rig.scheduler.refresh(monitor.id)).toMatchObject({ kind: "check_failed" });
		expect(refreshReply({ kind: "unmet", exitCode: 3 })).toContain("조건 미충족");
		expect(refreshReply({ kind: "check_failed", reason: "timed out" })).toContain("실패");
	});

	test("an event waiting for its retry is told apart from one that is running", async () => {
		const monitor = scriptMonitor(rig.writeScript("board.sh", ECHO_REFRESH), { refreshButton: true });
		const event = rig.store.monitors.admitManual(monitor.id, "p");
		expect(rig.store.monitors.markDispatched(event.eventId, "inbound-x")).toBe(true);
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "busy" });
		expect(rig.store.monitors.settleFailed(event.eventId, "boom")?.terminal).toBe(false);
		expect(rig.store.monitors.getEvent(event.eventId)?.stage).toBe("failed");
		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "retrying" });
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })).toHaveLength(1);
		expect(refreshReply({ kind: "retrying" })).toContain("재시도 대기");
	});

	test("a cron command runs with the variable only for the refresh event; an ordinary manual fire runs without it", async () => {
		const monitor = rig.store.monitors.addMonitor({
			name: "daily",
			trigger: {
				kind: "cron",
				schedule: "0 8 * * *",
				timezone: "UTC",
				command: [rig.writeScript("daily.sh", ECHO_REFRESH)],
			},
			instruction: "x",
			overlap: "queue",
			enabled: true,
			channel: CHANNEL_ID,
			deliver: "verbatim",
			refreshButton: true,
		});
		rig.store.monitors.admitManual(monitor.id);
		rig.scheduler.kick();
		await rig.scheduler.idle();
		expect(bodies(monitor.id)).toEqual(["⏰ daily\nrefresh=none"]);

		expect(await rig.scheduler.refresh(monitor.id)).toEqual({ kind: "started" });
		await rig.scheduler.idle();
		expect(bodies(monitor.id)).toEqual(["⏰ daily\nrefresh=none", "⏰ daily\nrefresh=1"]);
	});
});

describe("refreshButton: Discord button end to end", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let seq = 0;

	type Create = Extract<WaitingDiscordTransport["calls"][number], { method: "createMessage" }>;
	const isPost = (call: WaitingDiscordTransport["calls"][number], needle: string, channel: string): call is Create =>
		call.method === "createMessage" && call.channelId === channel && (call.content ?? "").includes(needle);

	const click = (customId: string, messageId: string, user: string): DiscordInteraction => {
		seq += 1;
		return {
			// Minted at the current time so the follow-up token reads as fresh.
			id: String(BigInt(snowflakeAt(Date.now())) + BigInt(seq)),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${seq}`,
			channel_id: CHANNEL_ID,
			guild_id: GUILD,
			member: { user: { id: user } },
			data: { custom_id: customId, component_type: 2 },
			message: { id: messageId, channel_id: CHANNEL_ID },
		};
	};

	beforeEach(async () => {
		home = makeHome("jabbu-refresh-e2e-");
		mkdirSync(join(home.dir, "scripts"));
		transport = new WaitingDiscordTransport();
		for (const id of [CHANNEL_ID, COPY_ID]) transport.setChannel({ id, type: 0, guildId: GUILD });
		const sessions = new FakeSessionStore();
		const channels: ChannelBinding[] = [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }))];
		daemon = testDaemon({
			config: home.config,
			channels,
			log: createLogger({ sink: () => {}, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	test("only a refreshButton monitor's post carries the button, on its last message; the owner's click fires the monitor with the variable; a stranger's click does nothing", async () => {
		const store = (daemon as Daemon).store;
		const script = writeExecScript(join(home.dir, "scripts"), "board.sh", ECHO_REFRESH);
		const add = (name: string, extra: Record<string, unknown>) =>
			store.monitors.addMonitor({
				name,
				trigger: { kind: "script", command: [script], intervalMs: MINUTE },
				instruction: "x",
				overlap: "queue",
				enabled: true,
				channel: CHANNEL_ID,
				deliver: "verbatim",
				...extra,
			});
		const board = add("board", { refreshButton: true, copyChannel: COPY_ID });
		const plain = add("plain", {});
		const card = (title: string) =>
			`\`\`\`card\n${JSON.stringify({
				root: "c",
				elements: {
					c: { type: "Card", props: { title }, children: ["d"] },
					d: { type: "Divider", props: {}, children: [] },
				},
			})}\n\`\`\``;
		// The payload of a script monitor is the answer: text, then two cards.
		store.monitors.admitManual(board.id, `머리말\n${card("하나")}\n${card("둘")}`);
		store.monitors.admitManual(plain.id, "버튼 없음");
		await (daemon as Daemon).sweep();
		await transport.waitForCall((call) => isPost(call, "버튼 없음", CHANNEL_ID));
		await transport.waitForCall((call) => isPost(call, "머리말", COPY_ID));
		await (daemon as Daemon).pump();

		const withComponents = transport.calls.filter(
			(call): call is Create =>
				call.method === "createMessage" && call.channelId === CHANNEL_ID && (call.components?.length ?? 0) > 0,
		);
		expect(withComponents).toHaveLength(1);
		const buttonPost = withComponents[0] as Create;
		expect(buttonPost.components).toEqual([
			{
				type: 1,
				components: [{ type: 2, style: 2, label: "🔄 새로고침", custom_id: monitorRefreshActionId(board.id) }],
			},
		]);
		// The board's post is three messages (text, card, card); only the last carries the button.
		const boardPosts = transport.calls.filter(
			(call): call is Create =>
				call.method === "createMessage" && call.channelId === CHANNEL_ID && !(call.content ?? "").includes("버튼 없음"),
		);
		expect(boardPosts).toHaveLength(3);
		expect(boardPosts.at(-1)).toBe(buttonPost);
		// The copy channel's copy of the same event has no button.
		const copies = transport.calls.filter(
			(call): call is Create => call.method === "createMessage" && call.channelId === COPY_ID,
		);
		expect(copies.length).toBeGreaterThan(0);
		expect(copies.every((call) => (call.components?.length ?? 0) === 0)).toBe(true);

		const eventsBefore = store.monitors.listEvents({ monitorId: board.id }).length;
		const customId = monitorRefreshActionId(board.id);
		await transport.emitInteraction(click(customId, buttonPost.id, "100000000000000999"));
		expect(store.monitors.listEvents({ monitorId: board.id })).toHaveLength(eventsBefore);
		const denied = transport.calls.find(
			(call) => call.method === "respondInteraction" && JSON.stringify(call.response).includes(DENIED_TEXT),
		);
		expect(denied).toBeDefined();

		await transport.emitInteraction(click(customId, buttonPost.id, OWNER));
		const events = store.monitors.listEvents({ monitorId: board.id });
		expect(events).toHaveLength(eventsBefore + 1);
		expect([events.at(-1)?.manual, events.at(-1)?.refresh]).toEqual([true, true]);
		expect(transport.calls.find((call) => call.method === "followupInteraction")).toMatchObject({
			content: "🔄 새로고침을 시작했습니다. 결과가 곧 올라옵니다.",
			flags: 64,
		});
		await (daemon as Daemon).pump();
		const refreshed = await transport.waitForCall((call) => isPost(call, "refresh=1", CHANNEL_ID));
		expect((refreshed as Create).components).toHaveLength(1); // the new post carries the button again
	});
});
