import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { remoteHostDispatch } from "../src/dispatch/remote-dispatch";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import {
	buildHostHealthScript,
	checkHostHealth,
	createHostHealthCache,
	defaultHostHealthCache,
	HEALTH_FAILURE_BACKOFF_MS,
	parseHostHealth,
} from "../src/ops/host-health";
import { FakeClock } from "./helpers/fake-clock";

const dirs: string[] = [];
let home = "";
let real = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-health-"));
	dirs.push(home);
	// realpath of the temp dir itself (the OS tmpdir may be a symlink)
	real = Bun.spawnSync(["realpath", home]).stdout.toString().trim();
	mkdirSync(join(home, ".local", "bin"), { recursive: true });
	writeFileSync(join(home, ".local", "bin", "omp"), "#!/bin/sh\necho omp/9.9.9\necho second line\n", { mode: 0o755 });
	mkdirSync(join(home, "work", "sub"), { recursive: true });
	writeFileSync(join(home, "afile"), "x");
	symlinkSync(join(home, "work"), join(home, "link"));
	mkdirSync(join(home, ".omp", "profiles", "p1", "agent"), { recursive: true });
	defaultHostHealthCache.clear();
});

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the health script locally under a throwaway HOME: the same bytes ssh would hand to `bash -lc`. */
function runScript(input: Parameters<typeof buildHostHealthScript>[0]): Map<string, string> {
	const out = Bun.spawnSync(["bash", "-c", buildHostHealthScript(input)], {
		env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		cwd: home,
	});
	const tags = new Map<string, string>();
	for (const line of out.stdout.toString().split("\n")) {
		const at = line.indexOf(" ");
		if (at > 0) tags.set(line.slice(0, at), line.slice(at + 1));
	}
	return tags;
}

describe("buildHostHealthScript run locally", () => {
	test("CWD resolves symlinks, ~ and ~/sub, and tells missing from a file", () => {
		const base = { ompBin: "omp", systemdRun: false };
		expect(runScript({ ...base, cwd: join(home, "link") }).get("CWD")).toBe(join(real, "work"));
		expect(runScript({ ...base, cwd: "~" }).get("CWD")).toBe(real);
		expect(runScript({ ...base, cwd: "~/work/sub" }).get("CWD")).toBe(join(real, "work", "sub"));
		expect(runScript({ ...base, cwd: join(home, "nope") }).get("CWD")).toBe("missing");
		expect(runScript({ ...base, cwd: join(home, "afile") }).get("CWD")).toBe("notdir");
		expect(runScript(base).get("CWD")).toBe("skip");
	});

	test("PROFILE, OMP and VER are read from the account; a missing binary is `missing`", () => {
		const found = runScript({ ompBin: "omp", ompProfile: "p1", systemdRun: true });
		expect(found.get("PROFILE")).toBe("ok");
		expect(found.get("OMP")).toBe(join(home, ".local", "bin", "omp"));
		expect(found.get("VER")).toBe("omp/9.9.9");
		expect(runScript({ ompBin: "omp", ompProfile: "p2", systemdRun: false }).get("PROFILE")).toBe("missing");
		expect(runScript({ ompBin: "omp", systemdRun: false }).get("PROFILE")).toBe("skip");
		const none = runScript({ ompBin: "no-such-omp-binary", systemdRun: false });
		expect([none.get("OMP"), none.get("VER")]).toEqual(["missing", "none"]);
		expect(runScript({ ompBin: "omp", systemdRun: false }).get("SDRUN")).toBe("skip");
	});

	test("a cwd full of shell syntax is one word: nothing runs, nothing is created", () => {
		const hostile = `x'; touch '${home}/MARK1'; $(touch ${home}/MARK2) \`touch ${home}/MARK3\` "`;
		const tags = runScript({ ompBin: "omp", ompProfile: "p1'; touch MARK4; '", cwd: hostile, systemdRun: false });
		expect(tags.get("CWD")).toBe("missing");
		for (const mark of ["MARK1", "MARK2", "MARK3", "MARK4"]) expect(existsSync(join(home, mark))).toBe(false);
		expect(tags.get("PROFILE")).toBe("missing");
	});
});

describe("parseHostHealth", () => {
	const full = (over: Record<string, string> = {}) =>
		Object.entries({ OMP: "/bin/omp", VER: "omp/1", SDRUN: "ok", CWD: "/srv/w", PROFILE: "ok", ...over })
			.map(([tag, value]) => `${tag} ${value}`)
			.join("\n");

	test("a clean answer is ok and carries version and resolved cwd", () => {
		const h = parseHostHealth("h", "ssh-h", full(), 5);
		expect(h).toEqual({
			host: "h",
			ssh: "ssh-h",
			checkedAt: 5,
			reachable: true,
			ok: true,
			problems: [],
			ompVersion: "omp/1",
			resolvedCwd: "/srv/w",
		});
	});

	test("each problem code is reported", () => {
		const problems = (over: Record<string, string>) => parseHostHealth("h", "s", full(over), 1).problems;
		expect(problems({ OMP: "missing", VER: "none" })).toEqual(["omp_missing"]);
		expect(problems({ SDRUN: "missing" })).toEqual(["systemd_run_missing"]);
		expect(problems({ CWD: "missing" })).toEqual(["cwd_missing"]);
		expect(problems({ CWD: "notdir" })).toEqual(["cwd_not_dir"]);
		expect(problems({ PROFILE: "missing" })).toEqual(["profile_missing"]);
		expect(problems({ CWD: "relative/path" })).toEqual(["unparsable"]);
		expect(parseHostHealth("h", "s", full({ OMP: "missing", VER: "none" }), 1).ompVersion).toBeNull();
	});

	test("line order and unknown lines do not matter; a missing tag is unparsable", () => {
		const shuffled = [
			"noise before",
			"PROFILE ok",
			"CWD /srv/w",
			"BANNER hello",
			"SDRUN ok",
			"VER omp/1",
			"OMP /bin/omp",
		].join("\n");
		expect(parseHostHealth("h", "s", shuffled, 1)).toEqual(parseHostHealth("h", "s", full(), 1));
		const lacking = parseHostHealth("h", "s", ["OMP /bin/omp", "VER omp/1", "SDRUN ok", "PROFILE ok"].join("\n"), 1);
		expect(lacking.problems).toEqual(["unparsable"]);
		expect(lacking.ok).toBe(false);
	});
});

const entry: DispatchHostConfig = { ssh: "box", runtime: "ssh-omp", ompBin: "omp" };
const okStdout = "OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n";

function counting(stdout = okStdout, code = 0) {
	const calls: string[][] = [];
	const run: ProcessRunner = async (cmd) => {
		calls.push(cmd);
		return { code, stdout, stderr: code === 0 ? "" : "Permission denied (publickey)", timedOut: false };
	};
	return { calls, run };
}

describe("checkHostHealth", () => {
	test("one ssh with BatchMode and the script as a single quoted argument; failures never throw", async () => {
		const { calls, run } = counting();
		const h = await checkHostHealth("h", entry, { cwd: "/srv/w", run, now: () => 7 });
		expect(h.ok).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.slice(0, 5)).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3"]);
		expect(calls[0]?.at(-4)).toBe("box");
		expect(calls[0]?.at(-3)).toBe("bash");
		const failing = counting("", 255);
		const down = await checkHostHealth("h", entry, { run: failing.run, now: () => 8 });
		expect([down.reachable, down.problems, down.checkedAt]).toEqual([false, ["ssh"], 8]);
		expect(down.error).toContain("Permission denied");
		const thrown = await checkHostHealth("h", entry, {
			run: async () => {
				throw new Error("spawn exploded");
			},
		});
		expect(thrown.problems).toEqual(["ssh"]);
		const timed = await checkHostHealth("h", entry, { run: async () => ({ code: null, stdout: "", timedOut: true }) });
		expect(timed.error).toBe("timed out");
		expect((await checkHostHealth("h", { ssh: "-oProxyCommand=x" }, { run })).error).toBe("unsafe ssh target");
	});
});

describe("createHostHealthCache", () => {
	test("reuses a pass inside the TTL and rechecks after it", async () => {
		const clock = new FakeClock();
		const { calls, run } = counting();
		const cache = createHostHealthCache();
		const opts = { cwd: "/srv/w", run, now: clock.now, ttlMs: 60_000 };
		await cache.read("h", entry, opts);
		clock.advance(59_999);
		await cache.read("h", entry, opts);
		expect(calls).toHaveLength(1);
		clock.advance(2);
		await cache.read("h", entry, opts);
		expect(calls).toHaveLength(2);
		await cache.read("h", entry, { ...opts, cwd: "/srv/other" });
		expect(calls).toHaveLength(3);
	});

	test("concurrent reads of one key share a single ssh", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let started = 0;
		const run: ProcessRunner = async () => {
			started += 1;
			await gate;
			return { code: 0, stdout: okStdout, timedOut: false };
		};
		const cache = createHostHealthCache();
		const reads = [1, 2, 3].map(() => cache.read("h", entry, { cwd: "/srv/w", run }));
		release();
		const results = await Promise.all(reads);
		expect(started).toBe(1);
		expect(new Set(results).size).toBe(1);
	});

	test("a missing directory is not stored: the next read checks again and passes once it exists", async () => {
		const clock = new FakeClock();
		const missing = counting("OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD missing\nPROFILE skip\n");
		const cache = createHostHealthCache();
		const first = await cache.read("h", entry, { cwd: "/srv/w", run: missing.run, now: clock.now });
		expect(first.problems).toEqual(["cwd_missing"]);
		const made = counting();
		const second = await cache.read("h", entry, { cwd: "/srv/w", run: made.run, now: clock.now });
		expect([second.ok, made.calls.length]).toEqual([true, 1]);
		await cache.read("h", entry, { cwd: "/srv/w", run: made.run, now: clock.now });
		expect(made.calls).toHaveLength(1);
	});

	test("a missing profile is not stored: the next read checks again and passes once it is synced", async () => {
		const clock = new FakeClock();
		const missing = counting("OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n");
		const cache = createHostHealthCache();
		const first = await cache.read("h", entry, { cwd: "/srv/w", run: missing.run, now: clock.now });
		expect(first.problems).toEqual(["profile_missing"]);
		const synced = counting();
		const second = await cache.read("h", entry, { cwd: "/srv/w", run: synced.run, now: clock.now });
		expect([second.ok, synced.calls.length]).toEqual([true, 1]);
		await cache.read("h", entry, { cwd: "/srv/w", run: synced.run, now: clock.now });
		expect(synced.calls).toHaveLength(1);
	});

	test("a failed ssh is not repeated for 60 seconds whatever the key or TTL", async () => {
		const clock = new FakeClock();
		const down = counting("", 255);
		const cache = createHostHealthCache();
		const opts = { run: down.run, now: clock.now, ttlMs: 1 };
		await cache.read("h", entry, { ...opts, cwd: "/a" });
		clock.advance(HEALTH_FAILURE_BACKOFF_MS - 1);
		const again = await cache.read("h", entry, { ...opts, cwd: "/b" });
		expect([again.problems, down.calls.length]).toEqual([["ssh"], 1]);
		clock.advance(2);
		await cache.read("h", entry, { ...opts, cwd: "/b" });
		expect(down.calls).toHaveLength(2);
		const up = counting();
		await cache.read("h", entry, {
			...opts,
			cwd: "/b",
			run: up.run,
			now: () => clock.now() + HEALTH_FAILURE_BACKOFF_MS,
		});
		expect(up.calls).toHaveLength(1);
	});

	test("readMany checks hosts one after another, each at its workDir", async () => {
		let running = 0;
		let overlap = 0;
		const order: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			running += 1;
			overlap = Math.max(overlap, running);
			order.push(cmd.includes("a-box") ? "a" : "b");
			await Promise.resolve();
			running -= 1;
			return { code: 0, stdout: okStdout, timedOut: false };
		};
		const cache = createHostHealthCache();
		const got = await cache.readMany(
			[
				["a", { ...entry, ssh: "a-box", workDir: "/srv/a" }],
				["b", { ...entry, ssh: "b-box" }],
			],
			{ run },
		);
		expect([...got.keys()]).toEqual(["a", "b"]);
		expect(order).toEqual(["a", "b"]);
		expect(overlap).toBe(1);
	});
});

describe("remote start preflight", () => {
	let counter = 0;
	const names = (): string => {
		counter += 1;
		return `pf${counter}`;
	};

	/** A fake host: answers the health check from `health`, a `realpath` resolve from `resolve` (identity: the typed
	 * path resolves to itself), everything else (the start) with success. */
	function fakeHost(health: () => { stdout: string; code?: number }, resolve: (typed: string) => string = (t) => t) {
		const healthCalls: string[] = [];
		const startScripts: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			const quoted = cmd.at(-1) ?? "";
			const script =
				quoted.startsWith("'") && quoted.endsWith("'") ? quoted.slice(1, -1).replaceAll("'\\''", "'") : quoted;
			if (script.includes("PROFILE") && script.includes("--version")) {
				healthCalls.push(script);
				const h = health();
				return { code: h.code ?? 0, stdout: h.stdout, stderr: "", timedOut: false };
			}
			if (script.includes("realpath --")) {
				const typed = /RAW='([^']*)'/.exec(script)?.[1] ?? "";
				return { code: 0, stdout: resolve(typed), timedOut: false };
			}
			if (script.includes("systemd-run")) startScripts.push(script);
			if (script.includes("is-active")) return { code: 0, stdout: "NO\n", timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		return { run, healthCalls, startScripts };
	}

	const dispatch = (
		host: string,
		run: ProcessRunner,
		over: { cwd?: string; entry?: DispatchHostConfig; botOmpProfile?: string } = {},
	) =>
		remoteHostDispatch({
			host,
			hostEntry: over.entry ?? { ssh: `${host}-box`, runtime: "ssh-omp", workDir: "/srv/w" },
			knownHosts: [host],
			name: "w1",
			givenCwd: over.cwd,
			task: "do it",
			taskDeps: undefined,
			workspaceDir: "/h/workspace",
			originKey: "o",
			signal: new AbortController().signal,
			...(over.botOmpProfile === undefined ? {} : { botOmpProfile: over.botOmpProfile }),
			run,
			gateWork: async () => ({ suffix: "" }),
			taskNameStartRefusal: () => "no",
			isTaskAgentName: () => false,
			log: { info() {}, warn() {} },
		});

	test("a missing directory refuses the start and no start command runs", async () => {
		const host = names();
		const fake = fakeHost(() => ({ stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n" }));
		const text = await dispatch(host, fake.run, { cwd: "/srv/none" });
		expect(text).toBe(`시작 거부: ${host} 작업 디렉터리가 없습니다: /srv/none`);
		expect(fake.startScripts).toEqual([]);
	});

	test("a pass starts in the host's realpath, and the text shows it", async () => {
		const host = names();
		const fake = fakeHost(() => ({ stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/real/work\nPROFILE skip\n" }));
		const text = await dispatch(host, fake.run, { cwd: "~/work" });
		expect(text).toContain("(cwd /srv/real/work, ssh-omp)");
		expect(fake.startScripts).toHaveLength(1);
		expect(fake.startScripts[0]).toContain("/srv/real/work");
		expect(fake.startScripts[0]).not.toContain("~/work");
		expect(fake.healthCalls[0]).toContain("~/work");
	});

	test("the second start of one directory reuses the cached check; a refused one is not cached", async () => {
		const host = names();
		let answer = "OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n";
		const fake = fakeHost(() => ({ stdout: answer }));
		expect(await dispatch(host, fake.run)).toContain("시작 거부");
		answer = "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n";
		expect(await dispatch(host, fake.run)).toContain("시작했습니다");
		expect(await dispatch(host, fake.run)).toContain("시작했습니다");
		expect(fake.healthCalls).toHaveLength(2);
	});

	test("a follow-up to an existing agent sends no preflight ssh", async () => {
		const host = names();
		const healthCalls: string[] = [];
		const run: ProcessRunner = async (cmd) => {
			const script = cmd.at(-1) ?? "";
			if (script.includes("--version")) healthCalls.push(script);
			return { code: 0, stdout: script.includes("is-active") ? "YES\n" : "QUEUED\n", timedOut: false };
		};
		const text = await dispatch(host, run);
		expect(text).toContain("후속 지시");
		expect(healthCalls).toEqual([]);
	});

	test("a symlink that resolves into a secrets directory is refused", async () => {
		const host = names();
		const fake = fakeHost(() => ({
			stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /home/u/.jabbu/secrets\nPROFILE skip\n",
		}));
		const text = await dispatch(host, fake.run, { cwd: "/srv/innocent-link" });
		expect(text).toContain("시작 거부");
		expect(text).toContain("비밀 디렉터리");
		expect(fake.startScripts).toEqual([]);
	});

	test("ssh down, omp missing and a missing profile each get their own reason; an unreadable answer goes on", async () => {
		const down = names();
		expect(await dispatch(down, fakeHost(() => ({ stdout: "", code: 255 })).run)).toContain(
			`시작 거부: ${down} 호스트에 닿지 않습니다`,
		);
		const noOmp = names();
		expect(
			await dispatch(
				noOmp,
				fakeHost(() => ({ stdout: "OMP missing\nVER none\nSDRUN ok\nCWD /srv/w\nPROFILE skip\n" })).run,
			),
		).toBe(`시작 거부: ${noOmp} omp를 찾지 못했습니다`);
		const noProfile = names();
		const withProfile: DispatchHostConfig = { ssh: "pbox", runtime: "ssh-omp", ompProfile: "worker" };
		expect(
			await dispatch(
				noProfile,
				fakeHost(() => ({ stdout: "OMP /b\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n" })).run,
				{ entry: withProfile },
			),
		).toBe(`시작 거부: ${noProfile} 프로필 worker이 호스트에 없습니다(omp sync 필요)`);
		const garbled = names();
		const unreadable = fakeHost(() => ({ stdout: "garbage\n" }));
		expect(await dispatch(garbled, unreadable.run, { cwd: "/srv/typed" })).toContain("(cwd /srv/typed, ssh-omp)");
	});

	test("an unreadable answer still starts, but in the host-resolved path, not the typed one", async () => {
		const host = names();
		const fake = fakeHost(
			() => ({ stdout: "garbage\n" }),
			(typed) => (typed === "/srv/link" ? "/srv/real" : typed),
		);
		const text = await dispatch(host, fake.run, { cwd: "/srv/link" });
		expect(text).toContain("(cwd /srv/real, ssh-omp)");
		expect(fake.startScripts).toHaveLength(1);
		expect(fake.startScripts[0]).toContain("/srv/real");
		expect(fake.startScripts[0]).not.toContain("/srv/link");
	});

	test("an unreadable answer whose typed path resolves into a secrets directory is refused", async () => {
		const host = names();
		const fake = fakeHost(
			() => ({ stdout: "garbage\n" }),
			(typed) => (typed === "/srv/innocent-link" ? "/home/u/.jabbu/secrets" : typed),
		);
		const text = await dispatch(host, fake.run, { cwd: "/srv/innocent-link" });
		expect(text).toContain("시작 거부");
		expect(text).toContain("비밀 디렉터리");
		expect(fake.startScripts).toEqual([]);
	});

	test("an unreadable answer that the host cannot resolve is refused instead of starting blind", async () => {
		const host = names();
		const fake = fakeHost(
			() => ({ stdout: "garbage\n" }),
			() => "",
		);
		const text = await dispatch(host, fake.run, { cwd: "/srv/typed" });
		expect(text).toBe(`시작 거부: ${host} 작업 디렉터리를 확인할 수 없습니다: /srv/typed`);
		expect(fake.startScripts).toEqual([]);
	});

	test("preflight checks the bot profile when the host sets none, and refuses with its name", async () => {
		const host = names();
		const fake = fakeHost(() => ({ stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE missing\n" }));
		const text = await dispatch(host, fake.run, { botOmpProfile: "bot-prof" });
		expect(text).toBe(`시작 거부: ${host} 프로필 bot-prof이 호스트에 없습니다(omp sync 필요)`);
		expect(fake.healthCalls[0]).toContain("bot-prof");
		expect(fake.startScripts).toEqual([]);
	});

	test("a host profile wins over the bot profile in the preflight check", async () => {
		const host = names();
		const fake = fakeHost(() => ({ stdout: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/w\nPROFILE ok\n" }));
		const text = await dispatch(host, fake.run, {
			entry: { ssh: "hbox", runtime: "ssh-omp", ompProfile: "host-prof" },
			botOmpProfile: "bot-prof",
		});
		expect(text).toContain("시작했습니다");
		expect(fake.healthCalls[0]).toContain("host-prof");
		expect(fake.healthCalls[0]).not.toContain("bot-prof");
	});
});
