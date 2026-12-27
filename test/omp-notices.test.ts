import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_ERROR_KINDS_MAX, OmpNotices } from "../src/daemon/omp-notices";
import type { Logger } from "../src/log";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import {
	expectNoProcessesMentioning,
	killSpawned,
	runMain,
	type SpawnedDaemon,
	spawnDaemon,
	TransportLog,
} from "./helpers/daemon-process";
import { until } from "./helpers/process-wait";
import { StandbyOmp } from "./helpers/standby-omp";

/** omp version changes and extension errors reach the owner: a real daemon process, a fake omp, a file-backed Discord. */
const ALERT = "300000000000000001";
const DM = `discord/dm/${OWNER_DM}`;
const CHANNEL = "discord/ch/400000000000000001";
const OLD = "omp/19.0.0";
const NEW = "omp/19.9.9";
const TIMEOUT_MS = 40_000;
/** Shorter than the test's own deadline, so a missing event says which one. */
const WAIT_MS = 15_000;
const FAKE_KEY = `sk-${"TEST".repeat(6)}`;

let home: TestHome;
let omp: StandbyOmp;
let log: TransportLog;
let tmp: string;

beforeEach(() => {
	home = makeHome("jabbu-omp-notices-");
	omp = new StandbyOmp(home.dir);
	log = new TransportLog(join(home.dir, "transport.jsonl"));
	tmp = join(home.dir, "tmp");
	mkdirSync(tmp);
	configure({});
});

afterEach(async () => {
	killSpawned();
	omp.killAll();
	await expectNoProcessesMentioning(home.dir);
	home.remove();
});

function configure(over: Record<string, unknown>): void {
	const file = join(home.dir, "config.json");
	const config = JSON.parse(readFileSync(file, "utf8")) as { channels: { discord: Record<string, unknown> } };
	config.channels.discord.alertChannelId = ALERT;
	writeFileSync(file, JSON.stringify({ ...config, ompExecutable: omp.path, ...over }), { mode: 0o600 });
}

const record = (text: string): void => writeFileSync(join(home.dir, "omp-version"), text, { mode: 0o600 });

async function boot(): Promise<SpawnedDaemon> {
	const daemon = spawnDaemon(home.dir, log.path, { TMPDIR: tmp });
	await daemon.waitLog(/event=daemon_ready/);
	return daemon;
}

async function stop(daemon: SpawnedDaemon): Promise<void> {
	daemon.signal("SIGTERM");
	await daemon.waitLog(/event=daemon_stop/);
	expect(await daemon.exited).toBe(0);
}

const alerts = (): string[] =>
	log
		.posts()
		.filter((post) => post.channel === ALERT && post.text.includes("omp"))
		.map((post) => post.text);

const waitAlerts = (count: number) => log.waitFor(() => alerts().length >= count, `${count} omp notices`, WAIT_MS);

const lines = (daemon: SpawnedDaemon, event: string): string[] =>
	daemon
		.logs()
		.split("\n")
		.filter((line) => line.includes(`event=${event}`));

const checkSpawns = () => omp.spawns.filter((entry) => String(entry.argv).includes("jabbu-omp-check-"));

const checkDirs = (): string[] => readdirSync(tmp).filter((name) => name.startsWith("jabbu-omp-check-"));

/** An owner message in `origin`, resolved once its answer is posted. */
async function turn(origin: string, text: string): Promise<string> {
	const answers = () => log.posts().filter((post) => post.text.startsWith("answer from "));
	const before = answers().length;
	const injected = await runMain(home.dir, ["inject", "--origin", origin, "--as-owner", "--text", text]);
	expect(injected.code, injected.stderr).toBe(0);
	await log.waitFor(() => answers().length > before, `an answer in ${origin}`, WAIT_MS);
	return answers().at(-1)?.text ?? "";
}

describe("omp version change at daemon start", () => {
	test(
		"AC-D1: a changed version is checked once without a prompt and told once with both versions",
		async () => {
			record(`${OLD}\n`);
			const daemon = await boot();
			await waitAlerts(1);
			expect(checkDirs()).toEqual([]);
			await stop(daemon);
			expect(alerts()).toHaveLength(1);
			expect(alerts()[0]).toContain(OLD);
			expect(alerts()[0]).toContain(NEW);
			expect(alerts()[0]).toContain("연결을 확인했습니다");
			expect(checkSpawns()).toHaveLength(1);
			expect(omp.frames(checkSpawns()[0]?.pid ?? 0)).toEqual(["negotiate_protocol"]);
			expect(omp.running).toEqual([]);
		},
		TIMEOUT_MS,
	);

	test(
		"AC-D2: a new omp that dies before ready leaves a booted daemon, a failure notice and nothing behind",
		async () => {
			record(`${OLD}\n`);
			omp.failAt(0, "start");
			const daemon = await boot();
			await waitAlerts(1);
			expect(checkDirs()).toEqual([]);
			expect(omp.running).toEqual([]);
			await stop(daemon);
			expect(alerts()).toHaveLength(1);
			expect(alerts()[0]).toContain("실패");
			expect(alerts()[0]).toContain("jabbu-pocket omp trial");
		},
		TIMEOUT_MS,
	);

	for (const [name, recorded] of [
		["the same version", `${NEW}\n`],
		["no record", undefined],
		["an empty record", ""],
	] as const)
		test(
			`AC-D3: ${name} means no check and no notice`,
			async () => {
				if (recorded !== undefined) record(recorded);
				const daemon = await boot();
				await turn(DM, "hello");
				await stop(daemon);
				expect(lines(daemon, "omp_check_started")).toEqual([]);
				expect(checkSpawns()).toEqual([]);
				expect(alerts()).toEqual([]);
			},
			TIMEOUT_MS,
		);

	for (const [name, from, to] of [
		["a record of an unreadable version", "unknown", NEW],
		["a version that cannot be read now", OLD, "unknown"],
	] as const)
		test(
			`AC-D3: ${name} is logged and recorded as before, without a check or notice`,
			async () => {
				record(`${from}\n`);
				if (to === "unknown") omp.failVersionOnce();
				const daemon = await boot();
				await turn(DM, "hello");
				await stop(daemon);
				expect(lines(daemon, "omp_version_changed")).toHaveLength(1);
				expect(readFileSync(join(home.dir, "omp-version"), "utf8")).toBe(`${to}\n`);
				expect(lines(daemon, "omp_check_started")).toEqual([]);
				expect(checkSpawns()).toEqual([]);
				expect(alerts()).toEqual([]);
			},
			TIMEOUT_MS,
		);

	test(
		"AC-D6: stopping the daemon during the check ends its child without waiting for ready and removes its folder",
		async () => {
			record(`${OLD}\n`);
			omp.holdReady(true);
			const daemon = await boot();
			await until(() => checkSpawns().length === 1, "the check child", WAIT_MS);
			const stopped = performance.now();
			await stop(daemon);
			expect(performance.now() - stopped).toBeLessThan(20_000); // wall-ok: the 30s ready deadline is what must not be waited out
			expect(omp.running).toEqual([]);
			expect(checkDirs()).toEqual([]);
			expect(alerts()).toEqual([]);
		},
		TIMEOUT_MS,
	);
});

describe("omp extension errors", () => {
	const failure = { type: "extension_error", extensionPath: "/x/rule-guards.ts", event: "tool_call", error: "boom" };

	test(
		"AC-D4: the same error three times in a turn and once from another conversation: four warnings, one notice",
		async () => {
			const daemon = await boot();
			omp.emit("prompt", [failure, failure, failure]);
			const first = await turn(DM, "[ext] one");
			omp.emit("prompt", [failure]);
			const second = await turn(CHANNEL, "[ext] two");
			await waitAlerts(1);
			await stop(daemon);
			const pids = omp.spawns.map((entry) => entry.pid);
			expect(pids).toHaveLength(2);
			// The answers are what they would be without the frames.
			expect([first, second].map((text) => text.split("\n")[0])).toEqual(pids.map((pid) => `answer from ${pid}`));
			expect(lines(daemon, "omp_extension_error")).toHaveLength(4);
			expect(alerts()).toHaveLength(1);
			expect(alerts()[0]).toContain("rule-guards.ts");
			expect(alerts()[0]).toContain("tool_call");
		},
		TIMEOUT_MS,
	);

	test(
		"AC-D5: missing and non-string fields are left out and secret-shaped text is masked",
		async () => {
			const daemon = await boot();
			omp.emit("prompt", [
				{ type: "extension_error" },
				{ type: "extension_error", extensionPath: 5, event: {}, error: null },
				{ ...failure, error: `token ${FAKE_KEY} refused` },
			]);
			await turn(DM, "[ext]");
			await waitAlerts(2);
			await stop(daemon);
			const warned = lines(daemon, "omp_extension_error");
			expect(warned).toHaveLength(3);
			expect(warned[0]).not.toContain("extension=");
			expect(warned[1]).not.toContain("error=");
			expect(warned[2]).toContain("[REDACTED]");
			expect(alerts()).toHaveLength(2);
			expect(daemon.logs() + alerts().join("\n")).not.toContain(FAKE_KEY);
		},
		TIMEOUT_MS,
	);

	test(
		"AC-D7: an error of the child started ahead is logged and told before any conversation takes it",
		async () => {
			configure({ standbyOmp: true });
			omp.emit("standby", [failure]);
			const daemon = await boot();
			await turn(DM, "hello"); // the first conversation tells where the next one is expected
			await waitAlerts(1);
			await stop(daemon);
			const ahead = omp.spawns.find((entry) => String(entry.argv).includes("/standby/"));
			expect(omp.frames(ahead?.pid ?? 0)).not.toContain("prompt");
			expect(lines(daemon, "omp_extension_error")).toHaveLength(1);
			expect(alerts()).toHaveLength(1);
		},
		TIMEOUT_MS,
	);
});

describe("OmpNotices", () => {
	const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };

	test(
		"AC-D2: a new omp that is not ready by the cap is stopped, reported and leaves no folder",
		async () => {
			omp.holdReady(true);
			const posted = Promise.withResolvers<string>();
			let cwd = "";
			const notices = new OmpNotices(silent, {
				from: OLD,
				to: NEW,
				timeoutMs: 100,
				options: (dir) => {
					cwd = dir;
					return { ompExecutable: omp.path, cwd: dir };
				},
			});
			notices.ready(async (text) => {
				posted.resolve(text);
				return true;
			});
			expect(await posted.promise).toContain("did not connect within 0.1s");
			expect(omp.running).toEqual([]);
			expect(existsSync(cwd)).toBe(false);
			await notices.close();
		},
		TIMEOUT_MS,
	);

	test("an undelivered notice is sent again by the next same error, a delivered one is not", async () => {
		const texts: string[] = [];
		const notices = new OmpNotices(silent);
		const answer = [false, true];
		notices.ready(async (text) => {
			texts.push(text);
			return answer.shift() ?? true;
		});
		for (let i = 0; i < 3; i++) {
			notices.extensionError({ extensionPath: "/x/a.ts", event: "tool_call" });
			await Bun.sleep(0); // sleep-ok: one macrotask lets the already resolved post settle
		}
		expect(texts).toHaveLength(2);
	});

	test("past the cap of remembered kinds a new kind is only logged", async () => {
		let posts = 0;
		const warned: string[] = [];
		const notices = new OmpNotices({ ...silent, warn: (event) => void warned.push(event) });
		notices.ready(async () => {
			posts++;
			return true;
		});
		for (let i = 0; i <= EXTENSION_ERROR_KINDS_MAX; i++)
			notices.extensionError({ extensionPath: "/x/a.ts", event: `e${i}` });
		await Bun.sleep(0); // sleep-ok: one macrotask lets the already resolved posts settle
		expect(warned).toHaveLength(EXTENSION_ERROR_KINDS_MAX + 1);
		expect(posts).toBe(EXTENSION_ERROR_KINDS_MAX);
	});
});
