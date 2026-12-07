// T-20261122-07: the host-wide omp RPC session ceiling — the /proc argv count
// takes direct and bun-spawned omp sessions (`--mode rpc`·`rpc-ui`) only, a start refuses at or above the ceiling,
// 0 turns the gate off, and an unreadable process table warns instead of refusing.

import { describe, expect, test } from "bun:test";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import {
	DEFAULT_HOST_SESSION_CEILING,
	ompRpcSessions,
	ompRpcSessionsByHome,
	type ProcCmdlineReader,
} from "../src/turn/host-sessions";
import { startCapacity } from "../src/turn/start-capacity";

/** A fake /proc: two real omp RPC sessions (one direct, one bun-spawned) and five that must not count. */
const HOST: readonly (readonly string[])[] = [
	["omp", "--mode", "rpc", "--no-title"], // direct omp RPC session
	["bun", "/home/me/.bun/bin/omp", "--mode", "rpc-ui", "--no-title"], // bun-spawned rpc-ui session
	["omp", "-p", "요약해 줘"], // a simple omp run, no rpc mode
	["agy", "--mode", "rpc"], // another program with the same flag
	["bun", "src/daemon/run.ts"], // the bot's own daemon
	["sh", "-c", "omp --mode rpc"], // a shell whose one argv word is the whole command text
	["systemd", "--user"], // unrelated
];
const hostList: ProcCmdlineReader = () => HOST;

describe("ompRpcSessions", () => {
	test("counts direct and bun-spawned omp rpc·rpc-ui sessions and nothing else", () => {
		expect(ompRpcSessions(hostList)).toBe(2);
	});

	test("a process table that cannot be listed reads as unknown", () => {
		expect(ompRpcSessions(() => undefined)).toBeUndefined();
	});
});

describe("ompRpcSessionsByHome", () => {
	const installs = [
		{ name: "송박", home: "/home/u/.jabbu" },
		{ name: "뚱기", home: "/home/u/.jabbu-ttungi" },
	];
	const list: ProcCmdlineReader = () => [
		["omp", "--mode", "rpc", "--session-dir", "/home/u/.jabbu/workspace/sessions/x/e1"],
		["bun", "/home/u/.bun/bin/omp", "--mode", "rpc-ui", "--session-dir", "/home/u/.jabbu-ttungi/workspace/s/y"],
		["omp", "--mode", "rpc", "--session-dir=/home/u/.jabbu-ttungi/workspace/s/z"],
		["omp", "-p", "요약", "--session-dir", "/home/u/.jabbu/workspace/s/w"], // no rpc mode: not a session
		["omp", "--mode", "rpc", "--session-dir", "/home/other/s/e"], // under no install home
		["omp", "--mode", "rpc", "--session-dir", "/home/u2/s/e"], // not a path-component prefix
		["omp", "--mode", "rpc"], // no --session-dir
	];

	test("counts each install's omp rpc sessions by --session-dir under its home", () => {
		expect(ompRpcSessionsByHome(installs, list)).toEqual([
			{ name: "송박", count: 1 },
			{ name: "뚱기", count: 2 },
		]);
	});

	test("a nested home keeps the longest matching home", () => {
		const nested = [
			{ name: "송박", home: "/home/u" },
			{ name: "뚱기", home: "/home/u/.jabbu-ttungi" },
		];
		const sessions: ProcCmdlineReader = () => [
			["omp", "--mode", "rpc", "--session-dir", "/home/u/.jabbu-ttungi/s/e"], // under both: 뚱기 wins
			["omp", "--mode", "rpc", "--session-dir", "/home/u/workspace/s/e"], // 송박 only
		];
		expect(ompRpcSessionsByHome(nested, sessions)).toEqual([
			{ name: "송박", count: 1 },
			{ name: "뚱기", count: 1 },
		]);
	});

	test("an unreadable process table counts nobody", () => {
		expect(ompRpcSessionsByHome(installs, () => undefined)).toEqual([
			{ name: "송박", count: 0 },
			{ name: "뚱기", count: 0 },
		]);
	});
});

describe("startCapacity session ceiling", () => {
	test("a session count at the ceiling refuses with the measured reason", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 2, list: hostList });
		expect([...capacity.refusals]).toEqual(["호스트 omp 세션 2개 (상한 2)"]);
		expect(capacity.warning).toBeUndefined();
	});

	test("a count under the ceiling passes", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 3, list: hostList });
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBeUndefined();
	});

	test("without a gate list the host reader's process list is counted; the idle host has no sessions", () => {
		const busy = { ...IDLE_HOST_LOAD, procCmdlines: hostList };
		expect([...startCapacity(busy, [], { ceiling: 2 }).refusals]).toEqual(["호스트 omp 세션 2개 (상한 2)"]);
		expect([...startCapacity(IDLE_HOST_LOAD, [], { ceiling: 1 }).refusals]).toEqual([]);
		expect([...startCapacity(busy, [], { ceiling: 2, list: () => [] }).refusals]).toEqual([]);
	});

	test("a ceiling of 0 turns the gate off", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 0, list: hostList });
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBeUndefined();
	});

	test("an unreadable process table refuses nothing and only warns", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 2, list: () => undefined });
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBe("주의: 호스트 omp 세션 수를 읽지 못했습니다 — 세션 상한 검사를 건너뜁니다");
	});

	test("the skipped session check joins the busy-load warning lines", () => {
		const capacity = startCapacity(
			{
				loadavg: () => [9, 9, 5],
				cpuCount: () => 4,
				meminfo: () => "MemTotal:       1000 kB\nMemAvailable:   500 kB\n",
				cgroup: () => undefined,
			},
			undefined,
			{ ceiling: 2, list: () => undefined },
		);
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBe(
			"주의: 호스트 부하 높음 (load15 5.0, 코어 4) — 시작은 계속합니다\n" +
				"주의: 호스트 omp 세션 수를 읽지 못했습니다 — 세션 상한 검사를 건너뜁니다",
		);
	});

	test("the ceiling is off by default at 8", () => {
		expect(DEFAULT_HOST_SESSION_CEILING).toBe(8);
	});
});
