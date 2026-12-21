import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callDaemon } from "../src/daemon/ipc";
import { buildSnapshot, type DashboardSnapshot, type SnapshotDeps, type TurnInfo } from "../src/dashboard/snapshot";
import { createSnapshotCache, SNAPSHOT_TTL_MS } from "../src/dashboard/snapshot-cache";
import { conversationFromRecords } from "../src/dashboard/thread-conversation";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { SWEEP_HEARTBEAT_FILE } from "../src/ops/heartbeat";
import { OFFSITE_STAMP_FILE } from "../src/ops/offsite";
import type { StatusReport } from "../src/ops/status";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { openSeeded } from "./helpers/dashboard-db";
import { useDashboardServers } from "./helpers/dashboard-server";
import { FakeClock } from "./helpers/fake-clock";
import { writeStampAt } from "./helpers/gates-ledger";
import { emptyStatus } from "./helpers/status-report";
import { within } from "./helpers/within";

describe("dashboard", () => {
	const NOW = Date.parse("2026-11-04T00:00:00Z");
	const INBOUND_BODY = "INBOUND-BODY-must-not-leak";
	const DELIVERY_BODY = "DELIVERY-BODY-must-not-leak";
	const REPLY_TEXT = "REPLY-TEXT-must-not-leak";
	const XSS_TITLE = "<script>alert(1)</script>";
	const API_ENDPOINTS = [
		"healthz",
		"api/snapshot",
		"api/turn/:id/trace",
		"api/job/trace",
		"api/thread/conversation",
		"api/thread/live",
		"api/thread/live/events",
		"api/monitor/detail",
		"api/diff",
	];

	let home: TestHome;
	let dbPath: string;
	let clock: FakeClock;
	const start = useDashboardServers();
	const serve = async (snapshot: () => Promise<DashboardSnapshot>, allowedHosts?: string[]): Promise<string> =>
		start({ ...(allowedHosts === undefined ? {} : { allowedHosts }), snapshot }).base;

	/** A bot database with one row of everything the page shows, written through raw SQL after the schema exists. */
	function seedDatabase(): void {
		const db = openSeeded(dbPath, NOW);
		const hour = 3_600_000;
		db.run(
			"INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('discord/dm/200000000000000001', 1, '/s', ?)",
			[NOW],
		);
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref, last_event_at)
		 VALUES ('m1', 'discord/dm/200000000000000001', 1, ?, 'dispatched', ?, ?, '200000000000000001:700000000000000001', ?), ('m2', 'discord/dm/200000000000000001', 1, ?, 'pending', ?, NULL, NULL, NULL),
		        ('m3', 'discord/dm/200000000000000001', 1, ?, 'answered', ?, ?, NULL, NULL)`,
			// Every turn of the board's threads shows an 80-char masked request line; the rest of its body stays out.
			[
				`first request ${"가".repeat(80)} ${INBOUND_BODY}`,
				NOW - hour,
				NOW - hour,
				NOW - 60_000,
				"second request",
				NOW - 1_000,
				`answered request ${"나".repeat(80)} ${INBOUND_BODY}`,
				NOW - 2 * hour,
				NOW,
			],
		);
		db.run(
			`INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at)
		 VALUES ('discord/dm/200000000000000001', 'op1', 0, '200000000000000001:700000000000000001', ?, 'inflight', ?, ?)`,
			[DELIVERY_BODY, NOW, NOW],
		);
		db.run(
			`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key, reply_text)
		 VALUES ('ap1', '300000000000000001', '700000000000000001', 'push to main', 'pending', ?, ?, 'discord/dm/200000000000000001', ?)`,
			[NOW - 1_000, NOW + hour, REPLY_TEXT],
		);
		db.run(
			`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, created_at, updated_at)
		 VALUES ('lane-a', 'open lane', '300000000000000001:700000000000000002', 'lane/a', '/srv/a', '/s/a', 'working', ?, ?),
		        ('lane-b', 'closed lane', '300000000000000001:700000000000000003', 'lane/b', '/srv/b', '/s/b', 'closed', ?, ?)`,
			[NOW, NOW, NOW, NOW],
		);
		db.run(
			`INSERT INTO monitors (id, name, trigger_json, instruction, cursor_at, created_at, updated_at)
		 VALUES ('mon1', 'nightly', ?, '야간 점검을 한다. SECRET-INSTRUCTION', ?, ?, ?)`,
			[JSON.stringify({ kind: "at", at: "2026-11-05T00:00:00.000Z" }), NOW, NOW, NOW],
		);
		db.run(
			`INSERT INTO monitor_events (monitor_id, slot_at, stage, payload, answer, created_at, updated_at)
		 VALUES ('mon1', ?, 'delivered', 'SECRET-PAYLOAD', 'SECRET-ANSWER', ?, ?)`,
			[NOW - hour, NOW - hour, NOW - hour],
		);
		db.run(
			`INSERT INTO monitor_incidents (monitor_id, signature, status, first_at, last_at, alerted_at)
		 VALUES ('mon1', 'sig', 'alerted', ?, ?, ?)`,
			[NOW, NOW, NOW],
		);
		db.run(
			`INSERT INTO alert_incidents (scope, signature, status, count, first_at, last_at, alerted_at)
		 VALUES ('daemon', 'turn_failed', 'alerted', 3, ?, ?, ?)`,
			[NOW - hour, NOW, NOW],
		);
		db.close();
	}

	/** Git answers a short hash; the dashboard runs nothing else. */
	const gitRunner: ProcessRunner = async (cmd): Promise<RunProcessResult> => ({
		code: 0,
		stdout: cmd[0] === "git" ? "abc1234\n" : "",
		timedOut: false,
	});

	const STATUS: StatusReport = emptyStatus({
		ompVersion: "omp 9.9.9",
		origins: [
			{ originKey: "discord/dm/200000000000000001", epoch: 1, ompPid: 42, busy: true },
			{ originKey: "discord/ch/300000000000000001", epoch: 1, ompPid: null, busy: false },
		],
		ledger: { pending: 0, inflight: 1, confirmed: 5, ambiguous: 0, expired: 0 },
		inbound: { pending: 1, dispatched: 1, answered: 1, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 1, next: null },
	});

	function deps(overrides: Partial<SnapshotDeps> = {}): SnapshotDeps & { ipcCalls: number } {
		const result = {
			ipcCalls: 0,
			homeDir: home.dir,
			repoDir: "/srv/jabbu",
			timezone: "Asia/Seoul",
			config: { ompExecutable: home.config.ompExecutable },
			now: clock.now,
			async callDaemon() {
				result.ipcCalls += 1;
				return { ok: true, status: STATUS };
			},
			run: gitRunner,
			ompVersion: async () => "omp-stub 0.0.0",
			...overrides,
		};
		return result;
	}

	beforeEach(() => {
		home = makeHome("jabbu-dash-");
		dbPath = join(home.dir, "jabbu.db");
		clock = new FakeClock(NOW);
		seedDatabase();
	});
	afterEach(() => home.remove());

	describe("dashboard snapshot", () => {
		test("AC-3: no daemon socket → running false, daemon/turns filled from the database", async () => {
			const snapshot = await buildSnapshot(
				deps({ callDaemon: (path, request, timeoutMs) => callDaemon(path, request, timeoutMs) }),
			);
			if (!snapshot.daemon.ok) throw new Error(snapshot.daemon.error);
			expect(snapshot.daemon.running).toBe(false);
			expect(snapshot.daemon.ompVersion).toBe("omp-stub 0.0.0");
			expect(snapshot.daemon.ledger.inflight).toBe(1);
			expect(snapshot.daemon.inbound).toMatchObject({ pending: 1, dispatched: 1, answered: 1 });
			expect(snapshot.daemon.commit).toBe("abc1234");
			if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
			expect(snapshot.turns.items.map((turn) => [turn.state, turn.ageMs, turn.silentMs])).toEqual([
				["dispatched", 3_600_000, 60_000],
				["pending", 1_000, null],
			]);
		});

		test.each([
			["slack", "slack/dm/D1", "D1:2.000", "slack/ch/C1/t/1.000", "C1:1.000", "C1"],
			[
				"teams",
				"teams/dm/t0123456789abcdef",
				"t0123456789abcdef:a2",
				"teams/ch/t0123456789abcdef/t/a1",
				"t0123456789abcdef:a1",
				"t0123456789abcdef",
			],
		])(
			"AC-3: leftover %s/ rows (a removed channel) in inbound, deliveries, origins and approvals do not break the snapshot and show as plain text",
			async (name, dm, dmThread, thread, threadRef, channel) => {
				const db = new Database(dbPath, { strict: true });
				for (const origin of [dm, thread]) {
					db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, '/s', ?)", [
						origin,
						NOW,
					]);
				}
				for (const [origin, ref, state] of [
					[dm, dmThread, "pending"],
					[thread, threadRef, "dispatched"],
				] as const) {
					db.run(
						`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref)
				 VALUES (?, ?, 1, ?, ?, ?, ?)`,
						[ref, origin, `old ${name} ${origin}`, state, NOW - 500, ref],
					);
					db.run(
						`INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at)
				 VALUES (?, ?, 0, ?, 'old answer', 'confirmed', ?, ?)`,
						[origin, `${name}-op-${ref}`, ref, NOW, NOW],
					);
				}
				db.run(
					`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
			 VALUES (?, ?, '1.000', 'old approval', 'pending', ?, ?, ?)`,
					[`ap-${name}`, channel, NOW - 1_000, NOW + 3_600_000, thread],
				);
				db.close();

				const snapshot = await buildSnapshot(deps());
				for (const section of [snapshot.daemon, snapshot.turns, snapshot.approvals]) {
					expect(section.ok).toBe(true);
				}
				const turns = turnsOf(snapshot);
				const removedTurns = [...turns.values()].filter((turn) => turn.originKey.startsWith(`${name}/`));
				expect(removedTurns.map((turn) => turn.originKey).sort()).toEqual([dm, thread].sort());
				expect(removedTurns.map((turn) => turn.preview).sort()).toEqual(
					[`old ${name} ${dm}`, `old ${name} ${thread}`].sort(),
				);
			},
		);

		test("AC-4: inflight deliveries and dispatched inbound keep their state after a snapshot", async () => {
			const states = () => {
				const db = new Database(dbPath, { readonly: true });
				try {
					return {
						deliveries: db.query("SELECT delivery_id, state, redelivered FROM deliveries ORDER BY 1").all(),
						inbound: db.query("SELECT inbound_id, state FROM inbound ORDER BY 1").all(),
					};
				} finally {
					db.close();
				}
			};
			const before = states();
			expect(before.deliveries).toEqual([{ delivery_id: 1, state: "inflight", redelivered: 0 }]);
			await buildSnapshot(deps({ callDaemon: async () => Promise.reject(new Error("no daemon")) }));
			expect(states()).toEqual(before);
		});

		test("AC-7: message bodies past the request line, approval replies, monitor payloads and instruction tails never reach the JSON", async () => {
			const json = JSON.stringify(await buildSnapshot(deps()));
			for (const secret of [
				INBOUND_BODY,
				DELIVERY_BODY,
				REPLY_TEXT,
				"SECRET-PAYLOAD",
				"SECRET-ANSWER",
				"SECRET-INSTRUCTION",
			]) {
				expect(json).not.toContain(secret);
			}
			const snapshot = JSON.parse(json) as DashboardSnapshot;
			expect(snapshot.approvals.ok && snapshot.approvals.items[0]?.summary).toBe("push to main");
			// Of the instruction only its first sentence: the rest is read through api/monitor/detail.
			expect(snapshot.monitors.ok && snapshot.monitors.items[0]).toEqual({
				id: "mon1",
				name: "nightly",
				kind: "at",
				schedule: "한 번 · 11-05 09:00",
				cron: null,
				summary: "야간 점검을 한다.",
				destination: "오너 DM",
				copyTo: null,
				model: null,
				thinking: null,
				deliver: "turn",
				overlap: "queue",
				files: [],
				nextFireAt: "2026-11-05T09:00:00+09:00",
				lastStage: "delivered",
				lastAt: "2026-11-04T08:00:00+09:00",
				openIncidents: 1,
				recent: [{ stage: "delivered", manual: false, at: "2026-11-04T08:00:00+09:00" }],
				lastRun: {
					stage: "delivered",
					at: "2026-11-04T08:00:00+09:00",
					slotAt: "2026-11-04T08:00:00+09:00",
					durationMs: 0,
					attempts: 0,
					manual: false,
				},
				scheduledRun: true,
				originKey: "monitor/mon1",
				running: false,
				failStreak: 0,
				stats: { days: 30, delivered: 1, quiet: 0, failed: 0, skipped: 0, medianMs: 0 },
			});
			expect(snapshot.lanes.ok && snapshot.lanes.items.map((lane) => lane.name)).toEqual(["lane-a"]);
			expect(snapshot.alerts.ok && snapshot.alerts.items).toEqual([
				{
					scope: "daemon",
					signature: "turn_failed",
					count: 3,
					lastAt: "2026-11-04T09:00:00+09:00",
					incidentId: 1,
					firstAt: "2026-11-04T08:00:00+09:00",
					status: "alerted",
				},
			]);
		});

		test("AC-9: within 10 s one IPC; after 10 s it is asked again", async () => {
			const d = deps();
			const snapshot = createSnapshotCache(() => buildSnapshot(d), clock.now);
			const [a, b] = await Promise.all([snapshot(), snapshot()]);
			expect(a).toBe(b);
			expect(d.ipcCalls).toBe(1);
			clock.t += 9_999;
			await snapshot();
			expect(d.ipcCalls).toBe(1);
			clock.t += 1;
			await snapshot();
			expect(d.ipcCalls).toBe(2);
		});
	});

	const LONG_TAIL = "TAIL-MUST-NOT-SHOW";
	const MASKED_BODY = "첫 줄\n둘째 줄   xoxb-TEST-0 sk-TESTKEY123 [첨부: /home/x/media/inbound/a.png (image/png)] 끝";

	/** Open turns of every kind next to the seeded ones (ids 4..12, in this order). */
	function seedTurns(): void {
		const db = new Database(dbPath, { strict: true });
		for (const origin of ["discord/ch/300000000000000009", "monitor/mon1", "discord/dm/200000000000000002"]) {
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, '/s', ?)", [origin, NOW]);
		}
		const add = (id: string, origin: string, text: string, state: string, thread: string | null) =>
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref)
			 VALUES (?, ?, 1, ?, ?, ?, ?)`,
				[id, origin, text, state, NOW - 500, thread],
			);
		add(
			"slash:300000000000000009:aa",
			"discord/ch/300000000000000009",
			"/new-jabbu",
			"pending",
			"300000000000000009:-",
		); // 4
		add(
			"300000000000000009:700000000000000002",
			"discord/ch/300000000000000009",
			"/new-jabbu",
			"pending",
			"300000000000000009:700000000000000002",
		); // 5
		add("monitor:mon1:1", "monitor/mon1", "SECRET-MONITOR-PROMPT", "dispatched", null); // 6
		add(
			"300000000000000009:700000000000000003",
			"discord/ch/300000000000000009",
			"  [자동 후속] apply 결과 ok. 영수증을 읽고 보고",
			"pending",
			"300000000000000009:700000000000000003",
		); // 7
		add(
			"300000000000000009:700000000000000004",
			"discord/ch/300000000000000009",
			"/followup-jabbu 이어서  해 줘",
			"pending",
			"300000000000000009:700000000000000004",
		); // 8
		add(
			"200000000000000002:700000000000000005",
			"discord/dm/200000000000000002",
			MASKED_BODY,
			"pending",
			"200000000000000002:-",
		); // 9
		add(
			"200000000000000002:700000000000000006",
			"discord/dm/200000000000000002",
			`${"A".repeat(100)}${LONG_TAIL}`,
			"pending",
			"200000000000000002:700000000000000006",
		); // 10
		db.close();
	}

	const turnsOf = (snapshot: DashboardSnapshot): Map<number, TurnInfo> => {
		if (!snapshot.turns.ok) throw new Error(`turns section failed: ${snapshot.turns.error}`);
		return new Map(snapshot.turns.items.map((turn) => [turn.inboundId, turn]));
	};
	const withStatus = (status: Partial<StatusReport>): Partial<SnapshotDeps> => ({
		callDaemon: async () => ({ ok: true, status: { ...STATUS, ...status } }),
	});
	const DRAIN = { drain: { turns: 2, hostTools: 0, approvals: 0 } };
	const FROZEN = { frozen: { since: "2026-11-04T00:00:00.000Z", reason: "maintenance", by: "cli" } };

	describe("dashboard turn context", () => {
		beforeEach(seedTurns);

		test("AC-1: every turn row carries kind·preview·waitReason·blocksRestart·topLevel next to the old fields", async () => {
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
			expect(snapshot.turns.items).toHaveLength(9);
			for (const turn of snapshot.turns.items) {
				for (const key of [
					"inboundId",
					"originKey",
					"threadRef",
					"state",
					"createdAt",
					"ageMs",
					"silentMs",
					"stalled",
					"kind",
					"preview",
					"waitReason",
					"blocksRestart",
					"topLevel",
				]) {
					expect(Object.hasOwn(turn, key)).toBe(true);
				}
			}
			expect(turnsOf(snapshot).get(1)).toMatchObject({
				inboundId: 1,
				originKey: "discord/dm/200000000000000001",
				threadRef: "200000000000000001:700000000000000001",
				state: "dispatched",
				createdAt: "2026-11-04T08:00:00+09:00",
				ageMs: 3_600_000,
				silentMs: 60_000,
			});
		});

		test("AC-2: slash and /command rows are commands, monitor rows have no preview, [자동 후속] is auto", async () => {
			const turns = turnsOf(await buildSnapshot(deps()));
			const pick = (id: number) => [turns.get(id)?.kind, turns.get(id)?.preview];
			expect(pick(4)).toEqual(["command", "!new"]);
			expect(pick(5)).toEqual(["command", "!new"]);
			expect(pick(6)).toEqual(["monitor", null]);
			expect(turns.get(7)?.kind).toBe("auto");
			expect(turns.get(7)?.preview).toBe("[자동 후속] apply 결과 ok. 영수증을 읽고 보고");
			expect(pick(8)).toEqual(["command", "!followup 이어서 해 줘"]);
			expect(pick(2)).toEqual(["message", "second request"]);
			expect(turns.get(9)?.kind).toBe("message");
			expect([turns.get(4)?.slash, turns.get(5)?.slash]).toEqual([true, false]);
			expect([turns.get(4)?.topLevel, turns.get(5)?.topLevel, turns.get(9)?.topLevel, turns.get(6)?.topLevel]).toEqual([
				true,
				false,
				true,
				false,
			]);
		});

		test("AC-3: the preview is masked, one line, attachments folded, 80 chars at most", async () => {
			const snapshot = await buildSnapshot(deps());
			const turns = turnsOf(snapshot);
			expect(turns.get(9)?.preview).toBe("첫 줄 둘째 줄 [REDACTED] [REDACTED] [첨부] 끝");
			const long = turns.get(10)?.preview ?? "";
			expect([...long]).toHaveLength(80);
			expect(long).toBe(`${"A".repeat(79)}…`);
			expect([...(turns.get(1)?.preview ?? "")]).toHaveLength(80);
			const json = JSON.stringify(snapshot);
			for (const leak of ["xoxb-TEST-0", "sk-TESTKEY123", LONG_TAIL, "/home/x/media", "SECRET-MONITOR-PROMPT"]) {
				expect(json).not.toContain(leak);
			}
		});

		test("AC-4: waitReason follows drain > freeze > followup > behind > queued; drain marks the running turns", async () => {
			const reasons = (turns: Map<number, TurnInfo>) =>
				[...turns.values()].map((turn) => [turn.inboundId, turn.waitReason, turn.blocksRestart]);
			expect(reasons(turnsOf(await buildSnapshot(deps())))).toEqual([
				[1, null, false],
				[2, "behind", false],
				[4, "queued", false],
				[5, "queued", false],
				[6, null, false],
				[7, "queued", false],
				[8, "followup", false],
				[9, "queued", false],
				[10, "queued", false],
			]);
			const frozen = turnsOf(await buildSnapshot(deps(withStatus(FROZEN))));
			expect([...frozen.values()].filter((t) => t.state === "pending").every((t) => t.waitReason === "frozen")).toBe(
				true,
			);
			expect(reasons(turnsOf(await buildSnapshot(deps(withStatus({ ...DRAIN, ...FROZEN })))))).toEqual([
				[1, null, true],
				[2, "restart", false],
				[4, "restart", false],
				[5, "restart", false],
				[6, null, true],
				[7, "restart", false],
				[8, "restart", false],
				[9, "restart", false],
				[10, "restart", false],
			]);
		});

		test("AC-4: a drain known only from the sweep heartbeat counts too", async () => {
			writeFileSync(join(home.dir, SWEEP_HEARTBEAT_FILE), `ts=${new Date(NOW).toISOString()} loop_ms=1 draining=1\n`);
			const turns = turnsOf(await buildSnapshot(deps()));
			expect([turns.get(2)?.waitReason, turns.get(1)?.blocksRestart]).toEqual(["restart", true]);
		});

		test("a sweep heartbeat stamped far in the future reads as no heartbeat", async () => {
			writeFileSync(
				join(home.dir, SWEEP_HEARTBEAT_FILE),
				`ts=${new Date(NOW + 2 * 60 * 60_000).toISOString()} loop_ms=1\n`,
			);
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.daemon.ok).toBe(true);
			if (snapshot.daemon.ok) expect(snapshot.daemon.heartbeat).toBeUndefined();
		});

		test("a sweep heartbeat a few minutes in the future still counts", async () => {
			writeFileSync(join(home.dir, SWEEP_HEARTBEAT_FILE), `ts=${new Date(NOW + 5 * 60_000).toISOString()} loop_ms=1\n`);
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.daemon.ok).toBe(true);
			if (snapshot.daemon.ok) expect(snapshot.daemon.heartbeat).toBeDefined();
		});

		test("a backup stamp far in the future reads as no backup, and the card agrees with the gate (r52 F2)", async () => {
			writeStampAt(home.dir, new Date(NOW + 2 * 60 * 60_000));
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.backup.ok).toBe(true);
			if (snapshot.backup.ok) expect(snapshot.backup.local).toBeUndefined();
			const gates = snapshot.gates.ok ? snapshot.gates.items : [];
			expect(gates.find((gate) => gate.name === "backup_age")).toMatchObject({ state: "open", detail: "ts_in_future" });
		});

		test("a backup stamp a few minutes in the future still counts (r52 F2)", async () => {
			writeStampAt(home.dir, new Date(NOW + 5 * 60_000));
			const snapshot = await buildSnapshot(deps());
			expect(snapshot.backup.ok).toBe(true);
			if (snapshot.backup.ok) {
				expect(snapshot.backup.local).toBeDefined();
				expect(snapshot.backup.local?.ageMs).toBe(-5 * 60_000);
			}
		});

		test("an offsite stamp far in the future reads as no offsite stamp (r52 F2)", async () => {
			mkdirSync(join(home.dir, "backups"), { recursive: true });
			writeFileSync(
				join(home.dir, "backups", OFFSITE_STAMP_FILE),
				`ts=${new Date(NOW + 2 * 60 * 60_000).toISOString()}\n`,
			);
			const withOffsite = deps();
			withOffsite.config = { ...withOffsite.config, offsite: { ssh: "remote-alias", remoteDir: "/srv/backups" } };
			const snapshot = await buildSnapshot(withOffsite);
			expect(snapshot.backup.ok).toBe(true);
			if (snapshot.backup.ok) expect(snapshot.backup.offsite).toBeUndefined();
			const gates = snapshot.gates.ok ? snapshot.gates.items : [];
			expect(gates.find((gate) => gate.name === "offsite_age")).toMatchObject({
				state: "open",
				detail: "ts_in_future",
			});
		});

		test("AC-5: a failed daemon section still serves 200 and judges turns without drain or freeze", async () => {
			const failing = deps({
				callDaemon: async () => Promise.reject(new Error("no daemon")),
				ompVersion: async () => Promise.reject(new Error("omp missing")),
			});
			const response = await fetch(`${await serve(() => buildSnapshot(failing))}/api/snapshot`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as DashboardSnapshot;
			expect(body.daemon.ok).toBe(false);
			expect(body.turns.ok).toBe(true);
			const turns = turnsOf(body);
			expect([
				turns.get(1)?.blocksRestart,
				turns.get(2)?.waitReason,
				turns.get(8)?.waitReason,
				turns.get(9)?.waitReason,
			]).toEqual([false, "behind", "followup", "queued"]);
		});

		test("AC-6: thread cards carry the first request, kind, wait reason and the drain facts in the snapshot", async () => {
			const draining = await buildSnapshot(deps(withStatus(DRAIN)));
			const turns = turnsOf(draining);
			expect([turns.get(4)?.kind, turns.get(4)?.preview, turns.get(4)?.waitReason]).toEqual([
				"command",
				"!new",
				"restart",
			]);
			expect([turns.get(9)?.kind, turns.get(9)?.preview]).toEqual([
				"message",
				"첫 줄 둘째 줄 [REDACTED] [REDACTED] [첨부] 끝",
			]);
			expect([turns.get(6)?.kind, turns.get(6)?.blocksRestart]).toEqual(["monitor", true]);
			expect([turns.get(1)?.blocksRestart, turns.get(8)?.waitReason]).toEqual([true, "restart"]);
			expect(draining.daemon.ok && draining.daemon.drain).toEqual({ turns: 2, hostTools: 0, approvals: 0 });

			const calm = turnsOf(await buildSnapshot(deps()));
			expect([...calm.values()].some((turn) => turn.waitReason === "restart" || turn.blocksRestart)).toBe(false);
			expect([calm.get(2)?.waitReason, calm.get(8)?.waitReason, calm.get(9)?.waitReason]).toEqual([
				"behind",
				"followup",
				"queued",
			]);
			const frozen = turnsOf(await buildSnapshot(deps(withStatus(FROZEN))));
			expect(frozen.get(9)?.waitReason).toBe("frozen");
		});
	});

	describe("dashboard server", () => {
		test("AC-2: other methods are 405, unknown paths 404; HEAD and prefixed paths are served", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			const post = await fetch(`${base}/api/snapshot`, { method: "POST" });
			expect(post.status).toBe(405);
			expect(post.headers.get("allow")).toBe("GET, HEAD");
			expect((await fetch(`${base}/nope`)).status).toBe(404);
			expect((await fetch(`${base}/api/snapshot`, { method: "HEAD" })).status).toBe(200);
			expect(await (await fetch(`${base}/jabbu/healthz`)).text()).toBe("ok");
			const prefixed = await fetch(`${base}/jabbu/`);
			expect([prefixed.status, prefixed.headers.get("content-type")]).toEqual([200, "application/json; charset=utf-8"]);
			expect(await prefixed.json()).toEqual({ ok: true, mode: "api", endpoints: API_ENDPOINTS });
		});

		test("GET and HEAD / answer the JSON index with the common headers; retired UI paths are 404; the index is not heard", async () => {
			const heard: string[] = [];
			const base = start({
				snapshot: () => buildSnapshot(deps()),
				onRequest: (kind, detail) => heard.push(detail === undefined ? kind : `${kind} view=${detail}`),
			}).base;
			const head = (response: Response): unknown[] => [
				response.status,
				response.headers.get("content-type"),
				response.headers.get("cache-control"),
				response.headers.get("x-content-type-options"),
				response.headers.get("referrer-policy"),
			];
			const expected = [200, "application/json; charset=utf-8", "no-store", "nosniff", "no-referrer"];
			for (const path of ["/", "/?view=turns"]) {
				const get = await fetch(`${base}${path}`);
				expect([path, ...head(get)]).toEqual([path, ...expected]);
				expect(await get.json()).toEqual({ ok: true, mode: "api", endpoints: API_ENDPOINTS });
			}
			const headReply = await fetch(`${base}/`, { method: "HEAD" });
			expect(head(headReply)).toEqual(expected);
			expect(await headReply.text()).toBe("");
			expect(heard).toEqual([]);
			await (await fetch(`${base}/api/snapshot?view=turns`)).arrayBuffer();
			expect(heard).toEqual(["snapshot view=turns"]);
			for (const path of ["/favicon.ico", "/manifest.webmanifest", "/icons/icon-192.png", "/app-deadbeef.js"]) {
				const response = await fetch(`${base}${path}`);
				expect([path, response.status]).toEqual([path, 404]);
			}
		});

		test("the retired /tern/omp route is 404 and the index does not list it", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			const response = await fetch(`${base}/tern/omp?v=1&pane=0&session=%2Fx%2Fs.jsonl`);
			expect(response.status).toBe(404);
			await response.arrayBuffer();
			const index = (await (await fetch(`${base}/`)).json()) as { endpoints: string[] };
			expect(index.endpoints).not.toContain("tern/omp");
		});

		test("conversation text parts carry no cards key even when the reply holds a card fence", () => {
			const cardSpec = JSON.stringify({
				root: "c",
				elements: {
					c: { type: "Card", props: { title: "요약" }, children: ["f"] },
					f: { type: "Fields", props: {}, children: ["a"] },
					a: { type: "Field", props: { label: "성공", value: "12" }, children: [] },
				},
			});
			const reply = `before\n\`\`\`card\n${cardSpec}\n\`\`\`\nafter`;
			const page = conversationFromRecords(
				[
					{
						type: "message",
						id: "u1",
						timestamp: "2026-11-04T00:00:00Z",
						message: { role: "user", content: [{ type: "text", text: "q" }] },
					},
					{
						type: "message",
						id: "a1",
						timestamp: "2026-11-04T00:00:01Z",
						message: { role: "assistant", content: [{ type: "text", text: reply }] },
					},
				],
				true,
			);
			const parts = page.turns.flatMap((turn) => turn.parts);
			expect(parts.some((part) => part.kind === "text" && part.text.includes("```card"))).toBe(true);
			for (const part of parts) expect("cards" in part).toBe(false);
		});

		// `fetch` cannot set `Host`; Bun.connect sends the raw request line and headers we want.
		async function raw(
			base: string,
			path: string,
			headers: Record<string, string>,
		): Promise<{ status: number; text: string }> {
			const port = Number(new URL(base).port);
			const head = Object.entries(headers)
				.map(([k, v]) => `${k}: ${v}\r\n`)
				.join("");
			let text = "";
			const done = Promise.withResolvers<void>();
			const socket = await Bun.connect({
				hostname: "127.0.0.1",
				port,
				socket: {
					open(s) {
						s.write(`GET ${path} HTTP/1.1\r\n${head}Connection: close\r\n\r\n`);
					},
					data(_s, chunk) {
						text += chunk.toString();
					},
					close() {
						done.resolve();
					},
				},
			});
			await done.promise;
			socket.end();
			return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1]), text };
		}

		test("Host check: loopback names pass, any other Host is 421 (DNS rebinding)", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			for (const host of ["127.0.0.1", "localhost", "[::1]", `127.0.0.1:${new URL(base).port}`, "LOCALHOST:7331"]) {
				expect((await raw(base, "/api/snapshot", { Host: host })).status).toBe(200);
			}
			for (const host of [
				"evil.example",
				`evil.example:${new URL(base).port}`,
				"127.0.0.1.evil.example",
				"localhost.evil.example",
				"[::1",
				"",
			]) {
				const answer = await raw(base, "/api/snapshot", { Host: host });
				expect(answer.status).toBe(421);
				expect(answer.text).not.toContain("tasks");
			}
			expect((await raw(base, "/healthz", { Host: "evil.example" })).status).toBe(421);
		});

		test("Host check: allowedHosts adds a tunnel's public name, case-insensitively, and nothing else", async () => {
			const base = await serve(() => buildSnapshot(deps()), ["Jabbu.Example.com"]);
			expect((await raw(base, "/api/snapshot", { Host: "jabbu.example.com" })).status).toBe(200);
			expect((await raw(base, "/api/snapshot", { Host: "JABBU.example.com:443" })).status).toBe(200);
			expect((await raw(base, "/api/snapshot", { Host: "other.example.com" })).status).toBe(421);
			expect((await raw(base, "/api/snapshot", { Host: "jabbu.example.com.evil.example" })).status).toBe(421);
		});

		test("Sec-Fetch-Site: a cross-site script request is 403, a cross-site link click and same-origin reads pass", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			const host = "127.0.0.1";
			expect(
				(await raw(base, "/api/snapshot", { Host: host, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors" }))
					.status,
			).toBe(403);
			expect((await raw(base, "/api/snapshot", { Host: host, "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
			expect(
				(await raw(base, "/", { Host: host, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" })).status,
			).toBe(200);
			expect(
				(await raw(base, "/api/snapshot", { Host: host, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors" }))
					.status,
			).toBe(200);
		});

		test("AC-7: a <script> request title travels as plain JSON data under nosniff", async () => {
			const db = new Database(dbPath, { strict: true });
			db.run(
				"INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES ('discord/dm/200000000000000003', 1, '/s', ?)",
				[NOW],
			);
			db.run(
				`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref)
			 VALUES ('xss1', 'discord/dm/200000000000000003', 1, ?, 'dispatched', ?, ?, '200000000000000003:700000000000000009')`,
				[XSS_TITLE, NOW - 1_000, NOW - 1_000],
			);
			db.close();
			const snapshot = await buildSnapshot(deps());
			const base = await serve(async () => snapshot);
			const response = await fetch(`${base}/api/snapshot`);
			expect(response.headers.get("content-type")).toStartWith("application/json");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			const body = (await response.json()) as DashboardSnapshot;
			if (!body.turns.ok) throw new Error(body.turns.error);
			expect(body.turns.items.map((turn) => turn.preview)).toContain(XSS_TITLE);
		});

		test("the JSON index is / and a one-segment prefix only; api·healthz-prefixed or deeper slash paths are 404", async () => {
			const base = await serve(() => buildSnapshot(deps()));
			for (const path of ["/", "/dash/"]) {
				const response = await fetch(`${base}${path}`);
				expect([path, response.status, response.headers.get("content-type")]).toEqual([
					path,
					200,
					"application/json; charset=utf-8",
				]);
				expect(await response.json()).toEqual({ ok: true, mode: "api", endpoints: API_ENDPOINTS });
			}
			for (const path of ["/api/", "/api/board/", "/healthz/", "/a/b/"]) {
				const response = await fetch(`${base}${path}`);
				expect([path, response.status]).toEqual([path, 404]);
			}
			const snapshot = await fetch(`${base}/dash/api/snapshot`);
			expect([snapshot.status, snapshot.headers.get("content-type")]).toEqual([200, "application/json; charset=utf-8"]);
			expect(await (await fetch(`${base}/dash/healthz`)).text()).toBe("ok");
		});
	});

	const MINUTE = 60_000;

	/** Two dispatched turns past the starvation limit (one on a live approval) and one 9 minutes quiet. */
	function seedStalls(): { silentEvent: number; quiet: number; approved: number } {
		const db = new Database(dbPath, { strict: true });
		for (const origin of [
			"discord/ch/300000000000000007",
			"discord/ch/300000000000000008",
			"discord/ch/300000000000000006",
		]) {
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, '/s', ?)", [origin, NOW]);
		}
		const add = (id: string, origin: string, dispatchedAt: number, lastEventAt: number | null): number =>
			Number(
				db.run(
					`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref, last_event_at)
				 VALUES (?, ?, 1, 'work', 'dispatched', ?, ?, ?, ?)`,
					[
						id,
						origin,
						dispatchedAt - MINUTE,
						dispatchedAt,
						`${origin.slice(origin.lastIndexOf("/") + 1)}:${id}`,
						lastEventAt,
					],
				).lastInsertRowid,
			);
		const ids = {
			silentEvent: add("700000000000000007", "discord/ch/300000000000000007", NOW - 11 * MINUTE, null),
			quiet: add("700000000000000008", "discord/ch/300000000000000008", NOW - 20 * MINUTE, NOW - 9 * MINUTE),
			approved: add("700000000000000006", "discord/ch/300000000000000006", NOW - 11 * MINUTE, null),
		};
		db.run(
			`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
		 VALUES ('ap6', '300000000000000006', '700000000000000061', 'deploy', 'pending', ?, ?, 'discord/ch/300000000000000006')`,
			[NOW - MINUTE, NOW + 60 * MINUTE],
		);
		db.close();
		return ids;
	}

	describe("dashboard review fixes", () => {
		test("a build past buildTimeoutMs rejects; a later call while it still runs shares it, and pending clears only after it settles (r48 W-F4)", async () => {
			const good = await buildSnapshot(deps());
			let builds = 0;
			let resolveFirst: (snapshot: DashboardSnapshot) => void = () => undefined;
			const firstBuild = new Promise<DashboardSnapshot>((resolve) => {
				resolveFirst = resolve;
			});
			const cache = createSnapshotCache(
				() => {
					builds += 1;
					return builds === 1 ? firstBuild : Promise.resolve(good);
				},
				clock.now,
				SNAPSHOT_TTL_MS,
				50,
			);
			const outcome = (promise: Promise<DashboardSnapshot>) =>
				promise.then(
					() => "resolved",
					(error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
				);
			expect(await within(outcome(cache()), 2_000, "the hung build")).toStartWith("rejected:");
			expect(await within(outcome(cache()), 2_000, "the shared build")).toStartWith("rejected:");
			expect(builds).toBe(1);
			resolveFirst(good);
			expect(await within(cache(), 2_000, "the settled build")).toBe(good);
			expect(builds).toBe(1);
		});

		test("a failed build is remembered for the TTL: reads inside it get the same rejection, and only after it may one rebuild start (r67 F6)", async () => {
			const good = await buildSnapshot(deps());
			let builds = 0;
			const cache = createSnapshotCache(
				() => {
					builds += 1;
					if (builds === 1) return Promise.reject(new Error("boom"));
					return Promise.resolve(good);
				},
				clock.now,
				SNAPSHOT_TTL_MS,
				50,
			);
			await expect(within(cache(), 2_000, "the failed build")).rejects.toThrow("boom");
			// Inside the TTL the failure is remembered, not rebuilt: the same rejection, no new build.
			await expect(within(cache(), 2_000, "the remembered failure")).rejects.toThrow("boom");
			expect(builds).toBe(1);
			// After the TTL one rebuild is allowed, and a success clears the remembered failure.
			clock.advance(SNAPSHOT_TTL_MS + 1);
			expect(await within(cache(), 2_000, "the retry build")).toBe(good);
			expect(builds).toBe(2);
		});

		test("stalled follows inbound_starved: COALESCE(last_event_at, dispatched_at) past 10 min, not on a live approval", async () => {
			const ids = seedStalls();
			const turns = turnsOf(await buildSnapshot(deps()));
			expect(turns.get(ids.silentEvent)).toMatchObject({ stalled: true, silentMs: 11 * MINUTE });
			expect(turns.get(ids.quiet)).toMatchObject({ stalled: false, silentMs: 9 * MINUTE });
			expect(turns.get(ids.approved)).toMatchObject({ stalled: false, silentMs: 11 * MINUTE });
			// A pending turn has no silence yet.
			expect([...turns.values()].filter((turn) => turn.state === "pending").map((turn) => turn.silentMs)).toEqual([
				null,
			]);

			const db = new Database(dbPath, { strict: true });
			db.run(
				`INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key)
			 VALUES ('ap7', '300000000000000007', '700000000000000071', 'push', 'pending', ?, ?, 'discord/ch/300000000000000007')`,
				[NOW - MINUTE, NOW + 60 * MINUTE],
			);
			db.close();
			expect(turnsOf(await buildSnapshot(deps())).get(ids.silentEvent)?.stalled).toBe(false);

			const expire = new Database(dbPath, { strict: true });
			expire.run("UPDATE approvals SET expires_at = ? WHERE approval_id = 'ap7'", [NOW - 1]);
			expire.close();
			expect(turnsOf(await buildSnapshot(deps())).get(ids.silentEvent)?.stalled).toBe(true);
		});

		test("only the stalled thread's turn is stalled in the snapshot", async () => {
			const ids = seedStalls();
			const snapshot = await buildSnapshot(deps());
			if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
			const stalled = snapshot.turns.items.filter((turn) => turn.stalled);
			expect(stalled.map((turn) => [turn.inboundId, turn.originKey])).toEqual([
				[ids.silentEvent, "discord/ch/300000000000000007"],
			]);
		});
	});
});
