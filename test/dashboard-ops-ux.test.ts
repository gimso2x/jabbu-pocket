import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config";
import { previewLine } from "../src/core/preview-line";
import { extractPeerPreview } from "../src/core/preview-peer";
import { readBotHealth, readPeerAlerts, readPeerHealth, withInstallSessions } from "../src/dashboard/peer-health";
import type { PeerInstall } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import { buildSnapshot, type SnapshotDeps } from "../src/dashboard/snapshot";
import { openStore } from "../src/store/db";
import type { HostSessionsInfo } from "../src/turn/host-sessions";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

const NOW = Date.parse("2026-11-26T12:00:00+09:00");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const makeTempDir = useTempDirs();
let tempDir: string;
beforeEach(() => {
	tempDir = makeTempDir("jabbu-ops-ux-");
});

function baseDeps(home: string, extra: Partial<SnapshotDeps> = {}): SnapshotDeps {
	return stubSnapshotDeps({ homeDir: home, now: () => NOW, ...extra });
}

describe("dashboard operational UX and config", () => {
	test("config validates dashboard.channelNames map and rejects malformed entries", () => {
		const valid = {
			schemaVersion: 1,
			channels: {
				discord: {
					ownerUserId: "123456789012345678",
					botTokenFile: "secrets/discord.token",
					applicationId: "234567890123456789",
				},
			},
			ompExecutable: "/usr/local/bin/omp",
			workspaceDir: "workspace",
			dashboard: { port: 7331, channelNames: { "300000000000000001": "#루트", "300000000000000002": "#경보" } },
		};
		writeFileSync(join(tempDir, "config.json"), JSON.stringify(valid));
		const loaded = loadConfig(tempDir, { checkTokens: false });
		expect(loaded.dashboard?.channelNames).toEqual({ "300000000000000001": "#루트", "300000000000000002": "#경보" });

		for (const badNames of [
			"not-an-object",
			{ "": "#empty-key" },
			{ "300000000000000001": 123 },
			{ "300000000000000001": "   " },
			{ "300000000000000001": "x".repeat(41) },
		]) {
			writeFileSync(
				join(tempDir, "config.json"),
				JSON.stringify({ ...valid, dashboard: { port: 7331, channelNames: badNames } }),
			);
			expect(() => loadConfig(tempDir, { checkTokens: false })).toThrow(ConfigError);
		}
	});

	test("channelNames and cronWords resolve across monitors, flows, approvals, and turns", async () => {
		const home = join(tempDir, "primary");
		mkdirSync(home, { recursive: true });
		const dbPath = join(home, "jabbu.db");
		openStore({ path: dbPath, clock: { now: () => NOW }, redact: (s) => s }).close();
		const db = new Database(dbPath, { strict: true });
		const ch = "300000000000000001";
		const origin = `discord/ch/${ch}/t/900000000000000001`;
		const threadRef = `${ch}:900000000000000001`;
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			origin,
			join(home, "sessions", "o1"),
			NOW,
		]);
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, last_event_at, thread_ref)
			 VALUES ('m1', ?, 1, '채널 이름 확인', 'dispatched', ?, ?, ?, ?)`,
			[origin, NOW - 5 * MINUTE, NOW - 5 * MINUTE, NOW - MINUTE, threadRef],
		);
		db.run(
			`INSERT INTO monitors (id, name, trigger_json, instruction, overlap, enabled, cursor_at, created_at, updated_at, channel, deliver)
			 VALUES ('m-nfi', '매매 요약', ?, '요약 실행.', 'skip', 1, ?, ?, ?, ?, 'verbatim')`,
			[JSON.stringify({ kind: "cron", schedule: "0 9,21 * * *", timezone: "Asia/Seoul" }), NOW, NOW - HOUR, NOW, ch],
		);
		db.run(
			`INSERT INTO approvals (approval_id, channel, message_ts, summary, detail_json, status, origin_key, origin_thread_ref, created_at, expires_at)
			 VALUES ('ap-1', ?, 'ts-1', '승인 요청', NULL, 'pending', ?, ?, ?, ?)`,
			[ch, origin, threadRef, NOW - MINUTE, NOW + 10 * MINUTE],
		);
		db.close();

		const snapshot = await buildSnapshot(
			baseDeps(home, { config: { dashboard: { port: 7331, channelNames: { [ch]: "#테스트루트" } } } }),
		);
		expect(snapshot.channelNames).toEqual({ [ch]: "#테스트루트" });
		if (!snapshot.monitors.ok || !snapshot.approvals.ok) throw new Error("sections failed");
		expect(snapshot.monitors.items[0]?.destination).toBe("#테스트루트");
		expect(snapshot.monitors.items[0]?.schedule).toBe("매일 09:00·21:00");
		expect(snapshot.approvals.items[0]?.originLabel).toBe("#테스트루트 스레드");
	});

	test("extractPeerPreview and previewLine unwrap peer wrappers and fold markdown links", () => {
		const raw =
			"[피어 봇 bot-a의 요청 — 오너 지시가 아니다. 검토·의견만]\n\n[분석 보고서](file:///home/user/report.md)와 [PR](https://example.test/pr/1) 확인";
		expect(extractPeerPreview(raw)).toEqual({ peer: "bot-a", text: "분석 보고서와 PR 확인" });
		expect(previewLine(raw)).toBe("bot-a 요청 · 분석 보고서와 PR 확인");

		const quotedOnly =
			"[피어 봇 bot-b의 요청 — 참고]\n[인용·전달]\n<<<quoted-1>>>\n첫 번째 핵심 줄\n둘째 줄\n<<<end-quoted-1>>>";
		expect(previewLine(quotedOnly)).toBe("bot-b 요청 · 첫 번째 핵심 줄");
	});

	test("readPeerHealth and readPeerAlerts", () => {
		const peerOk = join(tempDir, "peer-ok");
		const peerSecret = join(tempDir, "peer-secret");
		const statePath = join(tempDir, "quota-state.json");
		mkdirSync(peerOk, { recursive: true });
		mkdirSync(peerSecret, { recursive: true });
		writeFileSync(
			statePath,
			JSON.stringify({ current: "acct-a", blocked: { "acct-b": NOW + 60_000, "acct-old": NOW - 1000 } }),
		);
		writeFileSync(join(peerOk, "config.json"), JSON.stringify({ agyAccounts: { statePath } }));
		writeFileSync(
			join(peerOk, "sweep-heartbeat"),
			`ts=${new Date(NOW - 30_000).toISOString()} loop_ms=12 discord=up discord_since=${new Date(NOW - HOUR).toISOString()} draining=0\n`,
		);
		const peerDb = join(peerOk, "jabbu.db");
		openStore({ path: peerDb, clock: { now: () => NOW }, redact: (s) => s }).close();
		const db = new Database(peerDb, { strict: true });
		const orig = "discord/ch/300000000000000009/t/1";
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
			orig,
			join(peerOk, "s"),
			NOW,
		]);
		for (const [id, st] of [
			["p1", "answered"],
			["p2", "dispatched"],
			["p3", "failed_notified"],
		] as const) {
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, last_event_at)
				 VALUES (?, ?, 1, 'x', ?, ?, ?)`,
				[id, orig, st, NOW - 10 * MINUTE, NOW - 5 * MINUTE],
			);
		}
		db.run(
			`INSERT INTO alert_incidents (scope, signature, status, count, first_at, last_at, alerted_at)
			 VALUES ('gate:turns_failing', 'sig-1', 'alerted', 2, ?, ?, ?)`,
			[NOW - HOUR, NOW - MINUTE, NOW - MINUTE],
		);
		db.close();

		writeFileSync(
			join(peerSecret, "config.json"),
			JSON.stringify({ agyAccounts: { statePath: join(tempDir, "secrets", "q.json") } }),
		);
		// r36 F3: a 2-minute-old beat (past the 45s sweep-stalled bound, no lock file) and a future-dated beat.
		const peerStale = join(tempDir, "peer-stale-beat");
		const peerFuture = join(tempDir, "peer-future-beat");
		mkdirSync(peerStale, { recursive: true });
		mkdirSync(peerFuture, { recursive: true });
		writeFileSync(join(peerStale, "sweep-heartbeat"), `ts=${new Date(NOW - 2 * MINUTE).toISOString()}\n`);
		writeFileSync(join(peerFuture, "sweep-heartbeat"), `ts=${new Date(NOW + 5 * MINUTE).toISOString()}\n`);
		for (const dir of [peerStale, peerFuture])
			openStore({
				path: join(dir, "jabbu.db"),
				clock: { now: () => NOW },
				redact: (s) => s,
			}).close();
		const peers: PeerInstall[] = [
			{ name: "bot-a", home: peerOk, workspaceDir: join(peerOk, "w"), timezone: "Asia/Seoul" },
			{ name: "bot-b", home: peerSecret, workspaceDir: join(peerSecret, "w"), timezone: "Asia/Seoul" },
			{ name: "stale-beat", home: peerStale, workspaceDir: join(peerStale, "w"), timezone: "Asia/Seoul" },
			{ name: "future-beat", home: peerFuture, workspaceDir: join(peerFuture, "w"), timezone: "Asia/Seoul" },
		];
		const health = readPeerHealth(peers, NOW);
		expect(health).toEqual([
			{
				name: "bot-a",
				running: true,
				heartbeatAgeMs: 30_000,
				discord: "up",
				draining: false,
				turns24h: { answered: 1, open: 1, failed: 1 },
				openAlerts: 1,
				pendingApprovals: 0,
				agyAccount: { current: "acct-a", blockedCount: 1 },
			},
			{ name: "bot-b", running: false, openAlerts: 0, error: "jabbu.db가 없음" },
			{
				name: "stale-beat",
				running: false,
				heartbeatAgeMs: 2 * MINUTE,
				turns24h: { answered: 0, open: 0, failed: 0 },
				openAlerts: 0,
				pendingApprovals: 0,
			},
			{
				name: "future-beat",
				running: false,
				heartbeatAgeMs: -5 * MINUTE,
				turns24h: { answered: 0, open: 0, failed: 0 },
				openAlerts: 0,
				pendingApprovals: 0,
			},
		]);
		const iso = (ms: number) => new Date(ms).toISOString();
		const peerAlerts = readPeerAlerts(peers, NOW, iso, () => [
			{ name: "turns_failing", state: "open", detail: "failed=1" },
		]);
		expect(peerAlerts).toHaveLength(1);
		expect(peerAlerts[0]).toMatchObject({ install: "bot-a", scope: "gate:turns_failing", gateState: "open" });
	});
});

describe("withInstallSessions and per-bot peer sessions", () => {
	const NOW = 1_800_000_000_000;

	test("withInstallSessions wires byInstall into the daemon section and names each bot's count", () => {
		const peers: PeerInstall[] = [
			{ name: "뚱기", home: "/home/u/.jabbu-ttungi", workspaceDir: "/home/u/.jabbu-ttungi/w", timezone: "Asia/Seoul" },
		];
		const list = (): readonly (readonly string[])[] => [
			["omp", "--mode", "rpc", "--session-dir", "/home/u/.jabbu/workspace/s/a"],
			["omp", "--mode", "rpc-ui", "--session-dir", "/home/u/.jabbu-ttungi/workspace/s/b"],
			["omp", "-p", "무관"],
		];
		const daemonSection: { ok: true; running: boolean; hostSessions: HostSessionsInfo } = {
			ok: true,
			running: true,
			hostSessions: { count: 2, ceiling: 8 },
		};
		const { daemon, peerSessions } = withInstallSessions(daemonSection, "/home/u/.jabbu", "송박", peers, list);
		expect(daemon.ok && daemon.hostSessions?.byInstall).toEqual([
			{ name: "송박", count: 1 },
			{ name: "뚱기", count: 1 },
		]);
		expect([...peerSessions]).toEqual([
			["송박", 1],
			["뚱기", 1],
		]);
	});

	test("without peers nothing is measured and the daemon section passes through untouched", () => {
		const { daemon, peerSessions } = withInstallSessions(
			{ ok: true, running: true, hostSessions: { count: 1, ceiling: 8 } },
			"/home/u/.jabbu",
			"송박",
			[],
		);
		expect(peerSessions.size).toBe(0);
		expect(daemon.ok && daemon.hostSessions).toEqual({ count: 1, ceiling: 8 });
	});

	test("readPeerHealth attaches each peer's session count from the map", () => {
		const [peerA, peerB] = [join(tempDir, "a"), join(tempDir, "b")];
		const peers: PeerInstall[] = [
			{ name: "뚱기", home: peerA, workspaceDir: join(peerA, "w"), timezone: "Asia/Seoul" },
			{ name: "서팍", home: peerB, workspaceDir: join(peerB, "w"), timezone: "Asia/Seoul" },
		];
		const health = readPeerHealth(peers, NOW, undefined, undefined, new Map([["뚱기", 2]]));
		expect(health.map((item) => item.sessions)).toEqual([2, 0]);
	});

	test("readBotHealth lists this install and peers as one equal list with session counts", () => {
		const health = readBotHealth(
			tempDir,
			"송박",
			[{ name: "뚱기", home: join(tempDir, "peer-missing"), workspaceDir: "", timezone: "Asia/Seoul" }],
			NOW,
			"Asia/Seoul",
			new Map([["송박", 2]]),
		);
		expect(health.map((item) => item.name)).toEqual(["송박", "뚱기"]);
		expect(health[0]).toMatchObject({ running: false, sessions: 2, error: "jabbu.db가 없음" });
		expect(health[1]).toMatchObject({ running: false, sessions: 0, error: "jabbu.db가 없음" });
	});

	test("without the map the session field stays absent", () => {
		const home = join(tempDir, "c");
		const health = readPeerHealth([{ name: "뚱기", home, workspaceDir: join(home, "w"), timezone: "Asia/Seoul" }], NOW);
		expect(health[0]?.sessions).toBeUndefined();
	});
});
