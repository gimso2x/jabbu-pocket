import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { createBotDriverFactory } from "../src/daemon/bot-driver";
import { laneRemoteTargetOf, makeRemoteLaneTargetFor, type RemoteLaneTarget } from "../src/lanes/remote-lane-target";
import type { LaneRow } from "../src/lanes/status";
import { createLogger } from "../src/log";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { OmpDriverError } from "../src/omp/driver";
import type { RpcChild, RpcSpawnOptions } from "../src/omp/rpc-child";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import {
	buildRemoteScript,
	createSshRpcSpawn,
	laneUnitName,
	overlaySha256,
	probeRemoteOmpRuntime,
	readOverlayUpload,
	remoteOverlayPath,
	remotePathArg,
	type SshRpcSpawnInput,
	sshArgv,
	sshStopUnitArgv,
} from "../src/omp/ssh-rpc-spawn";
import { redact } from "../src/redact";
import { makeHome } from "./helpers/bot-home";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { unquoteRemote } from "./helpers/ssh-words";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const tempDirs: string[] = [];
const tempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const BASE_INPUT: SshRpcSpawnInput = {
	sshTarget: "worker@node2",
	remoteCwd: "/srv/work/proj",
	remoteSessionDir: "/srv/jabbu/lanes/lane-1/session",
};

/** spawn seam that records the ssh argv and hands back a controllable fake child. */
function spawnRecorder() {
	const argvs: string[][] = [];
	const exits: Array<(code: number | null) => void> = [];
	const spawn = (argv: string[]): RpcChild => {
		argvs.push(argv);
		const exit = Promise.withResolvers<number | null>();
		exits.push(exit.resolve);
		return {
			pid: 4242,
			stdout: new ReadableStream<Uint8Array>({ start() {} }),
			write() {},
			stderr: () => "",
			exited: exit.promise,
			signal() {},
		};
	};
	return { argvs, exits, spawn };
}

test("ssh argv keeps -T/BatchMode/ServerAlive/ConnectTimeout options and puts `--` before the target", () => {
	const argv = sshArgv(BASE_INPUT.sshTarget, "echo hi");
	expect(argv.slice(0, 12)).toEqual([
		"ssh",
		"-T",
		"-o",
		"BatchMode=yes",
		"-o",
		// Dead-connection detection (10s x 2 = 20s) must fire inside the 30s RPC request timeout, or every
		// request in the window pays its own 30s timeout instead of the transport failing fast (r66 F7).
		"ServerAliveInterval=10",
		"-o",
		"ServerAliveCountMax=2",
		"-o",
		"ConnectTimeout=10",
		"--",
		"worker@node2",
	]);
	expect(argv).toHaveLength(13);
});

test("remotePathArg quotes the ~/ remainder single-quoted so $() and backticks stay literal (r61 F5)", () => {
	expect(remotePathArg("~/work/$(rm -rf x)")).toBe(`"$HOME"/'work/$(rm -rf x)'`);
	expect(remotePathArg("~/a`b`")).toBe(`"$HOME"/'a\`b\`'`);
	expect(remotePathArg("~/it's")).toBe("\"$HOME\"/'it'\\''s'");
	expect(remotePathArg("~")).toBe('"$HOME"');
	expect(remotePathArg("/abs/path")).toBe("'/abs/path'");
});

test("remote script rewrites --session-dir, cds to the remote cwd and quotes special characters", () => {
	const input: SshRpcSpawnInput = {
		...BASE_INPUT,
		remoteCwd: "/srv/work/my dir'x",
		ompProfile: "work",
	};
	const script = buildRemoteScript(input, [
		"/usr/local/bin/omp",
		"--mode",
		"rpc",
		"--no-title",
		"--session-dir",
		"/home/bot/sessions/e1",
		"--append-system-prompt",
		"keep 'quotes' and $HOME; echo done",
	]);
	expect(script).toStartWith("mkdir -p '/srv/jabbu/lanes/lane-1/session' && cd '/srv/work/my dir'\\''x'");
	expect(script).toContain('export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"');
	expect(script).toContain("unset PI_CODING_AGENT_DIR && export OMP_PROFILE='work'");
	expect(script).toContain("'--session-dir' '/srv/jabbu/lanes/lane-1/session'");
	expect(script).toContain("'keep '\\''quotes'\\'' and $HOME; echo done'");
	expect(script).toContain("exec 'omp' '--mode' 'rpc' '--no-title'");
	expect(script).not.toContain("/home/bot/sessions");
});

test("overlay sync names the remote copy by sha256, verifies it, and skips the write on a cache hit", () => {
	const dir = tempDir("jabbu-ssh-overlay-");
	const local = join(dir, "overlay.yml");
	writeFileSync(local, "model: m1\n");
	const sha = overlaySha256(local);
	const remote = remoteOverlayPath("/srv/jabbu/lanes/overlays", sha);
	const input: SshRpcSpawnInput = { ...BASE_INPUT, overlayDir: "/srv/jabbu/lanes/overlays" };
	const script = buildRemoteScript(input, ["/usr/local/bin/omp", "--config", local]);
	expect(script).toContain(
		`if [ ! -s '/srv/jabbu/lanes/overlays/${sha}.yml' ] || [ "$(sha256sum '/srv/jabbu/lanes/overlays/${sha}.yml' | cut -d' ' -f1)" != "${sha}" ]; then`,
	);
	expect(script).toContain(`base64 -d > '/srv/jabbu/lanes/overlays/${sha}.yml'.tmp.$$`);
	expect(script).toContain(
		`[ "$(sha256sum '/srv/jabbu/lanes/overlays/${sha}.yml'.tmp.$$ | cut -d' ' -f1)" = "${sha}" ] && mv '/srv/jabbu/lanes/overlays/${sha}.yml'.tmp.$$ '/srv/jabbu/lanes/overlays/${sha}.yml';`,
	);
	expect(script).toContain("'--config' '/srv/jabbu/lanes/overlays/");
	// Same content elsewhere → the same remote path (the cache hit the remote guard makes).
	const twin = join(dir, "twin.yml");
	writeFileSync(twin, "model: m1\n");
	expect(remoteOverlayPath("/srv/jabbu/lanes/overlays", overlaySha256(twin))).toBe(remote);
	// Default dir without laneSessionRoot expands $HOME on the remote shell.
	const defaultScript = buildRemoteScript({ ...BASE_INPUT }, ["/usr/local/bin/omp", "--config", local]);
	expect(defaultScript).toContain(`if [ ! -s "$HOME"/'.jabbu-remote-lanes/overlays/${sha}.yml' ]`);
});

test("--config=<path> translates like the separate form, as one word (r68 F8)", () => {
	const dir = tempDir("jabbu-ssh-config-eq-");
	const local = join(dir, "overlay.yml");
	writeFileSync(local, "model: m1\n");
	const sha = overlaySha256(local);
	const input: SshRpcSpawnInput = { ...BASE_INPUT, overlayDir: "/srv/jabbu/lanes/overlays" };
	const script = buildRemoteScript(input, ["/usr/local/bin/omp", `--config=${local}`]);
	expect(script).toContain(`'--config=/srv/jabbu/lanes/overlays/${sha}.yml'`);
	expect(script).toContain(`if [ ! -s '/srv/jabbu/lanes/overlays/${sha}.yml' ]`);
	expect(script).not.toContain(local);
});

test("--config=<path> with an unreadable file fails, like the separate form (r68 F8, r64 F3)", () => {
	const missing = "/tmp/jabbu-no-such-overlay.yml";
	expect(() => buildRemoteScript(BASE_INPUT, ["/usr/local/bin/omp", `--config=${missing}`])).toThrow(
		"overlay_unreadable",
	);
});

test("--config= with an empty value passes through untouched (r68 F8)", () => {
	const script = buildRemoteScript(BASE_INPUT, ["/usr/local/bin/omp", "--config="]);
	expect(script).toContain("'--config='");
});

test("overlayUpload seam decides the substitution; without it the local path stays", () => {
	const dir = tempDir("jabbu-ssh-overlay-seam-");
	const local = join(dir, "overlay.yml");
	writeFileSync(local, "model: m1\n");
	const uploads: string[] = [];
	const seamInput: SshRpcSpawnInput = {
		...BASE_INPUT,
		overlayDir: "/srv/jabbu/lanes/overlays",
		overlayUpload: (file, remotePath) => {
			uploads.push(file);
			return { remotePath, base64: "bW9kZWw6IG0x" };
		},
	};
	const withSeam = buildRemoteScript(seamInput, ["/usr/local/bin/omp", "--config", local]);
	expect(uploads).toEqual([local]);
	expect(withSeam).toContain("printf '%s' 'bW9kZWw6IG0x' | base64 -d");
	const withoutUpload = buildRemoteScript(
		{ ...BASE_INPUT, overlayDir: "/srv/jabbu/lanes/overlays", overlayUpload: () => undefined },
		["/usr/local/bin/omp", "--config", local],
	);
	expect(withoutUpload).toContain(`'--config' '${local}'`);
});

test("an unreadable overlay file fails the remote script instead of falling back to the local path (r64 r-lists F3)", () => {
	const dir = tempDir("jabbu-ssh-overlay-unreadable-");
	const missing = join(dir, "gone.yml");
	expect(() => readOverlayUpload(missing, "/srv/jabbu/lanes/overlays/x.yml")).toThrow("overlay_unreadable");
	expect(() => buildRemoteScript(BASE_INPUT, ["/usr/local/bin/omp", "--config", missing])).toThrow(
		"overlay_unreadable",
	);
});

test("systemd-run wraps the exec with MemoryHigh/MemoryMax and keeps a plain exec fallback", () => {
	const unit = laneUnitName("lane 1!");
	expect(unit).toMatch(/^jabbu-lane-lane-1-[0-9a-f]{8}$/);
	const script = buildRemoteScript({ ...BASE_INPUT, systemd: { unit, memoryHigh: "4G", memoryMax: "8G" } }, [
		"/usr/local/bin/omp",
	]);
	expect(script).toContain(
		`if command -v systemd-run >/dev/null 2>&1; then exec systemd-run --user --scope --quiet '--unit=${unit}' -p 'MemoryHigh=4G' -p 'MemoryMax=8G' -- 'omp'`,
	);
	expect(script).toContain("; else exec 'omp'; fi");
	const plain = buildRemoteScript(BASE_INPUT, ["/usr/local/bin/omp"]);
	expect(plain).not.toContain("systemd-run");
});

test("r70 F7: systemd fragments with shell metacharacters are quoted in the remote one-liner", () => {
	// The validators hold today (unit sanitized, memory pattern-checked), so a metacharacter only reaches
	// here by a direct call — the join site must still quote it, as it does for ompBin and the overlay paths.
	const script = buildRemoteScript(
		{ ...BASE_INPUT, systemd: { unit: "a;id", memoryHigh: "4G;id", memoryMax: "8G$(id)" } },
		["/usr/local/bin/omp"],
	);
	expect(script).toContain("'--unit=a;id' -p 'MemoryHigh=4G;id' -p 'MemoryMax=8G$(id)'");
});

test("createSshRpcSpawn runs the unit stop once on cleanup and once on exit", async () => {
	const unit = laneUnitName("lane-1");
	const stopped: string[] = [];
	const recorder = spawnRecorder();
	const spawn = createSshRpcSpawn({
		...BASE_INPUT,
		systemd: { unit },
		spawnChild: recorder.spawn,
		stopUnit: async (u) => {
			stopped.push(u);
		},
	});
	const child = spawn(["/usr/local/bin/omp"]);
	expect(recorder.argvs).toHaveLength(1);
	expect(recorder.argvs[0]?.[0]).toBe("ssh");
	await child.cleanup();
	expect(stopped).toEqual([unit]);
	await child.cleanup(); // idempotent
	expect(stopped).toEqual([unit]);
	recorder.exits[0]?.(0); // the child's own exit also stops the unit (still once overall)
	await Promise.resolve();
	await Promise.resolve();
	expect(stopped).toEqual([unit]);
});

test("createSshRpcSpawn without systemd never stops a unit", async () => {
	const stopped: string[] = [];
	const recorder = spawnRecorder();
	const spawn = createSshRpcSpawn({
		...BASE_INPUT,
		spawnChild: recorder.spawn,
		stopUnit: async (u) => {
			stopped.push(u);
		},
	});
	const child = spawn(["/usr/local/bin/omp"]);
	await child.cleanup();
	recorder.exits[0]?.(0);
	await Promise.resolve();
	await Promise.resolve();
	expect(stopped).toEqual([]);
});

test("createSshRpcSpawn kills a stuck unit stop after the timeout instead of hanging cleanup (r64 F2)", async () => {
	const unit = laneUnitName("lane-1");
	const recorder = spawnRecorder();
	const killed: string[] = [];
	const stopArgvs: string[][] = [];
	const never = Promise.withResolvers<unknown>();
	const spawn = createSshRpcSpawn({
		...BASE_INPUT,
		systemd: { unit },
		spawnChild: recorder.spawn,
		spawnStopUnit: (argv) => {
			stopArgvs.push(argv);
			return {
				exited: never.promise,
				kill: () => {
					killed.push(unit);
				},
			};
		},
		stopTimeoutMs: 10,
	});
	const child = spawn(["/usr/local/bin/omp"]);
	const started = Date.now();
	await child.cleanup();
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(stopArgvs).toEqual([sshStopUnitArgv(BASE_INPUT.sshTarget, unit)]);
	expect(killed).toEqual([unit]);
});

test("createSshRpcSpawn leaves a fast unit stop alone (r64 F2)", async () => {
	const unit = laneUnitName("lane-1");
	const recorder = spawnRecorder();
	const killed: string[] = [];
	const spawn = createSshRpcSpawn({
		...BASE_INPUT,
		systemd: { unit },
		spawnChild: recorder.spawn,
		spawnStopUnit: () => ({
			exited: Promise.resolve(0),
			kill: () => {
				killed.push(unit);
			},
		}),
		stopTimeoutMs: 10,
	});
	const child = spawn(["/usr/local/bin/omp"]);
	await child.cleanup();
	expect(killed).toEqual([]);
});

const REMOTE_LANE: LaneRow = {
	name: "lane-1",
	title: "t",
	threadRef: "discord/ch/1/t",
	originKey: "jabbu/work/lane-1",
	cwd: "/srv/work/proj",
	sessionDir: "/srv/jabbu/lanes/lane-1/session",
	status: "working",
	history: [],
	meta: {
		startedAt: 1,
		lastProgressAt: 1,
		steerSeq: 0,
		host: "node2",
		remoteWorktree: "/srv/work/proj",
		remoteSessionDir: "/srv/jabbu/lanes/lane-1/session",
	},
	createdAt: 1,
	updatedAt: 1,
};

const HOSTS: Record<string, DispatchHostConfig> = {
	node2: {
		ssh: "worker@node2",
		ompBin: "/opt/omp/bin/omp",
		ompProfile: "lanes",
		laneSessionRoot: "/srv/jabbu/lanes",
		memoryHigh: "4G",
		memoryMax: "8G",
	},
};

test("laneRemoteTargetOf maps lane meta + dispatchHosts; absent host or unknown host stays local", () => {
	const target = laneRemoteTargetOf(REMOTE_LANE, HOSTS);
	expect(target).toEqual({
		sshTarget: "worker@node2",
		remoteCwd: "/srv/work/proj",
		remoteSessionDir: "/srv/jabbu/lanes/lane-1/session",
		overlayDir: "/srv/jabbu/lanes/overlays",
		ompBin: "/opt/omp/bin/omp",
		ompProfile: "lanes",
		systemd: { unit: laneUnitName("lane-1", "jabbu/work/lane-1"), memoryHigh: "4G", memoryMax: "8G" },
	});
	const noHost: LaneRow = { ...REMOTE_LANE, meta: { startedAt: 1, lastProgressAt: 1, steerSeq: 0 } };
	expect(laneRemoteTargetOf(noHost, HOSTS)).toBeUndefined();
	const unknownHost: LaneRow = { ...REMOTE_LANE, meta: { ...REMOTE_LANE.meta, host: "node3" } };
	expect(laneRemoteTargetOf(unknownHost, HOSTS)).toBeUndefined();
	expect(laneRemoteTargetOf(REMOTE_LANE, undefined)).toBeUndefined();
	// A herdr host has no ssh-omp target: the lane must not get one at spawn time.
	const herdrHosts: Record<string, DispatchHostConfig> = { node2: { ssh: "worker@node2", runtime: "herdr" } };
	expect(laneRemoteTargetOf(REMOTE_LANE, herdrHosts)).toBeUndefined();
});

test("makeRemoteLaneTargetFor reads the host map on every call (reload swaps dispatchHosts)", () => {
	let hosts: Record<string, DispatchHostConfig> | undefined = HOSTS;
	const targetFor = makeRemoteLaneTargetFor(
		() => ({ getLaneByOrigin: () => REMOTE_LANE, getOrigin: () => ({ epoch: 1 }) }),
		() => hosts,
	);
	expect(targetFor("o")).toBeDefined();
	hosts = undefined;
	expect(targetFor("o")).toBeUndefined();
});

test("laneRemoteTargetOf returns no target for a herdr runtime host (only an explicit herdr opts out)", () => {
	const herdrHost: LaneRow = { ...REMOTE_LANE, meta: { ...REMOTE_LANE.meta, host: "node-herdr" } };
	expect(
		laneRemoteTargetOf(herdrHost, {
			...HOSTS,
			"node-herdr": { ssh: "worker@node-herdr", runtime: "herdr", laneSessionRoot: "/srv/jabbu/lanes" },
		}),
	).toBeUndefined();
	expect(
		laneRemoteTargetOf(REMOTE_LANE, { node2: { ssh: "worker@node2", laneSessionRoot: "/srv/jabbu/lanes" } }),
	).toBeDefined();
});

test("createBotDriverFactory injects the ssh spawn for a remote lane and keeps local/chat origins untouched", async () => {
	const h = makeHome("jabbu-ssh-bot-");
	tempDirs.push(h.dir);
	const clock = { now: () => 1_000_000 };
	const log = createLogger({ sink: () => {}, clock, redact });
	const overlayFile = join(h.dir, "overlay.yml");
	writeFileSync(overlayFile, "model: m1\n");
	const peer = new FakeOmpPeer();
	const probed: string[] = [];
	const target: RemoteLaneTarget = {
		sshTarget: "worker@node2",
		remoteCwd: "/srv/work/proj",
		remoteSessionDir: "/srv/jabbu/lanes/lane-1/session",
		overlayDir: "/srv/jabbu/lanes/overlays",
		ompBin: "/opt/omp/bin/omp",
		ompProfile: "lanes",
		systemd: { unit: "jabbu-lane-lane-1", memoryHigh: "4G" },
	};
	const factory = createBotDriverFactory({
		getConfig: () => ({ ...h.config, ompProfile: undefined, ompConfigOverlay: overlayFile }),
		secretsDir: join(h.dir, "secrets"),
		personaFiles: {
			persona: join(h.dir, "workspace", "persona.md"),
			soul: join(h.dir, "workspace", "soul.md"),
			owner: join(h.dir, "workspace", "owner.md"),
			secrets: { secretsDir: join(h.dir, "secrets"), configFile: h.config.configPath },
		},
		onPersonaError: () => {},
		clock,
		log,
		ompModel: {},
		cwdFor: () => h.config.workspaceDir,
		peerTouched: () => false,
		floorsSurfaceFor: () => ({}),
		hostToolsFor: () => [],
		answerDialogsFor: () => undefined,
		rotationContextFor: () => null,
		botRpcEnv: () => ({ env: { OMP_HOST_DRIVER: "jabbu-pocket" } }),
		taskDriver: () => new RpcOmpDriver({ ompExecutable: "omp", cwd: h.dir, sessionDir: h.dir }),
		remoteLaneTargetFor: (origin) => (origin === "jabbu/work/lane-1" ? target : undefined),
		remoteLaneSpawnChild: peer.spawn,
		remoteOmpProbe: async (sshTarget) => {
			probed.push(sshTarget);
		},
	});

	const remoteDriver = factory("jabbu/work/lane-1", join(h.dir, "sessions", "e1"));
	expect(remoteDriver).toBeInstanceOf(RpcOmpDriver);
	await remoteDriver.start();
	expect(probed).toEqual(["worker@node2"]);
	const spawnArgv = peer.spawned[0]?.argv ?? [];
	expect(spawnArgv[0]).toBe("ssh");
	const script = unquoteRemote(spawnArgv[spawnArgv.length - 1] ?? "");
	expect(script).toContain("cd '/srv/work/proj'");
	expect(script).toContain("'--session-dir' '/srv/jabbu/lanes/lane-1/session'");
	const overlaySha = overlaySha256(overlayFile);
	expect(script).toContain(`'--config' '/srv/jabbu/lanes/overlays/${overlaySha}.yml'`);
	expect(script).toContain("export OMP_PROFILE='lanes'");
	expect(script).toContain("systemd-run --user --scope --quiet '--unit=jabbu-lane-lane-1' -p 'MemoryHigh=4G'");
	await remoteDriver.stop();

	// A local lane and a plain chat keep the local spawn path (no ssh injection, no runtime-check skip).
	const localLane = factory("jabbu/work/local-1", join(h.dir, "sessions", "e2"));
	expect(localLane).toBeInstanceOf(RpcOmpDriver);
	const chat = factory("discord/ch/C1", join(h.dir, "sessions", "c1"));
	expect(chat).toBeInstanceOf(RpcOmpDriver);
	expect(peer.spawned).toHaveLength(1);
});

test("a lane with a host but no ssh-omp target holds the turn instead of spawning locally", () => {
	const h = makeHome("jabbu-ssh-herdr-");
	tempDirs.push(h.dir);
	const clock = { now: () => 1_000_000 };
	const log = createLogger({ sink: () => {}, clock, redact });
	// The target seam answers `undefined` for the herdr host lane (and for everything else); the host seam
	// still names the lane's host, so the factory must hold the turn rather than fall through to local spawn.
	const makeFactory = (agent?: "agy") =>
		createBotDriverFactory({
			getConfig: () => ({ ...h.config, ...(agent === undefined ? {} : { agent }), ompProfile: undefined }),
			secretsDir: join(h.dir, "secrets"),
			personaFiles: {
				persona: join(h.dir, "workspace", "persona.md"),
				soul: join(h.dir, "workspace", "soul.md"),
				owner: join(h.dir, "workspace", "owner.md"),
				secrets: { secretsDir: join(h.dir, "secrets"), configFile: h.config.configPath },
			},
			onPersonaError: () => {},
			clock,
			log,
			ompModel: {},
			cwdFor: () => h.config.workspaceDir,
			peerTouched: () => false,
			floorsSurfaceFor: () => ({}),
			hostToolsFor: () => [],
			answerDialogsFor: () => undefined,
			rotationContextFor: () => null,
			botRpcEnv: () => ({ env: { OMP_HOST_DRIVER: "jabbu-pocket" } }),
			taskDriver: () => new RpcOmpDriver({ ompExecutable: "omp", cwd: h.dir, sessionDir: h.dir }),
			remoteLaneTargetFor: () => undefined,
			laneHostFor: (origin) => (origin === "jabbu/work/lane-1" ? "node2" : undefined),
		});
	const ompFactory = makeFactory();
	expect(() => ompFactory("jabbu/work/lane-1", join(h.dir, "sessions", "e1"))).toThrow("ssh-omp 목적지가 없어");
	// The agy path has no remote target either: the same hold applies, not a local agy spawn.
	const agyFactory = makeFactory("agy");
	expect(() => agyFactory("jabbu/work/lane-1", join(h.dir, "sessions", "e3"))).toThrow("ssh-omp 목적지가 없어");
	// A local lane and a plain chat still build their drivers (no host, no hold).
	expect(ompFactory("jabbu/work/local-1", join(h.dir, "sessions", "e2"))).toBeInstanceOf(RpcOmpDriver);
	expect(ompFactory("discord/ch/C1", join(h.dir, "sessions", "c1"))).toBeInstanceOf(RpcOmpDriver);
});

test("createBotDriverFactory refuses an agy remote lane instead of starting it locally (r64 r-lists F1)", () => {
	const h = makeHome("jabbu-agy-remote-refuse-");
	tempDirs.push(h.dir);
	const clock = { now: () => 1_000_000 };
	const factory = createBotDriverFactory({
		getConfig: () => ({ ...h.config, agent: "agy", agyExecutable: "/bin/true" }),
		secretsDir: join(h.dir, "secrets"),
		personaFiles: {
			persona: join(h.dir, "workspace", "persona.md"),
			soul: join(h.dir, "workspace", "soul.md"),
			owner: join(h.dir, "workspace", "owner.md"),
			secrets: { secretsDir: join(h.dir, "secrets"), configFile: h.config.configPath },
		},
		onPersonaError: () => {},
		clock,
		log: createLogger({ sink: () => {}, clock, redact }),
		ompModel: {},
		cwdFor: () => h.config.workspaceDir,
		peerTouched: () => false,
		floorsSurfaceFor: () => ({}),
		hostToolsFor: () => [],
		answerDialogsFor: () => undefined,
		rotationContextFor: () => null,
		botRpcEnv: () => ({ env: {} }),
		taskDriver: () => new RpcOmpDriver({ ompExecutable: "omp", cwd: h.dir, sessionDir: h.dir }),
		remoteLaneTargetFor: (origin) =>
			origin === "jabbu/work/lane-1"
				? {
						sshTarget: "worker@node2",
						remoteCwd: "/srv/work/proj",
						remoteSessionDir: "/srv/jabbu/lanes/lane-1/session",
					}
				: undefined,
	});
	expect(() => factory("jabbu/work/lane-1", join(h.dir, "sessions", "e1"))).toThrow(
		"원격 레인은 agy와 함께 쓸 수 없습니다",
	);
	// A local agy lane still builds its driver (no remote target, no refusal).
	expect(factory("jabbu/work/local-1", join(h.dir, "sessions", "e2"))).toBeInstanceOf(AgyOmpDriver);
});

test("remote driver creates the local cwd but not the remote session dir (r61 F2)", async () => {
	const dir = tempDir("jabbu-ssh-remote-cwd-");
	const peer = new FakeOmpPeer();
	const cwd = join(dir, "sessions", "e1");
	const driver = new RpcOmpDriver({
		ompExecutable: "omp",
		cwd,
		sessionDir: join(dir, "remote-session"),
		remoteHost: true,
		spawn: peer.spawn,
	});
	await driver.start();
	try {
		expect(existsSync(cwd)).toBe(true);
		expect(existsSync(join(dir, "remote-session"))).toBe(false);
	} finally {
		await driver.stop();
	}
});

test("remote driver passes session paths to omp as-is; local driver resolves them (r61 F7)", async () => {
	const dir = tempDir("jabbu-ssh-remote-path-");
	const peer = new FakeOmpPeer();
	const driver = new RpcOmpDriver({
		ompExecutable: "omp",
		cwd: dir,
		sessionDir: "lanes/lane-1/session",
		remoteHost: true,
		spawn: peer.spawn,
	});
	await driver.start();
	try {
		await driver.openSession();
		expect(peer.commands.find((c) => c.type === "open_session")?.sessionDir).toBe("lanes/lane-1/session");
		await driver.switchSession("other/session");
		expect(peer.commands.find((c) => c.type === "switch_session")?.sessionPath).toBe("other/session");
	} finally {
		await driver.stop();
	}

	// A local driver still resolves a relative session dir (against the process cwd, as before).
	const localPeer = new FakeOmpPeer();
	const local = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: dir,
		sessionDir: "s",
		spawn: localPeer.spawn,
	});
	await local.start();
	try {
		await local.openSession();
		expect(localPeer.commands.find((c) => c.type === "open_session")?.sessionDir).toBe(resolve("s"));
	} finally {
		await local.stop();
	}
});

test("driver stop() awaits the spawn cleanup (r61 F3)", async () => {
	const dir = tempDir("jabbu-ssh-cleanup-");
	const peer = new FakeOmpPeer();
	const cleaned: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => {
		const child = peer.spawn(argv, options);
		return {
			...child,
			cleanup: async () => {
				cleaned.push("cleanup");
				await gate;
			},
		};
	};
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: dir,
		sessionDir: join(dir, "s"),
		spawn,
	});
	await driver.start();
	let stopped = false;
	const stopping = driver.stop().then(() => {
		stopped = true;
	});
	for (let i = 0; i < 20; i++) await Promise.resolve();
	expect(stopped).toBe(false);
	expect(cleaned).toEqual(["cleanup"]);
	release();
	await stopping;
	expect(stopped).toBe(true);
});

test("driver stop() logs a throwing spawn cleanup as a warning and still stops (r61 F3)", async () => {
	const dir = tempDir("jabbu-ssh-cleanup-throw-");
	const peer = new FakeOmpPeer();
	const lines: string[] = [];
	const clock = { now: () => 1_000_000 };
	const log = createLogger({
		sink: (line) => lines.push(line),
		clock,
		redact,
	});
	const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => {
		const child = peer.spawn(argv, options);
		return {
			...child,
			cleanup: async () => {
				throw new Error("unit stop boom");
			},
		};
	};
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: dir,
		sessionDir: join(dir, "s"),
		spawn,
		log,
	});
	await driver.start();
	await driver.stop();
	expect(lines.some((line) => line.includes("event=ssh_rpc_unit_stop_failed"))).toBe(true);
});

test("default unit stop runs systemctl over ssh (r61 F3)", () => {
	const argv = sshStopUnitArgv("worker@node2", "jabbu-lane-lane-1");
	expect(argv[0]).toBe("ssh");
	expect(argv).toContain("--");
	expect(argv.slice(-2)).toEqual(["worker@node2", "systemctl --user stop 'jabbu-lane-lane-1'"]);
});

test("laneUnitName separates lanes that sanitize alike and keeps the hash suffix past truncation (r61 F6)", () => {
	const a = laneUnitName("my-lane");
	const b = laneUnitName("my/lane");
	const c = laneUnitName("my lane");
	expect(new Set([a, b, c]).size).toBe(3);
	for (const unit of [a, b, c]) expect(unit).toMatch(/^jabbu-lane-my-lane-[0-9a-f]{8}$/);
	// A long name keeps its hash suffix: the name part is cut first, never the suffix.
	const longName = "x".repeat(100);
	const long = laneUnitName(longName);
	expect(long).toHaveLength(75);
	expect(long).toBe(`jabbu-lane-${"x".repeat(55)}-${createHash("sha256").update(longName).digest("hex").slice(0, 8)}`);
	// The same name on different lanes (different seeds) still separates.
	expect(laneUnitName("lane-1", "jabbu/work/a")).not.toBe(laneUnitName("lane-1", "jabbu/work/b"));
	// A name of only separators falls back to `lane` instead of leaving a bare dash.
	expect(laneUnitName("!!!")).toMatch(/^jabbu-lane-lane-[0-9a-f]{8}$/);
});

test("createSshRpcSpawn reports a failed unit stop instead of silently succeeding (r65 rpc-driver F4)", async () => {
	const unit = laneUnitName("lane-1");
	const recorder = spawnRecorder();
	const lines: string[] = [];
	const clock = { now: () => 1_000_000 };
	const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
	const stopArgvs: string[][] = [];
	const spawn = createSshRpcSpawn({
		...BASE_INPUT,
		systemd: { unit },
		spawnChild: recorder.spawn,
		spawnStopUnit: (argv) => {
			stopArgvs.push(argv);
			return { exited: Promise.resolve(1), kill: () => {} };
		},
		log,
	});
	const child = spawn(["/usr/local/bin/omp"]);
	await child.cleanup();
	expect(stopArgvs).toEqual([sshStopUnitArgv(BASE_INPUT.sshTarget, unit)]);
	expect(lines.some((line) => line.includes("event=ssh_rpc_unit_stop_failed"))).toBe(true);
	expect(lines.some((line) => line.includes("ssh exit 1"))).toBe(true);
	expect(lines.some((line) => line.includes(unit))).toBe(true);
});

test("createSshRpcSpawn keeps a successful unit stop silent (r65 rpc-driver F4)", async () => {
	const unit = laneUnitName("lane-1");
	const recorder = spawnRecorder();
	const lines: string[] = [];
	const clock = { now: () => 1_000_000 };
	const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
	const spawn = createSshRpcSpawn({
		...BASE_INPUT,
		systemd: { unit },
		spawnChild: recorder.spawn,
		spawnStopUnit: () => ({ exited: Promise.resolve(0), kill: () => {} }),
		log,
	});
	const child = spawn(["/usr/local/bin/omp"]);
	await child.cleanup();
	expect(lines.some((line) => line.includes("event=ssh_rpc_unit_stop_failed"))).toBe(false);
});

test("probeRemoteOmpRuntime runs ssh <ompBin> --version and passes a healthy remote omp (r65 rpc-driver F5)", async () => {
	const argvs: string[][] = [];
	await probeRemoteOmpRuntime("worker@node2", "/opt/omp/bin/omp", (argv) => {
		argvs.push(argv);
		return { exited: Promise.resolve(0) };
	});
	expect(argvs).toEqual([sshArgv("worker@node2", "'/opt/omp/bin/omp' --version")]);
	const defaultArgvs: string[][] = [];
	await probeRemoteOmpRuntime("worker@node2", undefined, (argv) => {
		defaultArgvs.push(argv);
		return { exited: Promise.resolve(0) };
	});
	expect(defaultArgvs).toEqual([sshArgv("worker@node2", "'omp' --version")]);
});

test("probeRemoteOmpRuntime rejects with omp_executable_missing when the remote omp is broken (r65 rpc-driver F5)", async () => {
	let caught: unknown;
	try {
		await probeRemoteOmpRuntime("worker@node2", "/opt/omp/bin/omp", () => ({ exited: Promise.resolve(127) }));
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(OmpDriverError);
	expect((caught as OmpDriverError).code).toBe("omp_executable_missing");
	expect((caught as OmpDriverError).message).toContain("worker@node2");
	expect((caught as OmpDriverError).message).toContain("127");
});

test("probeRemoteOmpRuntime rejects with omp_executable_missing when the ssh itself fails (r65 rpc-driver F5)", async () => {
	let caught: unknown;
	try {
		await probeRemoteOmpRuntime("worker@node2", undefined, () => {
			throw new Error("ssh boom");
		});
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(OmpDriverError);
	expect((caught as OmpDriverError).code).toBe("omp_executable_missing");
});

test("remote driver fails fast with omp_executable_missing when the remote probe fails, without spawning (r65 rpc-driver F5)", async () => {
	const dir = tempDir("jabbu-ssh-remote-probe-fail-");
	const peer = new FakeOmpPeer();
	const driver = new RpcOmpDriver({
		ompExecutable: "omp",
		cwd: dir,
		sessionDir: join(dir, "remote-session"),
		remoteHost: true,
		remoteRuntimeCheck: async () => {
			throw new OmpDriverError("omp_executable_missing", "remote omp not runnable on worker@node2");
		},
		spawn: peer.spawn,
	});
	let caught: unknown;
	try {
		await driver.start();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(OmpDriverError);
	expect((caught as OmpDriverError).code).toBe("omp_executable_missing");
	expect(peer.spawned).toHaveLength(0);
});

test("remote driver starts when the remote probe passes (r65 rpc-driver F5)", async () => {
	const dir = tempDir("jabbu-ssh-remote-probe-ok-");
	const peer = new FakeOmpPeer();
	let probed = false;
	const driver = new RpcOmpDriver({
		ompExecutable: "omp",
		cwd: dir,
		sessionDir: join(dir, "remote-session"),
		remoteHost: true,
		remoteRuntimeCheck: async () => {
			probed = true;
		},
		spawn: peer.spawn,
	});
	await driver.start();
	try {
		expect(probed).toBe(true);
		expect(peer.spawned).toHaveLength(1);
	} finally {
		await driver.stop();
	}
});

test("driver stop() still runs the spawn cleanup and clears state when client.stop() throws (r65 rpc-driver F1)", async () => {
	const dir = tempDir("jabbu-ssh-stop-throw-");
	const peer = new FakeOmpPeer();
	const cleaned: string[] = [];
	const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => {
		const child = peer.spawn(argv, options);
		return {
			...child,
			signal: () => {
				throw new Error("signal boom");
			},
			cleanup: async () => {
				cleaned.push("cleanup");
			},
		};
	};
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: dir,
		sessionDir: join(dir, "s"),
		spawn,
	});
	await driver.start();
	await expect(driver.stop()).rejects.toThrow("signal boom");
	expect(cleaned).toEqual(["cleanup"]);
	expect(driver.pid).toBeUndefined();
	// The failed stop leaves no stale state: a second stop returns at once.
	await driver.stop();
});

test("driver stop() during start awaits the spawn cleanup before returning (r65 rpc-driver F2)", async () => {
	const dir = tempDir("jabbu-ssh-stop-during-start-");
	const peer = new FakeOmpPeer();
	peer.replies.set("negotiate_protocol", () => "hold");
	const cleaned: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => {
		const child = peer.spawn(argv, options);
		return {
			...child,
			cleanup: async () => {
				cleaned.push("cleanup");
				await gate;
			},
		};
	};
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: dir,
		sessionDir: join(dir, "s"),
		spawn,
	});
	const starting = driver.start();
	const negotiated = await peer.command((c) => c.type === "negotiate_protocol");
	let stopped = false;
	const stopping = driver.stop().then(() => {
		stopped = true;
	});
	peer.respond(negotiated, { data: { protocolVersion: 2 } });
	for (let i = 0; i < 20; i++) await Promise.resolve();
	expect(stopped).toBe(false);
	expect(cleaned).toEqual(["cleanup"]);
	release();
	await stopping;
	await starting;
	expect(stopped).toBe(true);
});

test("concurrent driver stop() calls share one teardown and wait for the cleanup (r65 rpc-driver F3)", async () => {
	const dir = tempDir("jabbu-ssh-stop-single-flight-");
	const peer = new FakeOmpPeer();
	const cleaned: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const spawn = (argv: string[], options: RpcSpawnOptions): RpcChild => {
		const child = peer.spawn(argv, options);
		return {
			...child,
			cleanup: async () => {
				cleaned.push("cleanup");
				await gate;
			},
		};
	};
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: dir,
		sessionDir: join(dir, "s"),
		spawn,
	});
	await driver.start();
	let firstStopped = false;
	let secondStopped = false;
	const first = driver.stop().then(() => {
		firstStopped = true;
	});
	const second = driver.stop().then(() => {
		secondStopped = true;
	});
	for (let i = 0; i < 20; i++) await Promise.resolve();
	expect(firstStopped).toBe(false);
	expect(secondStopped).toBe(false);
	expect(cleaned).toEqual(["cleanup"]);
	release();
	await first;
	await second;
	expect(firstStopped).toBe(true);
	expect(secondStopped).toBe(true);
	expect(cleaned).toEqual(["cleanup"]);
});
