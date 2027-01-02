import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { checkCoreDumpLimit } from "../src/daemon/core-dump";
import { checkBackupBundle, checkDiscord, checkInjectedFiles, runDoctor } from "../src/daemon/doctor";
import { checkDiscordGateway, checkSweepHeartbeat } from "../src/daemon/doctor-checks";
import { checkOmpConfigModels, listAgyModels } from "../src/daemon/doctor-models";
import {
	checkOmpEmbeddingCoverage,
	checkOmpPromptFileSupport,
	countOmpModels,
	listOmpModels,
	readJudgeRole,
	readOmpDoctorConfig,
} from "../src/daemon/doctor-omp";
import { checkConfigRepos } from "../src/daemon/doctor-repos";
import { checkSupervisor } from "../src/daemon/doctor-supervisor";
import { STAMP_FILE } from "../src/ops/backup";
import { SWEEP_STALLED_MS } from "../src/ops/gates";
import { SWEEP_HEARTBEAT_FILE } from "../src/ops/heartbeat";
import { readVersion } from "../src/ops/read-version";
import type { RunResult } from "../src/ops/run-types";
import { renderUnits } from "../src/ops/units-render";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runBounded } from "./helpers/bounded-child";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";
import { git, makeRepo } from "./helpers/git-fixtures";

// `jabbu-pocket doctor`'s Discord lines: token file mode, GET /users/@me and
// GET /gateway/bot, on a fake fetch; nothing when Discord is off.
describe("doctor", () => {
	let home: TestHome;
	let lines: string[];
	let seen: Array<{ url: string; auth: string | null }>;

	const repos: string[] = [];
	const SRC = join(import.meta.dir, "..", "src");

	const report = (ok: boolean, name: string, detail: string): void => {
		lines.push(`${ok ? "ok" : "fail"} ${name}: ${detail}`);
	};
	const warn = (name: string, detail: string): void => {
		lines.push(`warn ${name}: ${detail}`);
	};

	function fakeFetch(answers: Record<string, () => Response>): typeof fetch {
		const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = String(input instanceof Request ? input.url : input);
			seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
			const route = Object.keys(answers).find((path) => url.endsWith(path));
			return route === undefined ? new Response("{}", { status: 404 }) : (answers[route]?.() ?? new Response());
		};
		return Object.assign(impl, { preconnect: fetch.preconnect });
	}

	const healthy = {
		"/users/@me": () => Response.json({ id: "500000000000000000", username: "jabbu" }),
		"/gateway/bot": () => Response.json({ url: "wss://gateway.discord.gg", shards: 1 }),
	};
	const refused = {
		"/users/@me": () => Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 }),
		"/gateway/bot": () => Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 }),
	};

	function mkfifo(path: string): void {
		expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
	}

	/** Sets (or removes, with `undefined`) one top-level key in the test home's config.json; returns that file's path. */
	function setConfigKey(key: string, value: unknown): string {
		const configPath = join(home.dir, "config.json");
		const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
		if (value === undefined) delete config[key];
		else config[key] = value;
		writeFileSync(configPath, JSON.stringify(config, null, 2));
		return configPath;
	}

	/** Writes (or removes, with `undefined`) `ompConfigOverlay` in the test home's config.json and points it at a real file. */
	function writeOverlay(content: string | undefined): void {
		const overlayPath = join(home.dir, "overlay.yml");
		if (content === undefined) rmSync(overlayPath, { force: true });
		else writeFileSync(overlayPath, content);
		setConfigKey("ompConfigOverlay", content === undefined ? undefined : overlayPath);
	}

	/** A stand-in omp at `<home>/fake-omp` running the given script body. */
	function fakeOmp(body: string): string {
		const path = join(home.dir, "fake-omp");
		writeFileSync(path, `#!/bin/sh\n${body}\n`);
		chmodSync(path, 0o755);
		return path;
	}

	/**
	 * Makes the configured omp a stand-in answering `--version`, `models --json` with `models`, `config list --json` with
	 * `roles` and, like the real one, judge-only models only under `--kind judge` (the shell command `judgeCommand`).
	 */
	function probedOmp(models: string, roles: string, judgeCommand = `echo '{"models":[]}'`): void {
		const path = home.config.ompExecutable;
		writeFileSync(
			path,
			`#!/bin/sh
case "$*" in
--version) echo 'omp 9.9.9' ;;
"models --json --kind judge") ${judgeCommand} ;;
models*) echo '${models}' ;;
*) echo '${roles}' ;;
esac
`,
		);
		chmodSync(path, 0o755);
	}

	/** Runs the doctor offline over `dir` in this process; returns its exit code and report lines. */
	async function runOffline(dir = home.dir, repoDir?: string): Promise<{ code: number; out: string[] }> {
		const out: string[] = [];
		const code = await runDoctor(dir, (line) => out.push(line), repoDir, OFFLINE_DOCTOR);
		return { code, out };
	}

	/** Runs the doctor offline over the test home in a fresh bun with `env`; returns the report lines holding `needle`. */
	async function childDoctorLines(
		needle: string,
		env: Record<string, string | undefined> = process.env,
	): Promise<string[]> {
		const proc = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { runDoctor } from ${JSON.stringify(join(SRC, "daemon", "doctor"))};
			import { OFFLINE_DOCTOR } from ${JSON.stringify(join(import.meta.dir, "helpers", "doctor-network"))};
			const out = [];
			await runDoctor(${JSON.stringify(home.dir)}, (line) => out.push(line), undefined, OFFLINE_DOCTOR);
			console.log(JSON.stringify(out.filter((line) => line.includes(${JSON.stringify(needle)}))));`,
			],
			{ env, stdout: "pipe", stderr: "pipe" },
		);
		const out = JSON.parse((await new Response(proc.stdout).text()).trim() || "[]") as string[];
		await proc.exited;
		return out;
	}

	beforeEach(() => {
		home = makeHome("jabbu-doctor-");
		lines = [];
		seen = [];
	});

	afterEach(() => {
		home.remove();
		for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("doctor: omp models", () => {
		test("counts the models a logged-in omp lists, and 0 when no provider is logged in", async () => {
			expect(await countOmpModels(fakeOmp(`echo '{"models":[{"id":"a"},{"id":"b"}]}'`))).toBe(2);
			expect(await countOmpModels(fakeOmp(`echo '{"models":[]}'`))).toBe(0);
		});

		test("lists the models as provider/id, or the bare id when no provider is named", async () => {
			expect(await listOmpModels(fakeOmp(`echo '{"models":[{"provider":"anthropic","id":"a"},{"id":"b"}]}'`))).toEqual([
				"anthropic/a",
				"b",
			]);
			expect(await listOmpModels(fakeOmp(`echo '{"models":[]}'`))).toEqual([]);
		});

		test("an entry without an id is unparsable, not counted", async () => {
			expect(await listOmpModels(fakeOmp(`echo '{"models":[{"id":"a"},{}]}'`))).toBe("unparsable output");
			expect(await listOmpModels(fakeOmp(`echo '{"models":"nope"}'`))).toBe("unparsable output");
		});

		test("a failing, garbled or hanging omp is a reason, not a count", async () => {
			expect(await countOmpModels(fakeOmp("exit 3"))).toBe("omp models exited 3");
			expect(await countOmpModels(fakeOmp("echo not-json"))).toBe("unparsable output");
			expect(await countOmpModels(fakeOmp("exec sleep 5"), 200)).toBe("timeout after 0.2s");
			expect(await countOmpModels(home.dir)).toBe(`cannot run ${home.dir} (EACCES)`);
		});
	});

	// the `omp --version` probe ran with the daemon's whole env, bot secrets included.
	describe("doctor: omp --version probe env", () => {
		const FAKE_SECRETS = { SLACK_BOT_TOKEN: "xoxb-TEST-0", SLACK_APP_TOKEN: "xapp-TEST-0", JABBU_TEST_SECRET: "fake" };

		/** A stand-in omp that writes the env its `--version` call got to `dump` and answers a version. */
		function envDumpingOmp(path: string, dump: string): void {
			writeFileSync(path, `#!/bin/sh\nif [ "$1" = --version ]; then env > '${dump}'; echo 'omp 9.9.9'; fi\n`);
			chmodSync(path, 0o755);
		}

		/**
		 * Runs `code` in a fresh bun started with the fake secrets in its env, like a daemon whose unit or shell exports
		 * them (a child spawned without `env` inherits the startup env, not later `process.env` writes). Returns stdout.
		 */
		async function inBunWithSecrets(code: string): Promise<string> {
			const proc = Bun.spawn([process.execPath, "-e", code], {
				env: { ...process.env, ...FAKE_SECRETS },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, err, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect({ exitCode, err }).toEqual({ exitCode: 0, err: "" });
			return out.trim();
		}

		const namesIn = (dump: string): string[] =>
			readFileSync(dump, "utf8")
				.split("\n")
				.map((line) => line.split("=")[0] ?? "")
				.filter((name) => name !== "");

		const secretNamesIn = (dump: string): string[] =>
			namesIn(dump).filter((name) => name.startsWith("SLACK_") || name.startsWith("JABBU_"));

		test("readVersion gives the child no SLACK_/JABBU_ env by default", async () => {
			const omp = join(home.dir, "env-omp");
			const dump = join(home.dir, "env.txt");
			envDumpingOmp(omp, dump);
			const version = await inBunWithSecrets(
				`import { readVersion } from ${JSON.stringify(join(SRC, "ops", "read-version"))};
			console.log(await readVersion([${JSON.stringify(omp)}, "--version"]));`,
			);
			expect(version).toBe("omp 9.9.9");
			expect(namesIn(dump)).toContain("PATH");
			expect(secretNamesIn(dump)).toEqual([]);
		});

		test("readVersion runs the child with a caller's env when one is given", async () => {
			const omp = join(home.dir, "env-omp");
			const dump = join(home.dir, "env.txt");
			envDumpingOmp(omp, dump);
			const env = { PATH: process.env.PATH ?? "", PROBE_ONLY: "1" };
			expect(await readVersion([omp, "--version"], 2_000, env)).toBe("omp 9.9.9");
			expect(namesIn(dump)).toContain("PROBE_ONLY");
		});

		test("the doctor's omp line probes the configured omp without the bot's secret env", async () => {
			const dump = join(home.dir, "env.txt");
			envDumpingOmp(home.config.ompExecutable, dump);
			const line = await inBunWithSecrets(
				`import { runDoctor } from ${JSON.stringify(join(SRC, "daemon", "doctor"))};
			import { OFFLINE_DOCTOR } from ${JSON.stringify(join(import.meta.dir, "helpers", "doctor-network"))};
			const out = [];
			await runDoctor(${JSON.stringify(home.dir)}, (line) => out.push(line), undefined, OFFLINE_DOCTOR);
			console.log(out.find((line) => line.includes(" omp: ")));`,
			);
			expect(line).toContain("omp 9.9.9");
			expect(secretNamesIn(dump)).toEqual([]);
			// Compare whole env values, not substrings: a secret value must never appear as an env value, but
			// an unrelated variable (e.g. GITHUB_HEAD_REF=...-fake-...) may legitimately contain it as a substring.
			const dumpedValues = readFileSync(dump, "utf8")
				.split("\n")
				.map((entry) => entry.slice(entry.indexOf("=") + 1));
			for (const value of Object.values(FAKE_SECRETS)) expect(dumpedValues).not.toContain(value);
		});
	});

	describe("qa50b I-18: the doctor's bun line", () => {
		test("shows the version of the bun found on PATH, not the running one's", async () => {
			const bin = join(home.dir, "fake-bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "bun"), "#!/bin/sh\necho 0.0.1\n");
			chmodSync(join(bin, "bun"), 0o755);
			const [line] = await childDoctorLines(" bun: ", { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` });
			expect(line).toContain(`${join(bin, "bun")} 0.0.1`);
			expect(line).toContain(`running ${Bun.version}`);
		}, 30_000); // spawns a bun child that runs every doctor probe: slow on a 2-core machine

		/** The in-process doctor's bun line for a repo whose package.json asks for bun `floor`. */
		async function bunLineFor(floor: string): Promise<string | undefined> {
			const fakeRepo = join(home.dir, "fake-repo");
			mkdirSync(fakeRepo);
			writeFileSync(join(fakeRepo, "package.json"), JSON.stringify({ engines: { bun: floor } }));
			const { out } = await runOffline(home.dir, fakeRepo);
			return out.find((entry) => entry.includes(" bun: "));
		}

		test("fails the bun line when the running bun is below the engines floor (r34 F5)", async () => {
			const line = await bunLineFor(">=99.0.0");
			expect(line).toMatch(/^fail bun: /);
			expect(line).toContain("needs bun >=99.0.0");
		});

		test("passes the bun line when the running bun meets the engines floor (r34 F5)", async () => {
			expect(await bunLineFor(">=1.0.0")).toMatch(/^ok bun: /);
		});
	});

	describe("doctor: home", () => {
		test("a home that does not exist yet says to run init first", async () => {
			const missing = join(home.dir, "no-such-home");
			const { out } = await runOffline(missing);
			expect(out).toContain(`fail home: ${missing} missing (no home yet: run the \`init\` command first)`);
		});

		test("a missing home stays silent on backup bundle and says the home is missing on logs (r55 newuser F3)", async () => {
			const missing = join(home.dir, "no-such-home");
			const { out } = await runOffline(missing);
			expect(out.some((line) => line.includes("backup bundle"))).toBe(false);
			expect(out).toContain(
				`fail logs: ${join(missing, "logs")} missing (home ${missing} does not exist: run the \`init\` command first)`,
			);
			expect(out.some((line) => line.includes("not writable"))).toBe(false);
		});

		test("a deleted workspace fails the workspace line with the recreate command (r55 newuser F1)", async () => {
			rmSync(join(home.dir, "workspace"), { recursive: true });
			const { out } = await runOffline();
			expect(out).toContain(
				`fail workspace: ${join(home.dir, "workspace")} missing (mkdir -p ${join(home.dir, "workspace")} to recreate it)`,
			);
		});

		test("a file in the workspace's place fails the workspace line (r55 newuser F1)", async () => {
			rmSync(join(home.dir, "workspace"), { recursive: true });
			writeFileSync(join(home.dir, "workspace"), "x");
			const { out } = await runOffline();
			expect(out).toContain(
				`fail workspace: ${join(home.dir, "workspace")} is not a directory (mkdir -p ${join(home.dir, "workspace")} to recreate it)`,
			);
		});
	});

	describe("doctor: logs", () => {
		test("a missing logs dir is ok when the home is writable; a file in its place fails", async () => {
			const { out } = await runOffline();
			expect(out).toContain(`ok logs: ${join(home.dir, "logs")} not created yet (the daemon creates it at start)`);
			writeFileSync(join(home.dir, "logs"), "x");
			const failed = (await runOffline()).out;
			expect(failed).toContain(
				`fail logs: ${join(home.dir, "logs")} is not a directory (the daemon cannot create jabbu.log there)`,
			);
		});

		test("a live log file reports its size and rotations; a world-readable one warns", async () => {
			const dir = join(home.dir, "logs");
			mkdirSync(dir);
			writeFileSync(join(dir, "jabbu.log"), "line1\n");
			writeFileSync(join(dir, "jabbu.log.1"), "");
			chmodSync(join(dir, "jabbu.log"), 0o644);
			const { out } = await runOffline();
			expect(out).toContain(`ok logs: ${join(dir, "jabbu.log")} 6 bytes, 1 rotation, writable`);
			expect(out).toContain(
				`warn logs: ${join(dir, "jabbu.log")} is world-readable (the daemon tightens it to 0600 on open)`,
			);
		});
	});

	describe("doctor: agy accounts", () => {
		test("a missing order file is a fail line; a readable one is ok", async () => {
			setConfigKey("agent", "agy");
			const accountsDir = join(home.dir, "agy-accounts");
			mkdirSync(accountsDir);
			const configPath = setConfigKey("agyAccounts", { dir: accountsDir });
			const order = join(accountsDir, "order");
			const missing = (await runOffline()).out;
			expect(missing).toContain(
				`fail agy accounts: ${order} is not a readable file (check "agyAccounts.dir" in ${configPath})`,
			);
			writeFileSync(order, "default\n");
			const present = (await runOffline()).out;
			expect(present).toContain(`ok agy accounts: ${order} readable`);
		});
	});

	describe("doctor: config warnings", () => {
		test("an unknown key is one warn line per warning and never changes the exit code", async () => {
			const { code: before, out: clean } = await runOffline();
			expect(clean.filter((line) => line.startsWith("warn config:"))).toEqual([]);
			setConfigKey("bogusKey", true);
			const { code, out: warned } = await runOffline();
			expect(code).toBe(before);
			expect(warned).toContain("warn config: bogusKey (unknown_key)");
		});
	});

	describe("doctor: discord", () => {
		test("on: token mode, the bot user and the gateway each give one ok discord line; the token never shows", async () => {
			const config: JabbuConfig = home.config;
			const token = readFileSync(config.channels.discord?.botTokenFile ?? "", "utf8").trim();
			await checkDiscord(config, report, fakeFetch(healthy));
			expect(lines).toEqual([
				"ok discord token: mode=0600 expected=0600",
				"ok discord users/@me: bot_user_id=500000000000000000 username=jabbu",
				"ok discord gateway/bot: url=wss://gateway.discord.gg",
			]);
			expect(seen.map((s) => s.auth)).toEqual([`Bot ${token}`, `Bot ${token}`]);
			for (const line of lines) expect(line).not.toContain(token);
		});

		test("a refused token (401) is a fail discord line", async () => {
			const config = home.config;
			await checkDiscord(config, report, fakeFetch(refused));
			expect(lines[0]).toBe("ok discord token: mode=0600 expected=0600");
			expect(lines[1]?.startsWith("fail discord users/@me: ")).toBe(true);
			expect(lines[1]).toContain("401");
			expect(lines[2]?.startsWith("fail discord gateway/bot: ")).toBe(true);
		});

		test("a refused token (401) names the token file to fix (r55 newuser F4)", async () => {
			const config = home.config;
			await checkDiscord(config, report, fakeFetch(refused));
			expect(lines[1]).toContain("token rejected");
			expect(lines[1]).toContain(config.channels.discord?.botTokenFile ?? "");
			expect(lines[2]).toContain("token rejected");
		});

		test("a token file that is not 0600 fails and no request is made", async () => {
			const config = home.config;
			chmodSync(config.channels.discord?.botTokenFile ?? "", 0o644);
			await checkDiscord(config, report, fakeFetch(healthy));
			expect(lines).toEqual(["fail discord token: mode=0644 expected=0600"]);
			expect(seen).toHaveLength(0);
		});

		test("off: no discord line and no request", async () => {
			await checkDiscord({ ...home.config, channels: {} }, report, fakeFetch(healthy));
			expect(lines).toEqual([]);
			expect(seen).toHaveLength(0);
		});

		const now = Date.parse("2026-11-30T02:00:00.000Z");

		/** A heartbeat stamp as the daemon writes it, with the given Discord field and age, then the gateway check at `now`. */
		function checkStamp(discord: string | undefined, ageMs: number, sinceAgeMs = ageMs): void {
			const ts = new Date(now - ageMs).toISOString();
			const since = new Date(now - sinceAgeMs).toISOString();
			const field = discord === undefined ? "" : ` discord=${discord} discord_since=${since}`;
			writeFileSync(join(home.dir, SWEEP_HEARTBEAT_FILE), `ts=${ts} loop_ms=1${field} draining=0\n`);
			checkDiscordGateway(home.dir, home.config, report, now);
		}

		test("a fresh stamp with discord=down fails the gateway line: REST passes a 4014, doctor must not (r28 F1)", () => {
			// discord=down is the tombstone form: the daemon stamps down only from a detached adapter (r43 F2).
			checkStamp("down", 1_000);
			expect(lines).toHaveLength(1);
			expect(lines[0]?.startsWith("fail discord gateway: detached since=2026-11-30T01:59:59.000Z")).toBe(true);
		});

		test("a fresh stamp with discord=connecting says nothing: the adapter is alive and reconnecting (r43 F2)", () => {
			checkStamp("connecting", 1_000);
			expect(lines).toEqual([]);
		});

		test("a fresh stamp with discord=up is one ok gateway line", () => {
			checkStamp("up", 1_000);
			expect(lines).toEqual(["ok discord gateway: connected since=2026-11-30T01:59:59.000Z"]);
		});

		test("a stale stamp says nothing: the daemon is not running, so there is no live gateway to judge", () => {
			checkStamp("down", 10 * 60_000);
			expect(lines).toEqual([]);
		});

		test("a future-dated stamp says nothing: the sweep line already warns ts_in_future on it (r36 F4)", () => {
			// Past BACKUP_FUTURE_TOLERANCE_MS (1h): a smaller jump is within tolerance, like the gates' ts_in_future.
			checkStamp("down", -2 * 60 * 60_000);
			expect(lines).toEqual([]);
		});

		test("a fresh stamp with a future discord_since says nothing (r36 F4)", () => {
			checkStamp("down", 1_000, -2 * 60 * 60_000);
			expect(lines).toEqual([]);
		});

		test("no stamp, no discord field, or Discord off: no gateway line", () => {
			checkDiscordGateway(home.dir, home.config, report, now);
			checkStamp(undefined, 1_000);
			checkDiscordGateway(home.dir, { ...home.config, channels: {} }, report, now);
			expect(lines).toEqual([]);
		});

		test("a missing token file names the path and what to put there", async () => {
			const discord = home.config.channels.discord;
			if (discord === undefined) throw new Error("fixture has no discord channel");
			const missing = join(home.dir, "secrets", "no-such-token");
			await checkDiscord(
				{ ...home.config, channels: { discord: { ...discord, botTokenFile: missing } } },
				report,
				fakeFetch(healthy),
			);
			expect(lines).toEqual([`fail discord token: missing: ${missing} (put the bot token there, mode 0600)`]);
			expect(seen).toHaveLength(0);
		});
	});

	describe("doctor: core dump limit", () => {
		const check = (): string[] => {
			lines = [];
			checkCoreDumpLimit(home.dir, warn);
			return lines;
		};

		test("a daemon unit without LimitCORE=0 warns, one with it and the other units say nothing", () => {
			expect(check()).toEqual([]);
			writeFileSync(join(home.dir, "jabbu-gc.service"), "[Service]\n");
			writeFileSync(join(home.dir, "jabbu-dashboard.service"), "[Service]\n");
			expect(check()).toEqual([]);
			writeFileSync(join(home.dir, "jabbu.service"), "[Service]\nTimeoutStopSec=90\n");
			expect(check()).toHaveLength(1);
			writeFileSync(join(home.dir, "jabbu.service"), "[Service]\nLimitCORE=0\n");
			expect(check()).toEqual([]);
		});

		test("qa-z #7 an instance name with a dash is checked like the plain unit", () => {
			writeFileSync(join(home.dir, "jabbu-my-bot.service"), "[Service]\nTimeoutStopSec=90\n");
			expect(check()).toEqual([
				"warn core dump limit: jabbu-my-bot.service has no LimitCORE=0 (run: jabbu-pocket units render, then reload and restart)",
			]);
			writeFileSync(join(home.dir, "jabbu-my-bot.service"), "[Service]\nLimitCORE=0\n");
			// the -backup/-gc/-dashboard suffix filter still applies to instance names
			writeFileSync(join(home.dir, "jabbu-x-gc.service"), "[Service]\n");
			expect(check()).toEqual([]);
		});

		test("qa-z #65 the last LimitCORE assignment across drop-ins decides, not the unit file's alone", () => {
			const dropinDir = join(home.dir, "jabbu.service.d");
			mkdirSync(dropinDir);
			writeFileSync(join(home.dir, "jabbu.service"), "[Service]\nLimitCORE=0\n");
			writeFileSync(join(dropinDir, "90-override.conf"), "[Service]\nLimitCORE=infinity\n");
			expect(check()).toHaveLength(1);
			writeFileSync(join(dropinDir, "90-override.conf"), "[Service]\nLimitCORE=0\n");
			expect(check()).toEqual([]);
			// systemd applies drop-ins after the unit file, in lexical order: the newest assignment wins
			rmSync(join(dropinDir, "90-override.conf"));
			writeFileSync(join(home.dir, "jabbu.service"), "[Service]\n");
			writeFileSync(join(dropinDir, "10-limit.conf"), "[Service]\nLimitCORE=infinity\n");
			expect(check()).toHaveLength(1);
			writeFileSync(join(dropinDir, "10-limit.conf"), "[Service]\nLimitCORE=0\n");
			writeFileSync(join(dropinDir, "20-limit.conf"), "[Service]\nLimitCORE=infinity\n");
			expect(check()).toHaveLength(1);
			writeFileSync(join(dropinDir, "20-limit.conf"), "[Service]\nLimitCORE=0\n");
			expect(check()).toEqual([]);
		});

		test("a drop-in without a LimitCORE line keeps the unit file's 0", () => {
			const dropinDir = join(home.dir, "jabbu.service.d");
			mkdirSync(dropinDir);
			writeFileSync(join(home.dir, "jabbu.service"), "[Service]\nLimitCORE=0\n");
			writeFileSync(join(dropinDir, "restart-always.conf"), "[Service]\nRestart=always\n");
			expect(check()).toEqual([]);
		});

		test("a jabbu-<x>.service whose ExecStart is not the daemon is not judged", () => {
			writeFileSync(join(home.dir, "jabbu-apply-batch.service"), "[Service]\nExecStart=/bin/bash /x/apply-batch.sh\n");
			expect(check()).toEqual([]);
			writeFileSync(
				join(home.dir, "jabbu-bot.service"),
				"[Service]\nExecStart=/usr/bin/bun --no-env-file /repo/src/main.ts daemon\n",
			);
			expect(check()).toEqual([
				"warn core dump limit: jabbu-bot.service has no LimitCORE=0 (run: jabbu-pocket units render, then reload and restart)",
			]);
		});

		test("qa-z #60 a FIFO in a daemon unit's place warns, never blocks", async () => {
			mkfifo(join(home.dir, "jabbu-f.service"));
			const child = [
				`const { checkCoreDumpLimit } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "daemon", "core-dump.ts"))});`,
				"const warns = [];",
				`checkCoreDumpLimit(${JSON.stringify(home.dir)}, (name, detail) => warns.push("warn " + name + ": " + detail));`,
				"console.log(JSON.stringify(warns));",
			].join("\n");
			const result = await runBounded(child);
			expect(result.timedOut).toBe(false);
			expect(JSON.parse(result.stdout.trim())).toEqual(["warn core dump limit: jabbu-f.service is not a regular file"]);
		}, 30_000);
	});

	describe("doctor: injected files", () => {
		const workspace = (): string => {
			const dir = join(home.dir, "workspace");
			mkdirSync(dir, { recursive: true });
			return dir;
		};
		const check = (): string[] => {
			lines = [];
			checkInjectedFiles(home.dir, warn);
			return lines;
		};

		test("persona: a missing file and a file of any size say nothing (no size cap)", () => {
			expect(check()).toEqual([]);
			writeFileSync(join(workspace(), "persona.md"), "x".repeat(200_000));
			expect(check()).toEqual([]);
		});

		test("qa-l #10: a persona.md that is a directory is reported as not a regular file, not as injected", () => {
			mkdirSync(join(workspace(), "persona.md"));
			expect(check()).toEqual(["warn injected persona.md: EISDIR: not a regular file"]);
		});

		test("owner.md and soul.md symlinks are judged by their target: a regular file says nothing, a directory warns", () => {
			const target = join(home.dir, "notes");
			mkdirSync(target);
			writeFileSync(join(target, "owner.md"), "x".repeat(50_000));
			mkdirSync(join(target, "soul.md"));
			symlinkSync(join(target, "owner.md"), join(workspace(), "owner.md"));
			symlinkSync(join(target, "soul.md"), join(workspace(), "soul.md"));
			expect(check()).toEqual(["warn injected soul.md: EISDIR: not a regular file"]);
		});
	});

	describe("doctor: omp judge role", () => {
		const EMPTY_ROLES = `echo '{"modelRoles":{"value":{}}}'`;
		/** The judge role read back from a stand-in omp running `body` for `config list --json`. */
		const judgeOf = (body: string, overlay: string | undefined = "/h/o.yml", timeoutMs?: number) =>
			readJudgeRole(fakeOmp(body), overlay, timeoutMs);

		test("a set judge role reads back as the model omp resolves", async () => {
			const omp = fakeOmp(`echo '{"modelRoles":{"value":{"judge":"judge-test/fake-decision-model"}}}'`);
			expect(await readJudgeRole(omp, "/h/overlay.yml")).toEqual({ model: "judge-test/fake-decision-model" });
		});

		test("an empty, blank or absent judge role is missing; a role list without modelRoles too", async () => {
			expect(await judgeOf(`echo '{"modelRoles":{"value":{"judge":""}}}'`)).toEqual({ missing: true });
			expect(await judgeOf(`echo '{"modelRoles":{"value":{"judge":"   "}}}'`)).toEqual({ missing: true });
			expect(await judgeOf(EMPTY_ROLES)).toEqual({ missing: true });
			expect(await judgeOf(`echo '{}'`)).toEqual({ missing: true });
		});

		test("a config list that does not come back is 확인 불가, never a missing role", async () => {
			expect(await judgeOf("exit 4")).toEqual({ unreadable: "omp config list exited 4" });
			expect(await judgeOf("echo not-json")).toEqual({ unreadable: "unparsable output" });
			expect(await judgeOf("exec sleep 5", "/h/o.yml", 200)).toEqual({ unreadable: "timeout after 0.2s" });
		});

		test("an install without an overlay probes omp's global config without --config", async () => {
			const omp = fakeOmp(`
if [ "$1" = "config" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  echo '{"modelRoles":{"value":{"judge":"x/y"}}}'
else
  echo "unexpected args: $*" >&2
  exit 2
fi`);
			expect(await readJudgeRole(omp, undefined)).toEqual({ model: "x/y" });
			expect(await judgeOf(EMPTY_ROLES, undefined)).toEqual({ missing: true });
		});

		test("qa-z #9 a missing probe answer is checked against the overlay file itself", async () => {
			writeOverlay(`modelRoles:\n  judge: judge-test/fake-decision-model\n`);
			const overlay = join(home.dir, "overlay.yml");
			expect(await judgeOf(EMPTY_ROLES, overlay)).toEqual({ model: "judge-test/fake-decision-model" });
			// no judge in the overlay: the probe's missing stands
			writeOverlay(`memory:\n  backend: "off"\n`);
			expect(await judgeOf(EMPTY_ROLES, overlay)).toEqual({ missing: true });
			// an overlay that cannot be read adds nothing
			expect(await judgeOf(EMPTY_ROLES, home.dir)).toEqual({ missing: true });
		});
	});

	describe("doctor: omp judge line", () => {
		const probedJudge = (judgeJson: string): void => probedOmp('{"models":[{"id":"a"}]}', judgeJson);
		const judgeLine = async (): Promise<string | undefined> => (await childDoctorLines(" omp judge: "))[0];

		test("a set role is an ok line, also when the probe does not merge the overlay (qa-z #9)", async () => {
			writeOverlay(`modelRoles:\n  judge: judge-test/fake-decision-model\n`);
			probedJudge('{"modelRoles":{"value":{"judge":"judge-test/fake-decision-model"}}}');
			expect(await judgeLine()).toBe("ok omp judge: judge-test/fake-decision-model");

			// omp 19.1.0 answers `config list --json` without merging the overlay (modelRoles.value {}): the file's role
			// is the effective one for the bot's children, so it reads back as ok, not as a warning naming that overlay.
			probedJudge('{"modelRoles":{"value":{}}}');
			expect(await judgeLine()).toBe("ok omp judge: judge-test/fake-decision-model");
		}, 60_000);

		test("an empty role with no judge in the overlay is a warn that names the omp menu", async () => {
			writeOverlay(`memory:\n  backend: "off"\n`);
			probedJudge('{"modelRoles":{"value":{}}}');
			const warned = await judgeLine();
			expect(warned).toStartWith("warn omp judge: modelRoles.judge is empty");
			expect(warned).toContain("/models → Roles → Judge");
		}, 60_000);

		test("an install without an overlay probes omp's global config and reports ok or missing", async () => {
			writeOverlay(undefined);
			probedJudge('{"modelRoles":{"value":{"judge":"x/y"}}}');
			expect(await judgeLine()).toBe("ok omp judge: x/y");

			probedJudge('{"modelRoles":{"value":{}}}');
			const warned = await judgeLine();
			expect(warned).toStartWith("warn omp judge: modelRoles.judge is empty");
		}, 60_000);
	});

	describe("doctor: omp embedding coverage", () => {
		function seedMnemopiDb(
			path: string,
			opts: {
				wm?: Array<{ id: string; content: string; model?: string; supersededBy?: string }>;
				ep?: Array<{ id: string; content: string; model?: string; supersededBy?: string }>;
			},
		): void {
			mkdirSync(join(path, ".."), { recursive: true });
			const db = new Database(path, { strict: true });
			db.run("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, superseded_by TEXT)");
			db.run("CREATE TABLE episodic_memory (id TEXT PRIMARY KEY, content TEXT, superseded_by TEXT)");
			db.run("CREATE TABLE memory_embeddings (memory_id TEXT PRIMARY KEY, embedding_json TEXT NOT NULL, model TEXT)");
			for (const row of opts.wm ?? []) {
				db.query("INSERT INTO working_memory (id, content, superseded_by) VALUES (?, ?, ?)").run(
					row.id,
					row.content,
					row.supersededBy ?? null,
				);
				if (row.model !== undefined) {
					db.query("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)").run(
						row.id,
						"[0.1,0.2]",
						row.model,
					);
				}
			}
			for (const row of opts.ep ?? []) {
				db.query("INSERT INTO episodic_memory (id, content, superseded_by) VALUES (?, ?, ?)").run(
					row.id,
					row.content,
					row.supersededBy ?? null,
				);
				if (row.model !== undefined) {
					db.query("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, ?, ?)").run(
						row.id,
						"[0.1,0.2]",
						row.model,
					);
				}
			}
			db.close();
		}

		test("non-mnemopi backends emit no omp embedding line", async () => {
			await checkOmpEmbeddingCoverage({
				embedding: undefined,
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			await checkOmpEmbeddingCoverage({
				embedding: { backend: "off" },
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			expect(lines).toEqual([]);
		});

		test("mnemopi with noEmbeddings or missing endpoint warns clearly", async () => {
			await checkOmpEmbeddingCoverage({
				embedding: { backend: "mnemopi", noEmbeddings: true },
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			await checkOmpEmbeddingCoverage({
				embedding: { backend: "mnemopi", model: "m1" },
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			expect(lines).toHaveLength(2);
			expect(lines[0]).toStartWith("warn omp embedding: mnemopi.noEmbeddings=true");
			expect(lines[1]).toStartWith("warn omp embedding: mnemopi active without embeddingModel/embeddingApiUrl");
		});

		test("100% coverage reports ok; missing or stale other-model vectors warn with backfill hint", async () => {
			const dbPath = join(home.dir, "mnemopi.db");
			seedMnemopiDb(dbPath, {
				wm: [
					{ id: "w1", content: "a", model: "m1" },
					{ id: "w-old", content: "superseded", supersededBy: "w1" },
				],
				ep: [{ id: "e1", content: "b", model: "m1" }],
			});
			await checkOmpEmbeddingCoverage({
				embedding: {
					backend: "mnemopi",
					model: "m1",
					url: "http://127.0.0.1:8080/v1",
					dbPath,
				},
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			expect(lines).toEqual(["ok omp embedding: model=m1 covered=2/2 (100%)"]);

			lines = [];
			const db = new Database(dbPath, { strict: true });
			db.run("INSERT INTO episodic_memory (id, content, superseded_by) VALUES ('e2', 'c', NULL)");
			db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES ('e2', '[0.1]', 'old-m')");
			db.close();
			await checkOmpEmbeddingCoverage({
				embedding: {
					backend: "mnemopi",
					model: "m1",
					url: "http://127.0.0.1:8080/v1",
					dbPath,
					scoping: "global",
				},
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			expect(lines).toEqual([
				"warn omp embedding: model=m1 covered=2/3 (66%) missing=1 stale_other=1 (run: jabbu-pocket omp embedding backfill --main-only)",
			]);
		});

		test("scoping=global ignores unembedded banks/ dbs while non-global includes them", async () => {
			const agentDir = join(home.dir, "agent");
			const mainDb = join(agentDir, "memories", "mnemopi", "mnemopi.db");
			const bankDb = join(agentDir, "memories", "mnemopi", "banks", "repo-a", "mnemopi.db");
			seedMnemopiDb(mainDb, { wm: [{ id: "w1", content: "a", model: "m1" }] });
			seedMnemopiDb(bankDb, { wm: [{ id: "b1", content: "x" }] });

			await checkOmpEmbeddingCoverage({
				embedding: {
					backend: "mnemopi",
					model: "m1",
					url: "http://127.0.0.1:8080/v1",
					scoping: "global",
				},
				ompExecutable: "/bin/false",
				resolveAgentDir: async () => agentDir,
				report,
				warn,
			});
			expect(lines).toEqual(["ok omp embedding: model=m1 covered=1/1 (100%)"]);

			lines = [];
			await checkOmpEmbeddingCoverage({
				embedding: {
					backend: "mnemopi",
					model: "m1",
					url: "http://127.0.0.1:8080/v1",
					scoping: "bank",
				},
				ompExecutable: "/bin/false",
				resolveAgentDir: async () => agentDir,
				report,
				warn,
			});
			expect(lines).toEqual([
				"warn omp embedding: model=m1 covered=1/2 (50%) missing=1 (run: jabbu-pocket omp embedding backfill)",
			]);
		});

		test("corrupt db emits warn instead of throwing", async () => {
			const badDb = join(home.dir, "corrupt.db");
			writeFileSync(badDb, "not a sqlite database");
			await checkOmpEmbeddingCoverage({
				embedding: {
					backend: "mnemopi",
					model: "m1",
					url: "http://127.0.0.1:8080/v1",
					dbPath: badDb,
				},
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			expect(lines).toHaveLength(1);
			expect(lines[0]).toStartWith("warn omp embedding: mnemopi db unreadable: corrupt.db:");
			expect(lines[0]).not.toContain(home.dir);
		});

		test("a bank folder that cannot be listed warns without its path instead of stopping doctor", async () => {
			writeFileSync(join(home.dir, "banks"), "not a folder");
			await checkOmpEmbeddingCoverage({
				embedding: {
					backend: "mnemopi",
					model: "m1",
					url: "http://127.0.0.1:8080/v1",
					dbPath: join(home.dir, "mnemopi.db"),
				},
				ompExecutable: "/bin/false",
				report,
				warn,
			});
			expect(lines).toEqual(["warn omp embedding: mnemopi banks unreadable: ENOTDIR"]);
		});

		test("readOmpDoctorConfig reads overlay fallback and omits embeddingApiKey", async () => {
			const overlay = join(home.dir, "overlay.yml");
			writeFileSync(
				overlay,
				`modelRoles:\n  judge: j/model\nmemory:\n  backend: mnemopi\nmnemopi:\n  embeddingModel: m1\n  embeddingApiUrl: https://embed.example/v1\n  embeddingApiKey: should-never-leak\n  dbPath: ~/mem.db\n  scoping: global\n  noEmbeddings: false\n`,
			);
			const omp = fakeOmp(`echo '{}'`);
			const config = await readOmpDoctorConfig(omp, overlay);
			expect(config.judge).toEqual({ model: "j/model" });
			expect(config.embedding).toEqual({
				backend: "mnemopi",
				noEmbeddings: false,
				model: "m1",
				url: "https://embed.example/v1",
				dbPath: "~/mem.db",
				scoping: "global",
			});
			expect(JSON.stringify(config)).not.toContain("should-never-leak");
		});

		test("runDoctor probes omp config list --json only once for judge and embedding", async () => {
			const dbPath = join(home.dir, "mnemopi.db");
			seedMnemopiDb(dbPath, { wm: [{ id: "w1", content: "a" }] });
			const countFile = join(home.dir, "config-list-count");
			writeFileSync(countFile, "");
			writeOverlay(undefined);
			const payload = JSON.stringify({
				modelRoles: { value: { judge: "j/model" } },
				"memory.backend": { value: "mnemopi" },
				"mnemopi.noEmbeddings": { value: false },
				"mnemopi.embeddingModel": { value: "m1" },
				"mnemopi.embeddingApiUrl": { value: "http://127.0.0.1:8080/v1" },
				"mnemopi.dbPath": { value: dbPath },
				"mnemopi.scoping": { value: "global" },
			});
			const path = home.config.ompExecutable;
			writeFileSync(
				path,
				`#!/bin/sh
case "$1" in
--version) echo 'omp 9.9.9' ;;
models) echo '{"models":[{"id":"a"}]}' ;;
config)
  if [ "$2" = "list" ]; then
    printf x >> ${JSON.stringify(countFile)}
    echo '${payload}'
  fi
  ;;
esac
`,
			);
			chmodSync(path, 0o755);
			const out = await childDoctorLines(" omp ");
			expect(out).toContain("ok omp judge: j/model");
			expect(out).toContain(
				"warn omp embedding: model=m1 covered=0/1 (0%) missing=1 (run: jabbu-pocket omp embedding backfill --main-only)",
			);
			expect(readFileSync(countFile, "utf8")).toBe("x");
		}, 60_000);
	});

	describe("doctor: omp model line", () => {
		const probedModels = (): void =>
			probedOmp(
				'{"models":[{"provider":"anthropic","id":"claude-x"},{"id":"local-y"}]}',
				'{"modelRoles":{"value":{}}}',
			);
		const modelLine = async (): Promise<string | undefined> => (await childDoctorLines(" omp model: "))[0];

		test("a configured model among the listed ones is an ok line", async () => {
			setConfigKey("model", "anthropic/claude-x");
			probedModels();
			expect(await modelLine()).toBe("ok omp model: anthropic/claude-x");
			setConfigKey("model", "local-y");
			expect(await modelLine()).toBe("ok omp model: local-y");
		}, 60_000);

		test("a configured model omp does not list is a fail line naming the model", async () => {
			setConfigKey("model", "anthropic/claude-typo");
			probedModels();
			expect(await modelLine()).toBe(
				'fail omp model: anthropic/claude-typo is not among the 2 models omp lists (check "model" in ' +
					`${home.dir}/config.json)`,
			);
		}, 60_000);

		test("no configured model is no line", async () => {
			setConfigKey("model", undefined);
			probedModels();
			expect(await modelLine()).toBeUndefined();
		}, 60_000);
	});

	describe("doctor: config model validation", () => {
		const fakeAgy = (body: string): string => {
			const path = join(home.dir, "fake-agy");
			writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			return path;
		};

		test("listAgyModels parses tab-separated ids and reports exit code, empty output, and timeout", async () => {
			const ok = fakeAgy(
				"printf 'gemini-4-neon\\tGemini Neon\\n\\ngemini-pro-orchestrator-neon\\tOrchestrator (Neon)\\n'",
			);
			expect(await listAgyModels(ok)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator-neon"]);
			expect(await listAgyModels(fakeAgy("echo 'not signed in' >&2; exit 2"))).toBe(
				"agy models exited 2: not signed in",
			);
			expect(await listAgyModels(fakeAgy("printf '\\n  \\n'"))).toBe("unparsable output");
			expect(await listAgyModels(fakeAgy("exec sleep 5"), 200)).toBe("timeout after 0.2s");
		});

		test("checkOmpConfigModels warns with field names, deduplicates repeats, and handles thinking suffixes", () => {
			const config = {
				agent: "omp" as const,
				model: "missing/top-level",
				lanes: { models: { low: "old/retired", high: "anthropic/claude-opus-5-5:high" } },
				council: {
					models: ["old/retired", "openrouter/openai/gpt-6-luna:batch"],
					fallbacks: { "old/retired": "old/fallback" },
					synthModel: "old/synth",
				},
				taskAutoLand: {
					repos: [],
					review: { model: "old/review" },
				},
				presets: {
					work: {
						model: "old/preset",
						laneModels: { low: "old/preset-lane" },
					},
					badSuffix: { model: "anthropic/claude-opus-5-5:bogus" },
				},
				agyAccounts: { dir: "/tmp/agy", fallbackModel: "old/agy-fb" },
			};
			const listed = ["anthropic/claude-opus-5-5", "openrouter/openai/gpt-6-luna:batch"];
			checkOmpConfigModels(config, listed, warn);
			expect(lines).toEqual([
				"warn config model: old/retired is not among the 2 models omp lists (check lanes.models.low, council.models)",
				"warn config model: old/fallback is not among the 2 models omp lists (check council.fallbacks.old/retired)",
				"warn config model: old/synth is not among the 2 models omp lists (check council.synthModel)",
				"warn config model: old/review is not among the 2 models omp lists (check taskAutoLand.review.model)",
				"warn config model: old/preset-lane is not among the 2 models omp lists (check presets.work.laneModels.low)",
				"warn config model: old/preset is not among the 2 models omp lists (check presets.work.model)",
				"warn config model: anthropic/claude-opus-5-5:bogus is not among the 2 models omp lists (check presets.badSuffix.model)",
				"warn config model: old/agy-fb is not among the 2 models omp lists (check agyAccounts.fallbackModel)",
			]);
			lines = [];
			checkOmpConfigModels(config, [], warn);
			expect(lines).toEqual([]);
		});

		test("omp doctor warns on missing auxiliary and judge models without failing exit code", async () => {
			setConfigKey("model", "anthropic/claude-ok");
			setConfigKey("lanes", { models: { low: "old/low-model" } });
			setConfigKey("council", { models: ["anthropic/claude-ok", "old/council-model"] });
			writeOverlay("modelRoles:\n  judge: old/judge-model\n");
			probedOmp('{"models":[{"provider":"anthropic","id":"claude-ok"}]}', '{"modelRoles":{"value":{}}}');
			const out = await childDoctorLines("model");
			expect(out).toContain("ok omp model: anthropic/claude-ok");
			expect(out).toContain(
				"warn config model: old/low-model is not among the 1 models omp lists (check lanes.models.low)",
			);
			expect(out).toContain(
				"warn config model: old/council-model is not among the 1 models omp lists (check council.models)",
			);
			expect(out).toContain(
				"warn config model: old/judge-model is not among the 1 chat or 0 judge models omp lists (check modelRoles.judge)",
			);
			expect(await childDoctorLines(" omp judge: ")).toEqual(["ok omp judge: old/judge-model"]);
		}, 60_000);

		test("omp doctor finds the judge model in the chat list or, for a judge-only model, under --kind judge", async () => {
			const judgeLines = async (judge: string, judgeCommand: string): Promise<string[]> => {
				writeOverlay(`modelRoles:\n  judge: ${judge}\n`);
				probedOmp(
					'{"models":[{"provider":"anthropic","id":"claude-ok"}]}',
					'{"modelRoles":{"value":{}}}',
					judgeCommand,
				);
				return childDoctorLines(" config model: ");
			};
			const judgeList = `echo '{"models":[{"provider":"own","id":"decider"}]}'`;
			expect(await judgeLines("own/decider", judgeList)).toEqual([]);
			expect(await judgeLines("own/typo", judgeList)).toEqual([
				"warn config model: own/typo is not among the 1 chat or 1 judge models omp lists (check modelRoles.judge)",
			]);
			// A chat model is found in the first list: the judge list is not read, so its failure does not show.
			expect(await judgeLines("anthropic/claude-ok:low", "exit 2")).toEqual([]);
			expect(await judgeLines("own/decider", "exit 2")).toEqual([
				"warn config model: own/decider 확인 불가 (judge models: omp models exited 2) (check modelRoles.judge)",
			]);
		}, 60_000);

		test("agy doctor checks agy model with effort suffix, warns on missing/unreadable models and fallbackModel", async () => {
			const accountsDir = join(home.dir, "agy-accounts");
			mkdirSync(accountsDir);
			writeFileSync(join(accountsDir, "order"), "default\n");
			const agyBin = fakeAgy(
				'case "$1" in\n--version) echo "agy 1.5.16" ;;\nmodels) printf "gemini-4-neon\\tGemini Neon\\n" ;;\nesac',
			);
			setConfigKey("agent", "agy");
			setConfigKey("agyExecutable", agyBin);
			setConfigKey("agyAccounts", { dir: accountsDir, fallbackModel: "old/fallback-model" });
			setConfigKey("model", "agy/gemini-4-neon-high");
			probedOmp('{"models":[{"provider":"anthropic","id":"claude-ok"}]}', '{"modelRoles":{"value":{}}}');
			const okOut = (await runOffline()).out;
			expect(okOut).toContain("ok agy model: agy/gemini-4-neon-high");
			expect(okOut).toContain(
				"warn config model: old/fallback-model is not among the 1 models omp lists (check agyAccounts.fallbackModel)",
			);

			const configPath = setConfigKey("model", "agy/retired-model");
			const missingOut = (await runOffline()).out;
			expect(missingOut).toContain(
				`warn agy model: agy/retired-model is not among the 1 models agy lists (check "model" in ${configPath})`,
			);

			fakeAgy('case "$1" in\n--version) echo "agy 1.5.16" ;;\nmodels) echo "auth expired" >&2; exit 1 ;;\nesac');
			const errOut = (await runOffline()).out;
			expect(errOut).toContain("warn agy model: 확인 불가 (agy models exited 1: auth expired)");
		});
	});

	describe("doctor: code rollback journal", () => {
		test("qa-z #62 a host without git skips the journal check instead of dying", () => {
			// The child gets a PATH that holds no git. Mutating process.env.PATH in this process would not reach the
			// child (bun spawns with the startup env), and an empty PATH makes bun fall back to its default search,
			// so the directory must exist and hold no git.
			const noGitBin = join(home.dir, "bin");
			mkdirSync(noGitBin);
			const run = Bun.spawnSync([
				"env",
				`PATH=${noGitBin}`,
				process.execPath,
				"-e",
				[
					`const { checkCodeRollbackJournal } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "daemon", "doctor.ts"))});`,
					`console.log("git=" + Bun.which("git"));`,
					`try {`,
					`	checkCodeRollbackJournal(${JSON.stringify(home.dir)}, (name, detail) => console.log("warn " + name + ": " + detail));`,
					`	console.log("quiet");`,
					`} catch (error) {`,
					`	console.log("threw " + (error.code ?? error.message));`,
					`}`,
				].join("\n"),
			]);
			const out = run.stdout.toString();
			expect(out).toContain("git=null");
			expect(out).toContain("quiet");
			expect(out).not.toContain("threw");
		});
	});

	describe("doctor: config repos", () => {
		test("a readable git repo is ok, a missing path fails naming the key", () => {
			const repo = makeRepo(repos);
			const fake = join(home.dir, "no-such-repo");
			const config = {
				...home.config,
				taskAutoLand: { repos: [repo, fake] },
				lanes: { land: { [fake]: { mode: "pr" as const } } },
			};
			checkConfigRepos(config, report, warn);
			expect(lines).toContain(`ok config repo: ${repo}`);
			expect(lines).toContain(`fail config repo: ${fake} is not a readable git repository (check taskAutoLand.repos)`);
			// the fake path is named once: the lanes.land entry for it is the same repo
			expect(lines.filter((line) => line.includes(" config repo: "))).toHaveLength(2);
		});

		test("a lanes.land key on its own is checked, and no repos is no line", () => {
			const repo = makeRepo(repos);
			const config = { ...home.config, lanes: { land: { [repo]: { mode: "ff" as const } } } };
			checkConfigRepos(config, report, warn);
			expect(lines).toContain(`ok config repo: ${repo}`);
			checkConfigRepos(home.config, report, warn);
			expect(lines.filter((line) => line.includes(" config repo: "))).toHaveLength(1);
		});

		test("a repo without a commit is not readable", () => {
			const empty = join(home.dir, "empty-repo");
			mkdirSync(empty);
			Bun.spawnSync(["git", "init", "-q", "-b", "main", empty]);
			const config = { ...home.config, taskAutoLand: { repos: [empty] } };
			checkConfigRepos(config, report, warn);
			expect(lines).toContain(`fail config repo: ${empty} is not a readable git repository (check taskAutoLand.repos)`);
		});
	});

	describe("doctor: config repos in a full run", () => {
		test("a real repo is ok and a typo'd one fails in the full report", async () => {
			const repo = makeRepo(repos);
			const fake = join(home.dir, "no-such-repo");
			setConfigKey("taskAutoLand", { repos: [repo, fake] });
			expect(await childDoctorLines(" config repo: ")).toEqual([
				`ok config repo: ${repo}`,
				`fail config repo: ${fake} is not a readable git repository (check taskAutoLand.repos)`,
			]);
		}, 60_000);
	});

	describe("doctor: records backup", () => {
		async function doctorRecords(): Promise<{ code: number; records: string[] }> {
			const { code, out } = await runOffline();
			return { code, records: out.filter((line) => line.startsWith("warn records:")) };
		}

		test("a recordsRepo with no remote outside the bundle warns, and never changes the exit code", async () => {
			const before = (await doctorRecords()).code;
			const repo = makeRepo(repos);
			setConfigKey("recordsRepo", repo);
			const { code, records } = await doctorRecords();
			expect(code).toBe(before);
			expect(records).toEqual([
				`warn records: ${repo} has no git remote and is not in the daily bundle (the plans and denylist you keep there have no other copy: add a remote, or move recordsRepo under workspace/ or sessions/)`,
			]);
		});

		test("a remote silences the warning", async () => {
			const repo = makeRepo(repos);
			git(repo, "remote", "add", "origin", "https://example.invalid/records.git");
			setConfigKey("recordsRepo", repo);
			expect((await doctorRecords()).records).toEqual([]);
		});

		test("a recordsRepo under workspace/ is covered by the bundle", async () => {
			const ws = join(home.dir, "workspace", "records");
			mkdirSync(ws, { recursive: true });
			git(ws, "init", "-q", "-b", "main");
			writeFileSync(join(ws, "README.md"), "hello\n");
			git(ws, "add", "--", "README.md");
			git(ws, "commit", "-q", "-m", "init");
			setConfigKey("recordsRepo", ws);
			expect((await doctorRecords()).records).toEqual([]);
		});

		test("no recordsRepo is silent", async () => {
			expect((await doctorRecords()).records).toEqual([]);
		});

		test("a recordsRepo that is not a git checkout is silent", async () => {
			const plain = join(home.dir, "not-a-repo");
			mkdirSync(plain);
			setConfigKey("recordsRepo", plain);
			expect((await doctorRecords()).records).toEqual([]);
		});
	});

	describe("doctor: backup bundle future stamp (r30 F2)", () => {
		const BUNDLE = "jabbu-bundle-20261130-000000.tar.gz";

		/** A stamp naming an existing bundle, dated `ts`. */
		function writeStamp(ts: Date): void {
			mkdirSync(join(home.dir, "backups"), { recursive: true });
			writeFileSync(join(home.dir, "backups", STAMP_FILE), `ts=${ts.toISOString()} bundle=${BUNDLE}\n`);
			writeFileSync(join(home.dir, "backups", BUNDLE), "");
		}

		function bundleLines(): string[] {
			const out: string[] = [];
			checkBackupBundle(
				home.dir,
				(ok, name, detail) => out.push(`${ok ? "ok" : "fail"} ${name}: ${detail}`),
				(name, detail) => out.push(`warn ${name}: ${detail}`),
			);
			return out;
		}

		test("a stamp 2h in the future fails ts_in_future, matching the backup_age gate", () => {
			writeStamp(new Date(Date.now() + 2 * 60 * 60_000));
			expect(bundleLines()).toEqual([`fail backup bundle: bundle=${BUNDLE} ts_in_future hours=-2.0`]);
		});

		test("a stamp just past the 1h future tolerance fails; inside it stays ok", () => {
			writeStamp(new Date(Date.now() + 61 * 60_000));
			expect(bundleLines()[0]).toContain("fail backup bundle: ");
			expect(bundleLines()[0]).toContain("ts_in_future");
			writeStamp(new Date(Date.now() + 59 * 60_000));
			expect(bundleLines()).toEqual([`ok backup bundle: bundle=${BUNDLE} hours=-1.0`]);
		});

		test("a fresh stamp is still ok", () => {
			writeStamp(new Date(Date.now() - 60_000));
			expect(bundleLines()[0]).toStartWith(`ok backup bundle: bundle=${BUNDLE} hours=0.0`);
		});
	});
	describe("doctor: sweep heartbeat (r30 F1)", () => {
		/** A heartbeat stamp dated `ts`, as the daemon's `#beat` writes it. */
		function writeHeartbeat(ts: Date): void {
			writeFileSync(join(home.dir, SWEEP_HEARTBEAT_FILE), `ts=${ts.toISOString()} loop_ms=3 draining=0\n`);
		}

		/** Marks the home as one the daemon has run in (the file's presence is all the check reads). */
		function seedLedger(): void {
			writeFileSync(join(home.dir, "jabbu.db"), "");
		}

		function sweepLines(now: number): string[] {
			const out: string[] = [];
			checkSweepHeartbeat(home.dir, (name, detail) => out.push(`warn ${name}: ${detail}`), now);
			return out;
		}

		test("a fresh install (no jabbu.db, no stamp) is silent", () => {
			expect(sweepLines(Date.now())).toEqual([]);
		});

		test("a home the daemon ran in but with no stamp warns stamp=missing", () => {
			seedLedger();
			expect(sweepLines(Date.now())).toEqual([
				"warn sweep stalled: stamp=missing (jabbu.db exists but no sweep heartbeat: the daemon may be wedged or dead)",
			]);
		});

		test("a fresh stamp is silent; a stamp at the stall bound is silent, past it warns", () => {
			seedLedger();
			const now = Date.now();
			writeHeartbeat(new Date(now - 1_000));
			expect(sweepLines(now)).toEqual([]);
			writeHeartbeat(new Date(now - SWEEP_STALLED_MS));
			expect(sweepLines(now)).toEqual([]);
			writeHeartbeat(new Date(now - SWEEP_STALLED_MS - 1_000));
			expect(sweepLines(now)).toEqual([
				"warn sweep stalled: seconds=46 (last sweep 46s ago: the daemon may be wedged or dead)",
			]);
		});

		test("a future-dated stamp warns ts_in_future", () => {
			seedLedger();
			const now = Date.now();
			writeHeartbeat(new Date(now + 2 * 60 * 60_000));
			expect(sweepLines(now)).toEqual([
				"warn sweep stalled: ts_in_future seconds=-7200 (the heartbeat stamp is dated in the future)",
			]);
		});

		test("runDoctor surfaces the stall warn line without changing the exit code", async () => {
			const { code: before, out: clean } = await runOffline();
			expect(clean.filter((line) => line.startsWith("warn sweep stalled:"))).toEqual([]);
			seedLedger();
			writeHeartbeat(new Date(Date.now() - 120_000));
			const { code, out } = await runOffline();
			expect(code).toBe(before);
			expect(out.some((line) => line.startsWith("warn sweep stalled: seconds="))).toBe(true);
		});
	});

	describe("doctor: git spawn timeout (r30 F3)", () => {
		/**
		 * A `git` that answers instantly except for the two doctor probes, where it sleeps: `remote` (records backup)
		 * and `rev-parse --absolute-git-dir` (code rollback journal). `rev-parse --verify -q HEAD` (requireGitRepo)
		 * answers at once, so the records check reaches its own probe.
		 */
		function fakeGitBin(): string {
			const bin = join(home.dir, "fakebin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "git"),
				[
					"#!/bin/sh",
					'if [ "$3" = "remote" ]; then exec sleep 30; fi',
					'if [ "$3" = "rev-parse" ] && [ "$4" = "--absolute-git-dir" ]; then exec sleep 30; fi',
					"exit 0",
					"",
				].join("\n"),
			);
			chmodSync(join(bin, "git"), 0o755);
			return bin;
		}

		/** Runs the `code` lines in a child bun whose PATH starts at the fake git; the outer timeout bounds a missing fix. */
		function runWithFakeGit(code: string[]): { exitCode: number | null; out: string } {
			const bin = fakeGitBin();
			const run = Bun.spawnSync(
				["env", `PATH=${bin}:${process.env.PATH ?? ""}`, process.execPath, "-e", code.join("\n")],
				{ stdout: "pipe", stderr: "pipe", timeout: 15_000 },
			);
			return { exitCode: run.exitCode, out: run.stdout.toString() };
		}

		test("a wedged `git remote` does not hang the records check", async () => {
			const repo = makeRepo(repos);
			const { exitCode, out } = runWithFakeGit([
				`const { checkRecordsBackup } = await import(${JSON.stringify(join(SRC, "daemon", "doctor-checks.ts"))});`,
				"const t0 = Date.now();",
				`checkRecordsBackup({ configPath: ${JSON.stringify(home.config.configPath)}, recordsRepo: ${JSON.stringify(repo)} }, ${JSON.stringify(home.dir)}, (name, detail) => console.log("warn " + name + ": " + detail), 300);`,
				'console.log("quiet ms=" + (Date.now() - t0));',
			]);
			expect(exitCode).toBe(0);
			expect(out).toContain("quiet");
			expect(out).not.toContain("warn records:");
			expect(Number(out.match(/quiet ms=(\d+)/)?.[1])).toBeLessThan(5_000);
		}, 30_000);

		test("a wedged `git rev-parse` warns code rollback instead of hanging", async () => {
			const repo = makeRepo(repos);
			const { exitCode, out } = runWithFakeGit([
				`const { checkCodeRollbackJournal } = await import(${JSON.stringify(join(SRC, "daemon", "doctor-checks.ts"))});`,
				"const t0 = Date.now();",
				`checkCodeRollbackJournal(${JSON.stringify(repo)}, (name, detail) => console.log("warn " + name + ": " + detail), 300);`,
				'console.log("done ms=" + (Date.now() - t0));',
			]);
			expect(exitCode).toBe(0);
			expect(out).toContain("warn code rollback: ");
			expect(out).toContain("timed out");
			expect(Number(out.match(/done ms=(\d+)/)?.[1])).toBeLessThan(5_000);
		}, 30_000);
	});
});

const REPO = "/r/jabbu";
const HOME = "/h/.jabbu";

interface Host {
	session: boolean;
	unitHome: string | undefined;
	inactiveTimers: string[];
	/** A second unit with an unparseable Environment=; it serves no home. */
	brokenUnit?: boolean;
}

/** Unit files under `dir` rendered from `repo`'s packaging/ with bun `/b/bun` and HOME `/h`. */
interface UnitFiles {
	dir: string;
	repo: string;
}

/** No installed unit files and a checkout without packaging/: no `units` line can come out. */
const NO_UNIT_FILES: UnitFiles = { dir: "/h/.config/systemd/user", repo: REPO };

/** One run of `checkSupervisor` against a fake systemctl; returns the warn lines `name: detail`. */
async function warnings(host: Host, unit = "jabbu", files: UnitFiles = NO_UNIT_FILES): Promise<string[]> {
	const out = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "" });
	const run = async (cmd: string[]): Promise<RunResult> => {
		if (cmd[2] === "show-environment") return out("", host.session ? 0 : 1);
		if (cmd[2] === "list-units") {
			const lines: string[] = [];
			if (host.unitHome !== undefined) lines.push(`${unit}.service loaded active running x`);
			if (host.brokenUnit) lines.push("jabbu-broken.service loaded active running x");
			return out(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
		}
		if (cmd[2] === "show") {
			const block = (name: string, environment: string) =>
				[
					`ExecStart={ path=/b/bun ; argv[]=/b/bun ${files.repo}/src/main.ts daemon ; ignore_errors=no }`,
					`Environment=${environment}`,
					"ActiveEnterTimestamp=@0",
					`Id=${name}.service`,
				].join("\n");
			const blocks: string[] = [];
			if (host.unitHome !== undefined) blocks.push(block(unit, `PATH=/b JABBU_HOME=${host.unitHome}`));
			if (host.brokenUnit) blocks.push(block("jabbu-broken", `PATH=/b JABBU_HOME="unterminated`));
			return out(blocks.join("\n\n"));
		}
		if (cmd[2] === "is-active")
			return host.inactiveTimers.includes(cmd[3] ?? "") ? out("inactive\n", 3) : out("active\n");
		throw new Error(`unexpected command ${cmd.join(" ")}`);
	};
	const lines: string[] = [];
	await checkSupervisor(
		{
			run,
			pathEnv: "/usr/bin",
			homeDir: host.unitHome ?? HOME,
			repoDir: files.repo,
			defaultHome: "/h/.jabbu",
			unitFiles: { dir: files.dir, home: "/h", bun: "/b/bun" },
		},
		(name, detail) => lines.push(`${name}: ${detail}`),
	);
	return lines;
}

describe("checkSupervisor", () => {
	test("no systemd user session: one supervisor warning", async () => {
		const lines = await warnings({ session: false, unitHome: undefined, inactiveTimers: [] });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("supervisor: no systemd user session");
	});

	test("a session but no unit for this home: one supervisor warning", async () => {
		const lines = await warnings({ session: true, unitHome: undefined, inactiveTimers: [] });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("supervisor: no active systemd user unit");
	});

	test("the unit and both timers active: no warning", async () => {
		expect(await warnings({ session: true, unitHome: HOME, inactiveTimers: [] })).toEqual([]);
	});

	test("only the gc timer inactive: one timers warning naming it", async () => {
		const lines = await warnings({ session: true, unitHome: HOME, inactiveTimers: ["jabbu-gc.timer"] });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("timers: jabbu-gc.timer inactive");
	});

	test("an instance's gc timer carries the instance name", async () => {
		const lines = await warnings({ session: true, unitHome: HOME, inactiveTimers: ["jabbu-x-gc.timer"] }, "jabbu-x");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("timers: jabbu-x-gc.timer inactive");
	});

	test("an unreadable unit warns by name while the healthy unit still counts (r43 F5)", async () => {
		const lines = await warnings({ session: true, unitHome: HOME, inactiveTimers: [], brokenUnit: true });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("supervisor: unit jabbu-broken has an unreadable JABBU_HOME");
	});

	test("a broken unit alone warns by name and says to fix it first instead of rendering a new unit (r43 F5)", async () => {
		const lines = await warnings({ session: true, unitHome: undefined, inactiveTimers: [], brokenUnit: true });
		expect(lines).toHaveLength(2);
		expect(lines[0]).toStartWith("supervisor: unit jabbu-broken has an unreadable JABBU_HOME");
		expect(lines[1]).toStartWith(
			"supervisor: no active systemd user unit runs this home's daemon: fix the unreadable unit file first (jabbu-broken)",
		);
	});
});

describe("checkSupervisor: installed unit files against packaging/", () => {
	const CHECKOUT = join(import.meta.dir, "..");
	const healthy: Host = { session: true, unitHome: HOME, inactiveTimers: [] };
	const INSTANCE_HOME = `${HOME}-x`;
	const healthyInstance: Host = { ...healthy, unitHome: INSTANCE_HOME };
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	/** A unit dir holding what `units render` writes for the set, each file passed through its `edit` (undefined = not installed). */
	const install = (
		instance: string | undefined,
		jabbuHome: string | undefined,
		edit: Record<string, (text: string) => string | undefined> = {},
	): string => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-unit-files-"));
		dirs.push(dir);
		const values = { bun: "/b/bun", repoDir: CHECKOUT, home: "/h", ...(jabbuHome === undefined ? {} : { jabbuHome }) };
		for (const unit of renderUnits(values, instance)) {
			const text = edit[unit.name] === undefined ? unit.text : edit[unit.name]?.(unit.text);
			if (text !== undefined) writeFileSync(join(dir, unit.name), text);
		}
		return dir;
	};

	test("installed units equal to the rendered ones: no units line", async () => {
		expect(await warnings(healthyInstance, "jabbu-x", { dir: install("x", INSTANCE_HOME), repo: CHECKOUT })).toEqual(
			[],
		);
	});

	test("a daemon unit without the packaged OOMPolicy=continue is named with its set's render command", async () => {
		let packaged = "";
		const dir = install("x", INSTANCE_HOME, {
			"jabbu-x.service": (text) => {
				packaged = text;
				return text.replace("OOMPolicy=continue\n", "");
			},
		});
		expect(packaged).toContain("OOMPolicy=continue\n");
		const render = `JABBU_HOME=${INSTANCE_HOME} jabbu-pocket units render --instance x`;
		expect(await warnings(healthyInstance, "jabbu-x", { dir, repo: CHECKOUT })).toEqual([
			`units: jabbu-x.service differs from packaging/ (compare: ${render} --dry-run; replace: move it away, ${render}, systemctl --user daemon-reload)`,
		]);
	});

	test("an instance on the default install's home: the reason units render refuses it instead of its command", async () => {
		const dir = install("x", HOME, { "jabbu-x-gc.service": (text) => `${text}# local edit\n` });
		const [line, ...rest] = await warnings(healthy, "jabbu-x", { dir, repo: CHECKOUT });
		expect(line).toStartWith("units: jabbu-x-gc.service differs from packaging/ and units render no longer takes");
		expect(line).toContain(`JABBU_HOME is the default install's home ${HOME}`);
		expect(rest).toEqual([]);
	});

	test("a default install's differing gc unit: the render command has no JABBU_HOME and no --instance", async () => {
		const dir = install(undefined, undefined, { "jabbu-gc.service": (text) => `${text}# local edit\n` });
		expect(await warnings(healthy, "jabbu", { dir, repo: CHECKOUT })).toEqual([
			"units: jabbu-gc.service differs from packaging/ (compare: jabbu-pocket units render --dry-run; replace: move it away, jabbu-pocket units render, systemctl --user daemon-reload)",
		]);
	});

	test("a unit of the set that is not installed is not named; an installed differing one still is", async () => {
		const dir = install("x", INSTANCE_HOME, {
			"jabbu-x-backup.service": () => undefined,
			"jabbu-x-gc.service": () => undefined,
			"jabbu-x-gc.timer": (text) => `${text}# local edit\n`,
		});
		const lines = await warnings(healthyInstance, "jabbu-x", { dir, repo: CHECKOUT });
		expect(lines.map((line) => line.split(" ")[1])).toEqual(["jabbu-x-gc.timer"]);
	});
});

describe("checkOmpPromptFileSupport", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const makeBin = (body: string): string => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-omp-help-"));
		dirs.push(dir);
		const bin = join(dir, "omp");
		writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return bin;
	};

	test("detects supported, unsupported, and unknown --append-system-prompt file support", async () => {
		const supported = makeBin(
			"echo '  --append-system-prompt=<value>  Append text or file contents to the system prompt'",
		);
		const unsupported = makeBin("echo '  --append-system-prompt=<value>  Append text to the system prompt'");
		const stub = makeBin("echo 'omp/0.0.0-stub'");
		expect(await checkOmpPromptFileSupport(supported)).toBe("supported");
		expect(await checkOmpPromptFileSupport(unsupported)).toBe("unsupported");
		expect(await checkOmpPromptFileSupport(stub)).toBe("unknown");
	});
});
