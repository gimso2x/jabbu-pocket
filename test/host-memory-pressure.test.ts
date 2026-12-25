import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IdleHostPressure, IdleKeeper, idleKeepOptions } from "../src/core/idle-keep";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { laneOriginKey, monitorOrigin } from "../src/core/origin-prefixes";
import { IDLE_STOP_MS, type InboundRecord, MONITOR_IDLE_STOP_MS } from "../src/core/types";
import { LaneInputError } from "../src/lanes/manager-constants";
import { createLogger } from "../src/log";
import type { OmpState } from "../src/omp/driver";
import { TAIL_HOLD_MAX_MS } from "../src/omp/rpc-unsettled-tail";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { sampleCgroupMemory } from "../src/turn/cgroup-memory";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// cgroup 메모리 예산: 가짜 /proc과 cgroup 파일로 v1·v2·하이브리드, 조상 한도,
// 이스케이프 경로, 잘못된 한도 값, 읽기 실패를 확인한다. 호스트 실제 값은 여기서 보지 않는다.
const V2 = "29 23 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw,nsdelegate";
const V1 = "25 23 0:22 / /sys/fs/cgroup/memory rw,nosuid,nodev,noexec - cgroup cgroup rw,memory";

const denied = (path: string): never => {
	throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
};

/** 가짜 파일 트리 리더. 목록에 없는 경로는 ENOENT, `deny`에 맞는 경로는 권한 오류다. */
const files = (tree: Record<string, string>, deny: string[] = []) => {
	const seen: string[] = [];
	const read = (path: string): string => {
		seen.push(path);
		if (deny.includes(path)) return denied(path);
		const text = tree[path];
		if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		return text;
	};
	return { read, seen };
};

/** 이 프로세스가 `path`에 속한 v2 세계. `at`의 인터페이스 파일만 둔다. */
const v2 = (path: string, at: Record<string, string>, deny: string[] = []) => {
	const tree: Record<string, string> = { "/proc/self/cgroup": `0::${path}`, "/proc/self/mountinfo": V2 };
	for (const [file, text] of Object.entries(at)) tree[`/sys/fs/cgroup${path === "/" ? "" : path}/${file}`] = text;
	return files(tree, deny);
};

describe("cgroup-memory", () => {
	test("a visible v2 hierarchy without non-root memory interfaces retains its version and marks incomplete", () => {
		const world = v2("/app.slice", {});
		expect(sampleCgroupMemory(world.read)).toEqual({ version: 2, hard: null, high: null, incomplete: true });
	});

	test("v1 uses the memory mount and ancestor usage, not the soft-limit hint", () => {
		const world = files({
			"/proc/self/cgroup": "12:memory:/app.slice",
			"/proc/self/mountinfo": V1,
			"/sys/fs/cgroup/memory/app.slice/memory.limit_in_bytes": "1000",
			"/sys/fs/cgroup/memory/app.slice/memory.usage_in_bytes": "800",
			"/sys/fs/cgroup/memory/app.slice/memory.soft_limit_in_bytes": "801",
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "2000",
			"/sys/fs/cgroup/memory/memory.usage_in_bytes": "200",
		});
		const result = sampleCgroupMemory(world.read);
		expect(result.version).toBe(1);
		expect(result.hard?.path).toBe("/app.slice");
		expect(result.hard?.freePct).toBeCloseTo(20);
		expect(result.high).toBeNull();
	});

	test("non-hierarchical v1 ancestors do not constrain descendants", () => {
		const world = files({
			"/proc/self/cgroup": "12:memory:/app.slice",
			"/proc/self/mountinfo": V1,
			"/sys/fs/cgroup/memory/app.slice/memory.use_hierarchy": "0",
			"/sys/fs/cgroup/memory/app.slice/memory.limit_in_bytes": "1000",
			"/sys/fs/cgroup/memory/app.slice/memory.usage_in_bytes": "100",
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "1000",
			"/sys/fs/cgroup/memory/memory.usage_in_bytes": "950",
		});
		const result = sampleCgroupMemory(world.read);
		expect(result.hard?.path).toBe("/app.slice");
		expect(result.hard?.freePct).toBeCloseTo(90);
	});

	test("subtree mount roots and escaped paths are resolved without escaping the mount", () => {
		const world = files({
			"/proc/self/cgroup": "0::/app.slice/../../escape",
			"/proc/self/mountinfo": "30 23 0:26 /app.slice /sys/fs/cgroup rw - cgroup2 cgroup2 rw",
			"/sys/fs/cgroup/escape/memory.max": "1000",
			"/sys/fs/cgroup/escape/memory.current": "250",
		});
		const result = sampleCgroupMemory(world.read);
		expect(result.hard?.path).toBe("/app.slice/escape");
		expect(result.hard?.freePct).toBeCloseTo(75);
		const cgroupReads = world.seen.filter((path) => path.startsWith("/sys/"));
		expect(cgroupReads.length).toBeGreaterThan(0);
		expect(cgroupReads.every((path) => path.startsWith("/sys/fs/cgroup/"))).toBe(true);
	});

	test("membership preserves the exact cgroup name", () => {
		for (const name of ["work.slice", "a b@c,d", "wörk.slice", "x:y"]) {
			const world = v2(`/user.slice/${name}`, { "memory.max": "1000", "memory.current": "100" });
			expect(sampleCgroupMemory(world.read).hard?.path).toBe(`/user.slice/${name}`);
		}
	});

	describe("hybrid cgroup: v2 mounted beside a v1 memory controller", () => {
		const HYBRID_V2 = "29 23 0:26 / /sys/fs/cgroup/unified rw - cgroup2 cgroup2 rw";
		const base = {
			"/proc/self/cgroup": "12:memory:/app\n0::/app",
			"/proc/self/mountinfo": `${HYBRID_V2}\n${V1}`,
			"/sys/fs/cgroup/memory/app/memory.limit_in_bytes": "1000",
			"/sys/fs/cgroup/memory/app/memory.usage_in_bytes": "250",
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
			"/sys/fs/cgroup/memory/memory.usage_in_bytes": "250",
		};

		test("v2 without memory files falls back to the v1 limit", () => {
			const result = sampleCgroupMemory(files(base).read);
			expect(result.version).toBe(1);
			expect(result.incomplete).toBe(false);
			expect(result.hard?.freePct).toBeCloseTo(75);
		});

		test("v2 memory.max unlimited falls back to the v1 limit", () => {
			const result = sampleCgroupMemory(
				files({
					...base,
					"/sys/fs/cgroup/unified/app/memory.max": "max",
					"/sys/fs/cgroup/unified/app/memory.high": "max",
					"/sys/fs/cgroup/unified/app/memory.current": "100",
				}).read,
			);
			expect(result.version).toBe(1);
			expect(result.incomplete).toBe(false);
			expect(result.hard?.freePct).toBeCloseTo(75);
		});

		test("v2 with a real limit is not replaced by v1", () => {
			const result = sampleCgroupMemory(
				files({
					...base,
					"/sys/fs/cgroup/unified/app/memory.max": "400",
					"/sys/fs/cgroup/unified/app/memory.high": "max",
					"/sys/fs/cgroup/unified/app/memory.current": "300",
				}).read,
			);
			expect(result.version).toBe(2);
			expect(result.hard?.freePct).toBeCloseTo(25);
		});
	});

	test("a wider visible mount wins over a subtree bind", () => {
		const world = files({
			"/proc/self/cgroup": "0::/app.slice",
			"/proc/self/mountinfo": `${V2}\n31 23 0:26 /app.slice /sys/fs/cgroup/bind rw - cgroup2 cgroup2 rw`,
			"/sys/fs/cgroup/app.slice/memory.max": "1000",
			"/sys/fs/cgroup/app.slice/memory.current": "900",
			"/sys/fs/cgroup/bind/memory.max": "1000",
			"/sys/fs/cgroup/bind/memory.current": "1",
		});
		expect(sampleCgroupMemory(world.read).hard?.path).toBe("/app.slice");
	});

	test("a namespace root stops at its visible mount root", () => {
		const world = files({
			"/proc/self/cgroup": "0::/nsroot",
			"/proc/self/mountinfo": "32 23 0:26 /nsroot /sys/fs/cgroup rw - cgroup2 cgroup2 rw",
			"/sys/fs/cgroup/memory.max": "1000",
			"/sys/fs/cgroup/memory.current": "500",
		});
		const result = sampleCgroupMemory(world.read);
		expect(result.hard?.path).toBe("/nsroot");
		expect(world.seen.filter((path) => path.startsWith("/sys/fs/cgroup/"))).toEqual(
			expect.arrayContaining(["/sys/fs/cgroup/memory.max"]),
		);
	});

	test.each(["-1", "1garbage", "", "NaN", "9007199254740992"])(
		"malformed hard limit %s is unknown, not unlimited",
		(limit) => {
			const world = v2("/app.slice", { "memory.max": limit, "memory.current": "500" });
			const result = sampleCgroupMemory(world.read);
			expect(result.hard).toBeNull();
			expect(result.incomplete).toBe(true);
		},
	);

	test("unreadable current usage leaves valid ancestor evidence intact", () => {
		const world = v2("/app.slice", { "memory.max": "1000", "memory.current": "900" }, [
			"/sys/fs/cgroup/app.slice/memory.current",
		]);
		const withParent = files({
			...Object.fromEntries(world.seen.map((path) => [path, "1"])),
			"/proc/self/cgroup": "0::/app.slice",
			"/proc/self/mountinfo": V2,
			"/sys/fs/cgroup/app.slice/memory.max": "1000",
			"/sys/fs/cgroup/memory.max": "1000",
			"/sys/fs/cgroup/memory.current": "200",
		});
		const result = sampleCgroupMemory(withParent.read);
		expect(result.incomplete).toBe(true);
		expect(result.hard?.path).toBe("/");
		expect(result.hard?.freePct).toBeCloseTo(80);
	});

	test("v1 uses matching memory hierarchy cache counters", () => {
		const world = files({
			"/proc/self/cgroup": "12:memory:/app.slice",
			"/proc/self/mountinfo": V1,
			"/sys/fs/cgroup/memory/app.slice/memory.limit_in_bytes": "1000",
			"/sys/fs/cgroup/memory/app.slice/memory.usage_in_bytes": "900",
			"/sys/fs/cgroup/memory/app.slice/memory.stat": "cache 10\ntotal_cache 100\nrss 800\n",
		});
		const result = sampleCgroupMemory(world.read);
		expect(result.hard?.reclaimableBytes).toBe(100);
		expect(result.hard?.chargedFreePct).toBeCloseTo(10);
		expect(result.hard?.freePct).toBeCloseTo(20);
	});

	test.each([
		["file 100\nshmem 200", 0],
		["file 9999\nshmem 0", 900],
	])("cache estimate is clamped within charged usage: %s", (stat, clamp) => {
		const world = v2("/app.slice", {
			"memory.max": "1000",
			"memory.current": "900",
			"memory.stat": `${stat}\n`,
		});
		expect(sampleCgroupMemory(world.read).hard?.reclaimableBytes).toBe(clamp);
	});

	test("permission failures at the mount root remain incomplete", () => {
		const world = v2("/", { "memory.max": "1000", "memory.current": "100" }, ["/sys/fs/cgroup/memory.max"]);
		const result = sampleCgroupMemory(world.read);
		expect(result.version).toBe(2);
		expect(result.hard).toBeNull();
		expect(result.incomplete).toBe(true);
	});

	test("missing controllers, missing mounts and invalid membership are distinguishable", () => {
		// 컨트롤러도 cgroup 마운트도 없음: 판정할 것이 없다.
		const nothing = files({
			"/proc/self/cgroup": "0::/init",
			"/proc/self/mountinfo": "22 1 8:1 / / rw - ext4 /dev/sda1 rw",
		});
		expect(sampleCgroupMemory(nothing.read)).toEqual({ version: null, hard: null, high: null, incomplete: false });
		// memory에 속했다는데 마운트가 안 보임: 읽지 못했다고 알린다.
		const unmounted = files({
			"/proc/self/cgroup": "12:memory:/app.slice",
			"/proc/self/mountinfo": "22 1 8:1 / / rw - ext4 rw",
		});
		expect(sampleCgroupMemory(unmounted.read)).toEqual({ version: null, hard: null, high: null, incomplete: true });
		// 버전은 보이는데 소속 경로가 절대 경로가 아님: 잘못된 줄로 본다.
		const invalid = files({ "/proc/self/cgroup": "12:memory:app.slice", "/proc/self/mountinfo": V1 });
		expect(sampleCgroupMemory(invalid.read)).toEqual({ version: 1, hard: null, high: null, incomplete: true });
	});
});

// T-20261124-02 (doc/plans/idle-keep-resident.md): a resting conversation child stays unless the host is under session
// or memory pressure (the router's call); `idleKeepResident: false`, monitors and lanes keep the plain idle stop; one
// failing `state()` never stops the other origins' judgment; a refused lane start asks for a sweep at once.
describe("idle-keep-resident", () => {
	const MIN = 60_000;
	const chat = (n: number) => `discord/dm/20000000000000000${n}`;

	let dir: string;
	let now: number;
	let store: Store;
	let router: OriginRouter;
	let logs: string[];
	let percents: Map<string, number | "throws">;
	let pressure: () => IdleHostPressure;
	let keepResident: boolean;
	/** Origins whose fake turn never finishes. */
	let held: Set<string>;
	/** What an origin's child reports on top of the fake's state (work left after its turn). */
	let leftWork: Map<string, Pick<Partial<OmpState>, "idle" | "pendingWork" | "settled">>;
	let maxResident: number | undefined;
	let pressureCalls: number;

	class PercentDriver extends FakeOmpDriver {
		readonly #origin: string;
		constructor(origin: string, options: ConstructorParameters<typeof FakeOmpDriver>[0]) {
			super(options);
			this.#origin = origin;
		}
		override async state(): Promise<OmpState> {
			const percent = percents.get(this.#origin);
			if (percent === "throws") throw new Error("state timeout");
			const base = { ...(await super.state()), ...leftWork.get(this.#origin) };
			return percent === undefined ? base : { ...base, context: { tokens: null, window: 1000, percent } };
		}
	}

	function buildRouter(): OriginRouter {
		const sessions = new FakeSessionStore();
		const clock = { now: () => now };
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			idleKeep: {
				keepResident,
				...(maxResident === undefined ? {} : { maxResident }),
				hostPressure: () => {
					pressureCalls += 1;
					return pressure();
				},
			},
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "status: ok",
			driverFactory: (origin, sessionDir) =>
				new PercentDriver(origin, { sessionDir, store: sessions, ...(held.has(origin) ? { holdTurns: true } : {}) }),
		});
	}

	let counter = 0;
	const msg = (originKey: string): InboundRecord => {
		const id = `k${++counter}`;
		return { platformMessageId: id, originKey, ownerVerified: true, text: "hi", threadRef: id };
	};

	/** One finished turn on `origin` (the sweep queues behind the turn's final handler). */
	async function work(origin: string): Promise<void> {
		await router.route(msg(origin));
		await router.mailbox(origin).sweepIdle();
	}

	const running = (origin: string) => router.mailbox(origin).state.driverRunning;
	const reasons = () => logs.filter((l) => l.includes("event=idle_stop")).map((l) => /reason=(\w+)/.exec(l)?.[1]);

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-idlekeep-"));
		now = 1_000_000;
		store = openBotStore(join(dir, "jabbu.db"), { now: () => now });
		logs = [];
		percents = new Map();
		keepResident = true;
		held = new Set();
		leftWork = new Map();
		maxResident = undefined;
		pressureCalls = 0;
		pressure = () => ({ sessionFull: false, memoryLow: false });
		router = buildRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("host pressure releases resting conversation children", () => {
		test("a full session count releases due children, longest rested first, and stops below the ceiling", async () => {
			const origins = [1, 2, 3, 4].map(chat);
			for (const n of [1, 2, 3]) {
				await work(chat(n));
				now += MIN;
			}
			now += IDLE_STOP_MS;
			await work(chat(4)); // activity now: not due
			const external = 3;
			const ceiling = 6;
			pressure = () => ({
				sessionFull: external + origins.filter(running).length >= ceiling,
				memoryLow: false,
			});
			expect(await router.sweepIdle()).toBe(2);
			expect(origins.map(running)).toEqual([false, false, true, true]);
			expect(reasons()).toEqual(["host_pressure", "host_pressure"]);
		});

		test("a child with a turn in flight is never released, whatever the pressure", async () => {
			await work(chat(1));
			held.add(chat(5));
			await router.route(msg(chat(5))); // its turn never finishes
			now += 2 * IDLE_STOP_MS;
			pressure = () => ({ sessionFull: true, memoryLow: true });
			expect(router.mailbox(chat(5)).state.busy).toBe(true);
			expect(await router.sweepIdle()).toBe(1); // chat(1) only; the sweep asks for no more once none is due
			expect([running(chat(1)), running(chat(5))]).toEqual([false, true]);
			expect(router.mailbox(chat(5)).state.busy).toBe(true);
		});

		test("memory pressure releases one child per sweep, the longest rested", async () => {
			for (const n of [1, 2, 3]) {
				await work(chat(n));
				now += MIN;
			}
			now += IDLE_STOP_MS;
			pressure = () => ({ sessionFull: false, memoryLow: true });
			expect(await router.sweepIdle()).toBe(1);
			expect([1, 2, 3].map((n) => running(chat(n)))).toEqual([false, true, true]);
			expect(await router.sweepIdle()).toBe(1);
			expect([1, 2, 3].map((n) => running(chat(n)))).toEqual([false, false, true]);
		});

		test("a child released for the session ceiling defers the memory judgment to the next sweep", async () => {
			for (const n of [1, 2, 3]) {
				await work(chat(n));
				now += MIN;
			}
			now += IDLE_STOP_MS;
			// Full while all three run; one release brings the count below the ceiling.
			pressure = () => ({ sessionFull: [1, 2, 3].every((n) => running(chat(n))), memoryLow: true });
			expect(await router.sweepIdle()).toBe(1);
			expect([1, 2, 3].map((n) => running(chat(n)))).toEqual([false, true, true]);
			expect(await router.sweepIdle()).toBe(1); // the next sweep: memory releases one more
			expect([1, 2, 3].map((n) => running(chat(n)))).toEqual([false, false, true]);
		});

		test("unreadable pressure (undefined) releases nothing", async () => {
			await work(chat(1));
			now += IDLE_STOP_MS;
			pressure = () => ({ sessionFull: undefined, memoryLow: undefined });
			expect(await router.sweepIdle()).toBe(0);
			expect(running(chat(1))).toBe(true);
		});

		test("no resting child means the host is not even read", async () => {
			await work(chat(1));
			expect(await router.sweepIdle()).toBe(0);
			expect(pressureCalls).toBe(0);
		});

		test("a child that is not due yet is not a pressure candidate", async () => {
			await work(chat(1));
			now += IDLE_STOP_MS - 1;
			pressure = () => ({ sessionFull: true, memoryLow: true });
			expect(await router.sweepIdle()).toBe(0);
			expect(running(chat(1))).toBe(true);
		});
	});

	describe("legacy and other origin kinds", () => {
		const monitorId = () =>
			store.monitors.addMonitor({
				name: "retro",
				trigger: { kind: "cron", schedule: "0 23 * * *", timezone: "UTC" },
				instruction: "x",
				overlap: "queue",
				enabled: true,
			}).id;

		test("idleKeepResident=false stops a due conversation child with reason=legacy", async () => {
			keepResident = false;
			await router.close();
			router = buildRouter();
			await work(chat(1));
			now += IDLE_STOP_MS - 1;
			expect(await router.sweepIdle()).toBe(0);
			now += 1;
			expect(await router.sweepIdle()).toBe(1);
			expect(running(chat(1))).toBe(false);
			expect(reasons()).toEqual(["legacy"]);
		});

		test("with the default on, monitors stop after 2 minutes and lanes after 30, both as legacy", async () => {
			const monitor = monitorOrigin(monitorId());
			const lane = laneOriginKey("work");
			await work(monitor);
			await work(lane);
			now += MONITOR_IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(1);
			expect([running(monitor), running(lane)]).toEqual([false, true]);
			now += IDLE_STOP_MS - MONITOR_IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(1);
			expect(running(lane)).toBe(false);
			expect(reasons()).toEqual(["legacy", "legacy"]);
		});

		test("a failing state() keeps its own child and does not stop other origins' judgment", async () => {
			await work(chat(1));
			await work(chat(2));
			await work(chat(3));
			percents.set(chat(1), "throws");
			percents.set(chat(2), 80);
			percents.set(chat(3), 10);
			now += IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(1);
			expect([1, 2, 3].map((n) => running(chat(n)))).toEqual([true, false, true]);
			expect(reasons()).toEqual(["context"]);
			expect(logs.filter((l) => l.includes("event=idle_state_failed"))).toHaveLength(1);
		});
	});

	describe("AC-A5: a child with work left after its turn", () => {
		const JOB = { pendingWork: true, settled: false };
		const RUNNING = { idle: false, settled: false };

		async function rebuilt(over: { keepResident?: boolean; maxResident?: number }): Promise<void> {
			await router.close();
			keepResident = over.keepResident ?? true;
			maxResident = over.maxResident;
			router = buildRouter();
		}

		for (const [name, state] of [
			["pendingWork:true", JOB],
			["idle:false", RUNNING],
		] as const) {
			test(`legacy: ${name} is asked again on every sweep and stops when the work is done`, async () => {
				await rebuilt({ keepResident: false });
				await work(chat(1));
				leftWork.set(chat(1), state);
				now += IDLE_STOP_MS;
				expect(await router.sweepIdle()).toBe(0);
				now += MIN;
				expect(await router.sweepIdle()).toBe(0);
				expect(running(chat(1))).toBe(true);
				leftWork.delete(chat(1));
				expect(await router.sweepIdle()).toBe(1);
				expect(reasons()).toEqual(["legacy"]);
			});
		}

		test("legacy: it stops 90 minutes after the last activity even with work left", async () => {
			const lane = laneOriginKey("work");
			await work(lane);
			leftWork.set(lane, JOB);
			now += TAIL_HOLD_MAX_MS - 1;
			expect(await router.sweepIdle()).toBe(0);
			now += 1;
			expect(await router.sweepIdle()).toBe(1);
			expect(reasons()).toEqual(["legacy"]);
		});

		test("legacy: a child whose state cannot be read stops at the idle time, as before", async () => {
			await rebuilt({ keepResident: false });
			await work(chat(1));
			leftWork.set(chat(1), JOB);
			percents.set(chat(1), "throws");
			now += IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(1);
			expect(reasons()).toEqual(["legacy"]);
			expect(logs.filter((l) => l.includes("event=idle_state_failed"))).toHaveLength(1);
		});

		test("a session that is only unsettled has no work left: it stops at the idle time", async () => {
			await rebuilt({ keepResident: false });
			await work(chat(1));
			leftWork.set(chat(1), { settled: false });
			now += IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(1);
		});

		test("a monitor child stops after its 2 minutes with work left", async () => {
			const monitor = monitorOrigin(
				store.monitors.addMonitor({
					name: "retro",
					trigger: { kind: "cron", schedule: "0 23 * * *", timezone: "UTC" },
					instruction: "x",
					overlap: "queue",
					enabled: true,
				}).id,
			);
			await work(monitor);
			leftWork.set(monitor, JOB);
			now += MONITOR_IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(1);
			expect(running(monitor)).toBe(false);
		});

		test("a child that wakes while its state is read is not stopped", async () => {
			let resting = true;
			let stops = 0;
			const keeper = new IdleKeeper(
				{
					originKey: laneOriginKey("work"),
					log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
					clock: { now: () => now },
				},
				{
					due: () => resting,
					since: () => now - IDLE_STOP_MS,
					state: async () => {
						resting = false;
						return { idle: true } as OmpState;
					},
					stop: async () => {
						stops += 1;
					},
				},
			);
			expect(await keeper.sweep({})).toBe(false);
			expect(stops).toBe(0);
		});

		test("high context use waits for the work, then stops", async () => {
			await work(chat(1));
			percents.set(chat(1), 80);
			leftWork.set(chat(1), JOB);
			now += IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(0);
			leftWork.delete(chat(1));
			expect(await router.sweepIdle()).toBe(1);
			expect(reasons()).toEqual(["context"]);
		});

		test("the resident cap releases only children without work, however long the others rested", async () => {
			await rebuilt({ maxResident: 2 });
			for (const n of [1, 2, 3, 4]) {
				await work(chat(n));
				now += MIN;
			}
			leftWork.set(chat(1), JOB);
			leftWork.set(chat(3), RUNNING);
			now += IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(2);
			expect([1, 2, 3, 4].map((n) => running(chat(n)))).toEqual([true, false, true, false]);
			leftWork.set(chat(2), JOB);
			await work(chat(2));
			now += IDLE_STOP_MS;
			expect(await router.sweepIdle()).toBe(0);
			expect([1, 2, 3].map((n) => running(chat(n)))).toEqual([true, true, true]);
		});

		test("low memory releases children without work first, one with work only when no other is left", async () => {
			for (const n of [1, 2, 3]) {
				await work(chat(n));
				now += MIN;
			}
			leftWork.set(chat(1), JOB);
			leftWork.set(chat(2), RUNNING);
			now += IDLE_STOP_MS;
			pressure = () => ({ sessionFull: false, memoryLow: true });
			const left = [];
			for (let sweep = 0; sweep < 3; sweep += 1) {
				expect(await router.sweepIdle()).toBe(1);
				left.push([1, 2, 3].filter((n) => running(chat(n))));
			}
			expect(left).toEqual([[1, 2], [2], []]);
			expect(reasons()).toEqual(["host_pressure", "host_pressure", "host_pressure"]);
		});

		test("a full session count takes the idle children first, then the longest rested with work", async () => {
			const origins = [1, 2, 3, 4].map(chat);
			for (const origin of origins) {
				await work(origin);
				now += MIN;
			}
			leftWork.set(chat(1), JOB);
			leftWork.set(chat(2), JOB);
			now += IDLE_STOP_MS;
			pressure = () => ({ sessionFull: origins.filter(running).length >= 2, memoryLow: false });
			expect(await router.sweepIdle()).toBe(3);
			expect(origins.map(running)).toEqual([false, true, false, false]);
		});
	});

	describe("a lane start under pressure asks for a sweep", () => {
		let home: TestHome;
		let repos: string[];
		beforeEach(() => {
			home = makeHome("jabbu-idlekeep-home-");
			repos = [];
		});
		afterEach(() => {
			home.remove();
			for (const repo of repos) removeRepoAndWorktrees(repo);
		});

		test("a refusal at the session ceiling asks once; a roomy host does not ask", async () => {
			const repo = makeRepo(repos);
			let requests = 0;
			const onPressure = () => {
				requests += 1;
			};
			const full = laneHarness(home.dir, {
				hostSessions: { ceiling: 1, list: () => [["omp", "--mode", "rpc"]], onPressure },
			});
			const refused = await full.manager
				.start({ title: "full", cwd: repo, channel: CHANNEL })
				.catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(requests).toBe(1);
			full.close();

			const roomy = laneHarness(home.dir, { hostSessions: { ceiling: 5, list: () => [], onPressure } });
			await roomy.manager.start({ title: "roomy", cwd: repo, channel: CHANNEL });
			await roomy.settle();
			expect(requests).toBe(1);
			roomy.close();
		});
	});

	describe("the daemon's idle wiring by agent", () => {
		// Two omp RPC sessions against a ceiling of 2, and 5% memory available: both host floors trip.
		const fullLowHost = {
			loadavg: () => [0, 0, 0],
			cpuCount: () => 4,
			meminfo: () => "MemTotal:       1000 kB\nMemAvailable:   50 kB\n",
			cgroup: () => undefined,
			procCmdlines: () => [
				["omp", "--mode", "rpc"],
				["/home/u/.bun/bin/omp", "--mode", "rpc-ui"],
			],
		};
		const wiring = (agent: "omp" | "agy", idleKeepResident?: boolean) =>
			idleKeepOptions({ agent, ompExecutable: "omp", idleKeepResident }, 2, fullLowHost);

		test("omp keeps resting children by default and feels both floors", () => {
			const omp = wiring("omp");
			expect(omp.keepResident).toBe(true);
			expect(omp.maxResident).toBe(6);
			expect(omp.hostPressure?.()).toEqual({ sessionFull: true, memoryLow: true });
		});

		test("agy stops resting children by default and feels memory only (its children are not omp sessions)", () => {
			const agy = wiring("agy");
			expect(agy.keepResident).toBe(false);
			expect(agy.ompIdentity).toBeUndefined();
			expect(agy.hostPressure?.()).toEqual({ sessionFull: false, memoryLow: true });
		});

		test("an explicit idleKeepResident wins over the agent default", () => {
			expect(wiring("agy", true).keepResident).toBe(true);
			expect(wiring("omp", false).keepResident).toBe(false);
		});

		test("maxResident releases longest-rested due children above the cap even without host pressure", async () => {
			const { sweepIdleMailboxes } = await import("../src/core/idle-keep");
			const stopped: string[] = [];
			const boxes = [1, 2, 3, 4, 5, 6].map((n) => {
				const id = chat(n);
				return [
					id,
					{
						sweepIdle: async () => false,
						idleCandidate: () => n * 1000,
						stopForPressure: async () => {
							stopped.push(id);
							return true;
						},
					},
				] as const;
			});
			const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact });
			const count = await sweepIdleMailboxes(boxes, { keepResident: true, maxResident: 4 }, log);
			expect(count).toBe(2);
			expect(stopped).toEqual([chat(1), chat(2)]);
		});
	});
});
