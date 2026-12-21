import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import { resolveSessionContextBlock, spendTurnContextCursors } from "../src/core/mailbox-handoff";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import {
	CUT_CALL_CHECK,
	clearRestartCheck,
	markRestartCheck,
	RESTART_CHECK_NOTE,
	restartCheckNote,
} from "../src/core/restart-check";
import { type InboundRecord, RESTART_DRAINING_TEXT } from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import { recoverDispatched } from "../src/daemon/recovery";
import {
	RESTART_LAUNCH_GUARD_MS,
	RestartLauncher,
	type RestartLauncherDeps,
	reportTargetOf,
} from "../src/daemon/restart";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { detachedApplyCommand, isReportOrigin, reportThreadPattern } from "../src/ops/apply";
import { APPLY_LOCK_FILE } from "../src/ops/apply-lock";
import { CONTINUE_PROMPT } from "../src/ops/recovery-restart-cut";
import { RELEASE_UPDATE_ACTION, releaseUpdateActionId } from "../src/ops/release-notice";
import type { RunResult } from "../src/ops/run-types";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import {
	discordBinding,
	makeHome,
	OWNER,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// `!restart`: the launcher's guards, preflight and unit, the report target, and
// the daemon paths around it (drain, IPC `notify`, the ⏳ status of a running turn). No real systemd-run: a fake runner.
const BUN = "/h/.bun/bin/bun";
const PATH_ENV = "/h/.bun/bin:/usr/bin";
const DISCORD_CH = "111111111111111111"; // gitleaks:allow (fake snowflake)
const DISCORD_ROOT = "222222222222222222"; // gitleaks:allow (fake snowflake)
const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
/** A message id: `ts(1)` is the first, `ts(2)` the second (17 digits, like a snowflake). */
const ts = (n: number): string => `7000000000000000${n}`;
/** The thread ref of a DM message `n`. */
const dmRef = (n: number): string => `${OWNER_DM}:${ts(n)}`;

/** What the fake git/systemctl/systemd-run answer; every command is recorded. */
interface Host {
	branch: string;
	srcStatus: string;
	listUnits: string;
	listUnitsRc: number;
	systemdRunRc: number;
	/** `systemctl --user show-environment` answers (a systemd user session exists). */
	userSession: boolean;
	commands: string[][];
}

const makeHost = (): Host => ({
	branch: "main",
	srcStatus: "",
	listUnits: "",
	listUnitsRc: 0,
	systemdRunRc: 0,
	userSession: true,
	commands: [],
});

function fakeRun(host: Host) {
	return async (cmd: string[]): Promise<RunResult> => {
		host.commands.push(cmd);
		const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
		if (cmd[0] === "git") {
			const sub = cmd.slice(3);
			if (sub[0] === "branch") return ok(`${host.branch}\n`);
			if (sub[0] === "rev-parse" && sub.at(-1) === "--absolute-git-dir") return ok("/nonexistent-git-dir\n");
			if (sub[0] === "rev-parse") return ok(`${"a".repeat(40)}\n`);
			if (sub[0] === "status") return ok(host.srcStatus);
		}
		if (cmd[0] === "systemctl" && cmd[2] === "list-units")
			return { code: host.listUnitsRc, stdout: host.listUnits, stderr: host.listUnitsRc === 0 ? "" : "no bus" };
		if (cmd[0] === "systemctl" && cmd[2] === "show-environment")
			return { code: host.userSession ? 0 : 1, stdout: "", stderr: host.userSession ? "" : "Failed to connect to bus" };
		if (cmd[0] === "systemd-run")
			return { code: host.systemdRunRc, stdout: "", stderr: host.systemdRunRc === 0 ? "" : "Unit already exists" };
		throw new Error(`unexpected command ${cmd.join(" ")}`);
	};
}

const spawns = (host: Host) => host.commands.filter((cmd) => cmd[0] === "systemd-run");

describe("reportTargetOf (AC-3b)", () => {
	const passes = (target: { origin: string; thread?: string } | undefined) =>
		target !== undefined &&
		isReportOrigin(target.origin) &&
		(target.thread === undefined || reportThreadPattern().test(target.thread));

	test("Discord channel threads, DMs and a lane resolve to a report origin and root apply accepts", () => {
		const cases: Array<[string, string, { origin: string; thread?: string }]> = [
			[
				`discord/ch/${DISCORD_CH}/t/${DISCORD_ROOT}`,
				`${DISCORD_CH}:${DISCORD_ROOT}`,
				{ origin: `discord/ch/${DISCORD_CH}`, thread: DISCORD_ROOT },
			],
			[DM_ORIGIN, dmRef(1), { origin: DM_ORIGIN, thread: ts(1) }],
			["jabbu/work/fix-b", dmRef(2), { origin: `discord/ch/${OWNER_DM}`, thread: ts(2) }],
			[
				"jabbu/work/fix-c",
				`${DISCORD_CH}:${DISCORD_ROOT}`,
				{ origin: `discord/ch/${DISCORD_CH}`, thread: DISCORD_ROOT },
			],
			// A command at the top level of a channel: the report goes to that channel's top level.
			[`discord/ch/${DISCORD_CH}`, `${DISCORD_CH}:-`, { origin: `discord/ch/${DISCORD_CH}` }],
		];
		for (const [origin, threadRef, expected] of cases) {
			const target = reportTargetOf(origin, threadRef);
			expect(target).toEqual(expected);
			expect(passes(target)).toBe(true);
		}
	});

	test("Removed platforms (teams, slack), monitors, a ref of another conversation and a malformed root resolve to nothing", () => {
		for (const [origin, threadRef] of [
			["teams/dm/t0123456789abcdef", "t0123456789abcdef:act1"],
			["monitor/self-retro", `${DISCORD_CH}:-`],
			[`discord/ch/${DISCORD_CH}/t/${DISCORD_ROOT}`, `${OWNER_DM}:${DISCORD_ROOT}`],
			[DM_ORIGIN, `${OWNER_DM}:not-a-ts`],
			["jabbu/work/fix-a", "t0123456789abcdef:act1"],
			["jabbu/work/fix-a", "garbage"],
			["slack/dm/D1", "D1:1700.000001"],
		] as const) {
			expect(reportTargetOf(origin, threadRef)).toBeUndefined();
		}
	});
});

describe("RestartLauncher (AC-3, fake spawnRunner)", () => {
	let home: string;
	let host: Host;
	let now: number;
	let alive: boolean;
	let turns: boolean;

	const launcher = (over: Partial<RestartLauncherDeps> = {}) =>
		new RestartLauncher({
			homeDir: home,
			repoDir: "/r",
			pathEnv: PATH_ENV,
			run: fakeRun(host),
			isAlive: () => alive,
			isExecutable: (path) => path === BUN,
			now: () => now,
			turnsRunning: () => turns,
			log: createLogger({ sink: () => undefined, clock: { now: () => now }, redact }),
			...over,
		});

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-restart-"));
		host = makeHost();
		now = new Date(2026, 10, 14, 19, 15, 0).getTime();
		alive = true;
		turns = false;
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	test("launches apply with the normalized report flags through the same builder as apply --detach", async () => {
		const answer = await launcher().request(
			`discord/ch/${DISCORD_CH}/t/${DISCORD_ROOT}`,
			`${DISCORD_CH}:${DISCORD_ROOT}`,
			"restart",
		);
		expect(answer).toBe("🔄 재시작을 접수했습니다(apply-20261114-191500). 결과는 이 스레드에 알립니다.");
		const [argv] = spawns(host);
		const childArgs = [
			"apply",
			"--stamp",
			"20261114-191500",
			"--report-origin",
			`discord/ch/${DISCORD_CH}`,
			"--report-thread",
			DISCORD_ROOT,
			"--report-plain",
		];
		const unit = /^--unit=(jabbu-apply-20261114-191500-[0-9a-f]{4})$/.exec(argv?.[3] ?? "")?.[1];
		expect(unit).toBeDefined();
		const built = detachedApplyCommand({
			bun: BUN,
			repoDir: "/r",
			pathEnv: PATH_ENV,
			stamp: "20261114-191500",
			childArgs,
		});
		expect(argv).toEqual(built.argv.map((arg) => (arg === `--unit=${built.unit}` ? `--unit=${unit}` : arg)));
	});

	test("!update launches update (not apply) with the same report flags; the checkout checks are update's own", async () => {
		// Off main: `!restart` refuses up front, `!update` leaves it to `update` (which also handles a rollback checkout).
		host.branch = "task/x";
		const answer = await launcher().request(DM_ORIGIN, dmRef(1), "update");
		expect(answer).toBe(
			"🔄 업데이트를 접수했습니다(update-20261114-191500). 가장 새 안정 릴리즈로 옮긴 뒤 재시작합니다. 결과는 이 스레드에 알립니다.",
		);
		expect(host.commands.filter((cmd) => cmd[0] === "git")).toEqual([]);
		const [argv] = spawns(host);
		expect(argv?.slice(-9)).toEqual([
			join("/r", "src", "main.ts"),
			"update",
			"--stamp",
			"20261114-191500",
			"--report-origin",
			DM_ORIGIN,
			"--report-thread",
			ts(1),
			"--report-plain",
		]);
		expect(argv?.[3]).toMatch(/^--unit=jabbu-apply-20261114-191500-[0-9a-f]{4}$/);
	});

	test("!update with a pinned tag passes --tag and names that tag; invalid tags refuse before running anything", async () => {
		const answer = await launcher().request(DM_ORIGIN, dmRef(1), "update", { tag: "v0.2.42" });
		expect(answer).toBe(
			"🔄 업데이트를 접수했습니다(update-20261114-191500). v0.2.42 릴리즈로 옮긴 뒤 재시작합니다. 결과는 이 스레드에 알립니다.",
		);
		const [argv] = spawns(host);
		expect(argv?.slice(-11)).toEqual([
			join("/r", "src", "main.ts"),
			"update",
			"--tag",
			"v0.2.42",
			"--stamp",
			"20261114-191500",
			"--report-origin",
			DM_ORIGIN,
			"--report-thread",
			ts(1),
			"--report-plain",
		]);
		for (const bad of ["v0.2.42-rc.1", "--no-code-rollback"]) {
			const before = host.commands.length;
			expect(await launcher().request(DM_ORIGIN, dmRef(1), "update", { tag: bad })).toBe(
				`⚠️ 업데이트하지 않았습니다: 유효하지 않은 릴리즈 태그입니다(${bad})`,
			);
			expect(host.commands).toHaveLength(before);
		}
	});

	test("!update: a refusal names the update, not the restart", async () => {
		host.systemdRunRc = 1;
		expect(await launcher().request(DM_ORIGIN, dmRef(1), "update")).toStartWith("⚠️ 업데이트를 시작하지 못했습니다");
		expect(await launcher().request("jabbu/work/fix-a", "garbage", "update")).toStartWith(
			"⚠️ 업데이트하지 않았습니다: 결과를 알릴 곳",
		);
	});

	test("while a turn runs the answer says the drain waits and how not to wait (!stop)", async () => {
		turns = true;
		const answer = await launcher().request(DM_ORIGIN, dmRef(1), "restart");
		expect(answer).toContain("돌고 있는 턴은 최대 5분 기다린 뒤 끊고 재시작 뒤 이어갑니다.");
		expect(answer).toContain("기다리지 않으려면 먼저 `!stop`을 보내세요.");
	});

	test("this process's own launch: a second !restart (also two at once) spawns nothing more", async () => {
		const restart = launcher();
		const [a, b] = await Promise.all([
			restart.request(DM_ORIGIN, dmRef(1), "restart"),
			restart.request(DM_ORIGIN, dmRef(2), "restart"),
		]);
		expect(a).toStartWith("🔄 재시작을 접수했습니다");
		expect(b).toBe("이미 재시작이 진행 중입니다(접수 중)");
		const again = await restart.request(DM_ORIGIN, dmRef(3), "restart");
		expect(again).toMatch(/^이미 재시작이 진행 중입니다\(jabbu-apply-20261114-191500-[0-9a-f]{4}\)$/);
		expect(spawns(host)).toHaveLength(1);
		// Past the guard the unit list and the apply lock speak for a restart still going; none here, so it launches.
		now += RESTART_LAUNCH_GUARD_MS;
		expect(await restart.request(DM_ORIGIN, dmRef(4), "restart")).toStartWith("🔄 재시작을 접수했습니다");
		expect(spawns(host)).toHaveLength(2);
	});

	test("a live apply holding apply.lock answers in progress; a dead holder's lock does not", async () => {
		writeFileSync(
			join(home, APPLY_LOCK_FILE),
			JSON.stringify({ pid: 4242, stamp: "20261114-190000", startedAt: "2026-11-14T10:00:00.000Z" }),
		);
		expect(await launcher().request(DM_ORIGIN, dmRef(1), "restart")).toBe(
			"이미 재시작이 진행 중입니다(apply-20261114-190000)",
		);
		expect(spawns(host)).toHaveLength(0);
		alive = false;
		expect(await launcher().request(DM_ORIGIN, dmRef(1), "restart")).toStartWith("🔄 재시작을 접수했습니다");
	});

	test("an active jabbu-apply-* unit answers in progress with its name", async () => {
		host.listUnits = "jabbu-apply-20261114-190000-ab12.service loaded active running /h/.bun/bin/bun …\n";
		expect(await launcher().request(DM_ORIGIN, dmRef(1), "restart")).toBe(
			"이미 재시작이 진행 중입니다(jabbu-apply-20261114-190000-ab12)",
		);
		const list = host.commands.find((cmd) => cmd[2] === "list-units");
		expect(list?.at(-1)).toBe("jabbu-apply-*");
		expect(spawns(host)).toHaveLength(0);
	});

	test("a checkout apply would SKIP is refused up front with the reason and what to do by hand", async () => {
		host.branch = "task/x";
		const notMain = await launcher().request(DM_ORIGIN, dmRef(1), "restart");
		expect(notMain).toStartWith('⚠️ 재시작하지 않았습니다: checkout is on branch "task/x", not main');
		expect(notMain).toContain("다시 `!restart`");
		host.branch = "main";
		host.srcStatus = " M src/daemon/daemon.ts\n";
		expect(await launcher().request(DM_ORIGIN, dmRef(1), "restart")).toContain(
			"uncommitted changes under src: 1 file(s)",
		);
		expect(spawns(host)).toHaveLength(0);
	});

	test("an origin with no report target is refused without a spawn", async () => {
		const answer = await launcher().request("jabbu/work/fix-a", "garbage", "restart");
		expect(answer).toStartWith("⚠️ 재시작하지 않았습니다: 결과를 알릴 곳");
		expect(spawns(host)).toHaveLength(0);
	});

	test("a failed systemd-run answers the reason and leaves the next !restart free to try", async () => {
		host.systemdRunRc = 1;
		const restart = launcher();
		expect(await restart.request(DM_ORIGIN, dmRef(1), "restart")).toBe(
			"⚠️ 재시작을 시작하지 못했습니다: systemd-run rc=1 Unit already exists",
		);
		host.systemdRunRc = 0;
		expect(await restart.request(DM_ORIGIN, dmRef(1), "restart")).toStartWith("🔄 재시작을 접수했습니다");
		expect(spawns(host)).toHaveLength(2);
	});

	test("a failed systemd-run on a host with no systemd user session says to restart by hand", async () => {
		host.systemdRunRc = 1;
		host.userSession = false;
		const answer = await launcher().request(DM_ORIGIN, dmRef(1), "restart");
		expect(answer).toStartWith("⚠️ 재시작을 시작하지 못했습니다: systemd-run rc=1");
		expect(answer).toContain("systemd user 세션이 없습니다");
		expect(answer).toContain("docs/install.md#systemd-없는-호스트");
	});

	test("a failed list-units with no systemd user session names the missing session", async () => {
		host.listUnitsRc = 1;
		host.userSession = false;
		const answer = await launcher().request(DM_ORIGIN, dmRef(1), "restart");
		expect(answer).toStartWith("⚠️ 재시작하지 않았습니다: systemctl --user list-units rc=1");
		expect(answer).toContain("systemd user 세션이 없습니다");
		expect(spawns(host)).toHaveLength(0);
	});

	test("a failed list-units with a user session carries no session hint", async () => {
		host.listUnitsRc = 1;
		const answer = await launcher().request(DM_ORIGIN, dmRef(1), "restart");
		expect(answer).not.toContain("systemd user 세션이 없습니다");
	});
});

describe("!restart through the daemon", () => {
	let home: TestHome;
	let daemon: Daemon;
	let discord: WaitingDiscordTransport;
	let host: Host;
	let drivers: FakeOmpDriver[];
	const sessions = new FakeSessionStore();

	async function boot(holdTurns = false): Promise<Daemon> {
		discord = new WaitingDiscordTransport();
		const started = testDaemon({
			config: home.config,
			channels: [discordBinding(discord)],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			bootId: `boot-${Math.random()}`,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			stopDrainMs: 250,
			restart: { run: fakeRun(host), isExecutable: (path) => path === BUN, pathEnv: PATH_ENV, repoDir: "/r" },
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns });
				drivers.push(driver);
				return driver;
			},
		});
		await started.start();
		return started;
	}

	beforeEach(() => {
		home = makeHome("jabbu-restart-daemon-");
		host = makeHost();
		drivers = [];
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const dm = (text: string, n: number) => discord.emitMessage(ownerMessage(ts(n), text));

	test("AC-3c: during a drain a !restart is answered at once, nothing pending", async () => {
		daemon = await boot();
		daemon.setDraining(true);
		await dm("!restart", 1);
		await discord.waitForPosts((text) => text === RESTART_DRAINING_TEXT);
		await dm("!restart", 2);
		await discord.waitForPosts((text) => text === RESTART_DRAINING_TEXT, 2);
		const rows = daemon.store.listInbound();
		expect(rows).toHaveLength(2);
		expect(rows.filter((row) => row.state === "pending")).toEqual([]);
		expect(daemon.store.listDeliveries({}).every((d) => d.opRef.startsWith("restart:"))).toBe(true);
		// The next process resumes whatever is pending: no !restart is among it, so nothing launches.
		await daemon.stop();
		daemon = await boot();
		daemon.setDraining(false);
		expect(spawns(host)).toHaveLength(0);
		expect(drivers).toHaveLength(0);
	});

	test("AC-3: outside a drain the !restart launches one unit and the answer lands in its thread", async () => {
		daemon = await boot();
		await dm("!restart", 1);
		await discord.waitForPosts((text) => text.startsWith("🔄 재시작을 접수했습니다"));
		const [argv] = spawns(host);
		expect(argv).toContain("--report-plain");
		expect(argv?.slice(argv.indexOf("--report-origin"), argv.indexOf("--report-origin") + 4)).toEqual([
			"--report-origin",
			DM_ORIGIN,
			"--report-thread",
			ts(1),
		]);
		expect(drivers).toHaveLength(0);
	});

	test("the release notice's update button launches one update unit reporting under the notice; nobody else can press it", async () => {
		daemon = await boot();
		const press = (userId: string, id: string, customId = RELEASE_UPDATE_ACTION) =>
			discord.emitInteraction({
				id,
				application_id: "600000000000000000",
				type: 3,
				token: `tok-${id}`,
				channel_id: OWNER_DM,
				user: { id: userId },
				data: { custom_id: customId, component_type: 2 },
				message: { id: ts(7), channel_id: OWNER_DM },
			});
		await press("100000000000000099", "850000000000000001");
		await press(OWNER, "850000000000000003", `${RELEASE_UPDATE_ACTION}:--no-code-rollback`);
		expect(spawns(host)).toHaveLength(0);
		await press(OWNER, "850000000000000002", releaseUpdateActionId("v0.2.42"));
		const [argv] = spawns(host);
		const at = argv?.indexOf("update") ?? -1;
		expect(argv?.slice(at, at + 10)).toEqual([
			"update",
			"--tag",
			"v0.2.42",
			"--stamp",
			argv?.[at + 4] ?? "",
			"--report-origin",
			`discord/ch/${OWNER_DM}`,
			"--report-thread",
			ts(7),
			"--report-plain",
		]);
		expect(drivers).toHaveLength(0);
	});

	test("the legacy untagged release update button still launches update without --tag", async () => {
		daemon = await boot();
		await discord.emitInteraction({
			id: "850000000000000004",
			application_id: "600000000000000000",
			type: 3,
			token: "tok-legacy",
			channel_id: OWNER_DM,
			user: { id: OWNER },
			data: { custom_id: RELEASE_UPDATE_ACTION, component_type: 2 },
			message: { id: ts(7), channel_id: OWNER_DM },
		});
		const [argv] = spawns(host);
		const at = argv?.indexOf("update") ?? -1;
		expect(argv?.slice(at, at + 8)).toEqual([
			"update",
			"--stamp",
			argv?.[at + 2] ?? "",
			"--report-origin",
			`discord/ch/${OWNER_DM}`,
			"--report-thread",
			ts(7),
			"--report-plain",
		]);
		expect(drivers).toHaveLength(0);
	});

	test("AC-5: IPC notify posts one delivery in the thread with no inbound row, turn or omp session; bad input is refused", async () => {
		daemon = await boot();
		const socket = join(home.dir, "jabbu.sock");
		expect(
			await callDaemon(socket, {
				op: "notify",
				origin: DM_ORIGIN,
				thread: ts(5),
				stamp: "20261114-191500",
				text: "✅ 재시작 완료 · aaaaaaa · gates 이상 없음\n영수증 /h/logs/apply-20261114-191500.json",
			}),
		).toEqual({ ok: true, opRef: "notify:20261114-191500" });
		await discord.waitForPosts((text) => text.startsWith("✅ 재시작 완료"));
		const post = discord.posts((text) => text.startsWith("✅ 재시작 완료"))[0];
		expect(post?.channelId).toBe(OWNER_DM);
		expect(post?.messageReference?.messageId).toBe(ts(5));
		expect(daemon.store.listDeliveries({}).map((d) => [d.opRef, d.threadRef])).toEqual([
			["notify:20261114-191500", dmRef(5)],
		]);
		expect(daemon.store.listInbound()).toEqual([]);
		expect(drivers).toHaveLength(0);
		for (const bad of [
			{ op: "notify", origin: `discord/ch/${DISCORD_CH}/t/${DISCORD_ROOT}`, text: "x" },
			{ op: "notify", origin: "teams/dm/t0123456789abcdef", text: "x" },
			{ op: "notify", origin: "slack/dm/D1", text: "x" },
			{ op: "notify", origin: DM_ORIGIN, text: "   " },
			{ op: "notify", origin: DM_ORIGIN },
			{ op: "notify", origin: DM_ORIGIN, thread: "not-a-ts", text: "x" },
		]) {
			expect(await callDaemon(socket, bad)).toMatchObject({ ok: false });
		}
		expect(daemon.store.listDeliveries({})).toHaveLength(1);
	});

	test("AC-3d: the restart answer and a notify line in a running turn's thread leave its ⏳ status and 👀 alone", async () => {
		daemon = await boot(true);
		await dm("긴 작업", 1);
		await discord.waitForPosts((text) => text.startsWith("⏳"));
		const statusId = discord.posts((text) => text.startsWith("⏳"))[0]?.id;
		await dm("!restart", 2);
		await discord.waitForPosts((text) => text.startsWith("🔄 재시작을 접수했습니다"));
		const accepted = discord.posts((text) => text.startsWith("🔄 재시작을 접수했습니다"))[0]?.content ?? "";
		expect(accepted).toContain("기다리지 않으려면 먼저 `!stop`");
		const thread = daemon.store.getInbound(dmRef(1))?.threadRef ?? "";
		const root = thread.slice(thread.indexOf(":") + 1);
		await callDaemon(join(home.dir, "jabbu.sock"), {
			op: "notify",
			origin: DM_ORIGIN,
			thread: root,
			text: "⚠️ 재시작 skipped · aaaaaaa",
		});
		await discord.waitForPosts((text) => text.startsWith("⚠️ 재시작 skipped"));
		await daemon.pump();
		expect(discord.calls.filter((c) => c.method === "deleteMessage")).toEqual([]);
		const statusUpdates = discord.calls.flatMap((c) =>
			c.method === "editMessage" && c.messageId === statusId ? [c.content ?? ""] : [],
		);
		expect(statusUpdates.filter((text) => !text.startsWith("⏳"))).toEqual([]);
		expect(discord.calls.filter((c) => c.method === "addReaction" && c.emoji === "✅")).toEqual([]);
		expect(daemon.store.getInbound(dmRef(1))?.state).toBe("dispatched");
	});

	test("AC-3d: a notify line in a thread with no running status is not stamped ✅ (finishUntracked)", async () => {
		daemon = await boot();
		await callDaemon(join(home.dir, "jabbu.sock"), {
			op: "notify",
			origin: DM_ORIGIN,
			thread: ts(9),
			text: "✅ 재시작 완료 · aaaaaaa · gates 이상 없음",
		});
		await discord.waitForPosts((text) => text.startsWith("✅ 재시작 완료"));
		await daemon.pump();
		expect(discord.calls.filter((c) => c.method === "addReaction")).toEqual([]);
	});
});

describe("restart-check", () => {
	const ORIGIN = "discord/dm/200000000000000011";
	const OTHER = "discord/dm/200000000000000012";
	const HANDOFF_KEY = `handoff:${ORIGIN}`;

	let dir: string;
	let sessionsRoot: string;
	let store: Store;
	let drivers: FakeOmpDriver[];
	let sessionStore: FakeSessionStore;
	let router: OriginRouter;
	let failPrompts: number;
	let counter = 0;

	const clock = { now: () => 2_000_000 };
	const log = () => createLogger({ sink: () => undefined, clock, redact });

	function makeRouter(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot,
			log: log(),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessionStore, holdTurns: true });
				const prompt = driver.prompt.bind(driver);
				driver.prompt = async (text) => {
					if (failPrompts > 0) {
						failPrompts--;
						throw new OmpDriverError("rpc_error", "prompt refused");
					}
					return prompt(text);
				};
				drivers.push(driver);
				return driver;
			},
		});
	}

	function msg(text: string): InboundRecord {
		const id = `r${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
	}

	const allPrompts = (): string[] =>
		drivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:")).map((c) => c.slice("prompt:".length)));

	/** Routes a message and lets its held turn finish; the prompt has been sent by then. */
	async function chatTurn(text: string): Promise<void> {
		await router.route(msg(text));
		const driver = drivers.at(-1);
		if (!driver) throw new Error("no driver started");
		const seen = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			seen.resolve();
		});
		driver.release();
		await seen.promise;
		await router.mailbox(ORIGIN).sweepIdle();
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-restart-check-"));
		sessionsRoot = join(dir, "sessions");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		failPrompts = 0;
		sessionStore = new FakeSessionStore();
		router = makeRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("restart check cursor", () => {
		test("note shape; read leaves the cursor, spend clears it with the handoff cursor and spares other origins", () => {
			expect(RESTART_CHECK_NOTE.startsWith("[재시작 확인]")).toBe(true);
			expect(RESTART_CHECK_NOTE.endsWith(CUT_CALL_CHECK)).toBe(true);
			expect(CONTINUE_PROMPT).toContain(CUT_CALL_CHECK);
			expect(restartCheckNote(store, ORIGIN)).toBeNull();
			markRestartCheck(store, ORIGIN, "op-1");
			markRestartCheck(store, OTHER, "op-2");
			store.setCursor(HANDOFF_KEY, "{}");
			expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);
			expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);
			spendTurnContextCursors(store, ORIGIN);
			expect(restartCheckNote(store, ORIGIN)).toBeNull();
			expect(store.getCursor(HANDOFF_KEY)).toBeUndefined();
			expect(restartCheckNote(store, OTHER)).toBe(RESTART_CHECK_NOTE);
			clearRestartCheck(store, OTHER);
			expect(restartCheckNote(store, OTHER)).toBeNull();
		});

		test("resolveSessionContextBlock: note alone, or in front of the picked block", () => {
			store.ensureOrigin(ORIGIN, sessionDirFor(sessionsRoot, ORIGIN, 1));
			store.recordInbound({ originKey: ORIGIN, platformMessageId: "q1", textRef: "질문", threadRef: "t-q1" });
			const row = store.getInbound("q1");
			const epoch = store.getOrigin(ORIGIN)?.epoch;
			if (!row || epoch === undefined) throw new Error("fixture missing");
			const deps = { store, originKey: ORIGIN };
			const none = { coldResume: undefined, rotated: false, fresh: false };
			markRestartCheck(store, ORIGIN, "op-1");
			expect(resolveSessionContextBlock(deps, row, none)).toBe(RESTART_CHECK_NOTE);
			store.setCursor(HANDOFF_KEY, JSON.stringify({ previousEpoch: epoch - 1, targetEpoch: epoch, note: "인계 메모" }));
			const withNote = resolveSessionContextBlock(deps, row, none);
			clearRestartCheck(store, ORIGIN);
			const block = resolveSessionContextBlock(deps, row, none);
			expect(block).toContain("인계 메모");
			expect(withNote).toBe(`${RESTART_CHECK_NOTE}\n\n${block}`);
		});
	});

	describe("restart check in the next turn", () => {
		test("first prompt carries the line, the cursor is spent, the next prompt is clean", async () => {
			markRestartCheck(store, ORIGIN, "op-1");
			await chatTurn("첫 질문");
			expect(allPrompts()[0]).toContain("[재시작 확인]");
			expect(restartCheckNote(store, ORIGIN)).toBeNull();
			await chatTurn("두 번째 질문");
			expect(allPrompts()).toHaveLength(2);
			expect(allPrompts()[1]).not.toContain("[재시작 확인]");
		});

		test("a refused prompt keeps the cursor and the retry carries the line", async () => {
			markRestartCheck(store, ORIGIN, "op-1");
			failPrompts = 1;
			await router.route(msg("실패할 질문"));
			expect(allPrompts()).toEqual([]);
			expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);
			await chatTurn("재시도");
			expect(allPrompts()[0]).toContain("[재시작 확인]");
			expect(restartCheckNote(store, ORIGIN)).toBeNull();
		});

		test("unplanned restart recovery marks the origin; the next turn carries the line once", async () => {
			const sessionDir = sessionDirFor(sessionsRoot, ORIGIN, 1);
			store.ensureOrigin(ORIGIN, sessionDir);
			const previous = new FakeOmpDriver({ sessionDir, store: sessionStore, holdTurns: true });
			await previous.start();
			await previous.openSession();
			const leaf = await previous.leafId();
			const opRef = await previous.prompt("긴 작업");
			store.recordInbound({ originKey: ORIGIN, platformMessageId: "old1", textRef: "긴 작업", threadRef: "t-old1" });
			store.markDispatched("old1", { opRef, entryCursor: leaf });
			previous.crash(137);
			await previous.stop();

			const result = await recoverDispatched({
				store,
				driverFactory: (_origin, dirOf) => new FakeOmpDriver({ sessionDir: dirOf, store: sessionStore }),
				log: log(),
			});
			expect(result.interrupted).toBe(1);
			expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([INTERRUPTED_NOTICE]);
			expect(restartCheckNote(store, ORIGIN)).toBe(RESTART_CHECK_NOTE);

			await chatTurn("다시 해줘");
			expect(allPrompts()[0]).toContain("[재시작 확인]");
			await chatTurn("그 다음");
			expect(allPrompts()[1]).not.toContain("[재시작 확인]");
		});
	});
});
