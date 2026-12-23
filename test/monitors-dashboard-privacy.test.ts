import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LiveTurn } from "../src/core/live-turn";
import { previewLine } from "../src/core/preview-line";
import { lookupOriginSession, readThreadLive, resolvePeerOrigin } from "../src/dashboard/agy-conversation";
import { clearCostLedgerCache, updateCostLedger } from "../src/dashboard/cost-ledger";
import { clearHostChecksCache, readHostChecks } from "../src/dashboard/host-checks";
import { readMonitorDetail } from "../src/dashboard/monitor-detail";
import type { PeerInstall } from "../src/dashboard/peers";
import { closeReadDbs } from "../src/dashboard/read-db";
import { buildSnapshot, type DashboardSnapshot } from "../src/dashboard/snapshot";
import { clearUsageLimitsCache, readUsageLimits } from "../src/dashboard/usage-limits";
import { MonitorLedger, type MonitorSql } from "../src/monitors/ledger";
import { readStatusFromDb, summarizeMonitorRows } from "../src/ops/status";
import { openSeeded } from "./helpers/dashboard-db";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { emptyStatus } from "./helpers/status-report";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(() => {
	closeReadDbs();
	clearHostChecksCache();
	clearUsageLimitsCache();
	clearCostLedgerCache();
});

const tempDir = useTempDirs();
const NOW = Date.parse("2026-11-05T16:00:00Z");
const MINUTE = 60_000;
/** A bot token shape `redact` masks, put together here so no token literal sits in the file. */
const TOKEN = ["xox", "b-", "1234567890-abcdefABCDEF"].join("");
const EMAIL = "someone@example.com";
const PHONE = "010-0000-0000";
const PII = `${EMAIL} ${PHONE}`;
const THREAD_REF = "200000000000000001:700000000000000001";
const ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";
/** Discord-id and epoch shapes that must survive masking. */
const IDS = "id 300000000000000001 at 1712345678.123456";

let home: string;

function seedHome(dir: string): void {
	const db = openSeeded(join(dir, "jabbu.db"), NOW);
	const insert = (table: string, row: Record<string, string | number | null>): void => {
		const keys = Object.keys(row);
		db.run(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => "?")})`, Object.values(row));
	};
	insert("monitors", {
		id: "mon1",
		name: `점검 ${TOKEN} ${PII}`,
		trigger_json: JSON.stringify({ kind: "cron", schedule: "0 9 * * *", timezone: "Asia/Seoul" }),
		instruction: `${PII} 에게 알린다. ${IDS}`,
		last_check_error: `${"x".repeat(100)} ${EMAIL} 실패`,
		last_check_error_at: NOW,
		check_error_streak: 1,
		cursor_at: NOW,
		created_at: NOW,
		updated_at: NOW,
	});
	insert("monitor_events", {
		monitor_id: "mon1",
		slot_at: NOW - MINUTE,
		stage: "failed",
		error: `${"e".repeat(145)} ${EMAIL} 실패`,
		created_at: NOW - MINUTE,
		updated_at: NOW,
	});
	for (const [index, origin] of [ORIGIN, "monitor/mon1", "jabbu/work/lane1"].entries()) {
		insert("origins", { origin_key: origin, epoch: 1, session_dir: join(dir, "s", String(index)), updated_at: NOW });
		insert("inbound", {
			platform_message_id: `m${index}`,
			origin_key: origin,
			epoch: 1,
			// The address straddles the 80-char preview cut.
			text_ref: `${"가".repeat(68)} ${EMAIL} 확인`,
			state: "dispatched",
			created_at: NOW - MINUTE,
			dispatched_at: NOW - MINUTE,
			thread_ref: THREAD_REF,
		});
	}
	insert("lanes", {
		name: "lane1",
		title: `작업 ${PII}`,
		thread_ref: "1:2",
		origin_key: "jabbu/work/lane1",
		cwd: "/srv/repo",
		session_dir: join(dir, "sessions", "lane1", "e1"),
		status: "working",
		created_at: NOW,
		updated_at: NOW,
	});
	insert("approvals", {
		approval_id: "a1",
		channel: "c",
		message_ts: "1",
		summary: `승인 ${PII} ${IDS}`,
		created_at: NOW,
		expires_at: NOW + MINUTE,
		detail_json: JSON.stringify({ action: PII, why: PII, impact: PII, rollback: PII }),
		origin_thread_ref: THREAD_REF,
	});
	insert("auto_choices", { question: `질문 ${PII}`, chosen: `답 ${PII}`, created_at: NOW });
	insert("followups", {
		origin: ORIGIN,
		thread_ref: THREAD_REF,
		label: `라벨 ${PII}`,
		note: `${"나".repeat(68)} ${EMAIL}`,
		armed_at: NOW,
		set_at: NOW,
		due_at: NOW + MINUTE,
		expires_at: NOW + 2 * MINUTE,
		close_on_peer: 0,
	});
	insert("alert_incidents", {
		scope: "turns:x",
		signature: `오류 ${PII}`,
		first_at: NOW,
		last_at: NOW,
		alerted_at: NOW,
	});
	db.close();

	mkdirSync(join(dir, "jobs"), { recursive: true });
	const progress = join(dir, "progress.log");
	writeFileSync(progress, `줄 ${PII} ${IDS}\n`);
	writeFileSync(
		join(dir, "jobs", "job1.json"),
		JSON.stringify({
			state: "running",
			updatedAt: new Date(NOW).toISOString(),
			title: `${"다".repeat(108)} ${EMAIL}`,
			unit: PHONE,
			detail: `${PII} ${IDS}`,
			thread: THREAD_REF,
			log: "/srv/log/300000000000000001.log",
			progress,
		}),
	);
}

beforeEach(() => {
	home = tempDir("jabbu-privacy-");
	seedHome(home);
});

function snapshot(): Promise<DashboardSnapshot> {
	return buildSnapshot(
		stubSnapshotDeps({
			homeDir: home,
			userHome: home,
			now: () => NOW,
			config: { dashboard: { port: 7331, opsStatus: { command: ["ops-status"] } } },
			peers: [
				{
					name: "peer1",
					home: join(home, "none"),
					workspaceDir: home,
					timezone: "Asia/Seoul",
					configError: `설정 ${PII}`,
				},
			],
			callDaemon: async (_socket, request) => {
				const op = typeof request === "object" && request !== null && "op" in request ? request.op : undefined;
				if (op !== "status") throw new Error("no daemon");
				return {
					ok: true,
					status: emptyStatus({
						frozen: { by: "cli", since: new Date(NOW).toISOString(), reason: `동결 ${PII}` },
						openGates: [{ name: "g", detail: `게이트 ${PII}` }],
						monitors: { count: 1, next: { name: `다음 ${PII}`, at: new Date(NOW).toISOString() } },
					}),
				};
			},
			run: async (command) =>
				command[0] === "ops-status"
					? {
							code: 0,
							timedOut: false,
							stdout: JSON.stringify({
								hosts: [
									{
										host: "h",
										label: `호스트 ${PII}`,
										online: true,
										checks: [{ id: "c", label: PII, detail: PII, severity: "alert", state: "fail" }],
									},
								],
							}),
						}
					: { code: 1, stdout: "", timedOut: false },
			collectGates: () => [{ name: "disk", state: "open", detail: `게이트 ${PII} ${IDS}` }],
		}),
	);
}

function ok<T extends { ok: boolean }>(section: T | undefined): Extract<T, { ok: true }> {
	if (section?.ok !== true) throw new Error(`section failed: ${JSON.stringify(section)}`);
	return section as Extract<T, { ok: true }>;
}

describe("monitors-dashboard-privacy: ssh peers", () => {
	const peer = (ssh?: string): PeerInstall => ({
		name: "far",
		home,
		workspaceDir: home,
		timezone: "Asia/Seoul",
		...(ssh === undefined ? {} : { ssh }),
	});
	const roots = () => ({ workspaceDir: home, scriptsRoot: join(home, "scripts"), timezone: "Asia/Seoul" });

	test("an ssh peer's monitor, session and live view are refused without reading this host", async () => {
		const peers = [peer("far-host")];
		expect(readMonitorDetail(home, roots(), "far:mon1", peers)).toEqual({ ok: false, error: "unknown_monitor" });
		expect(resolvePeerOrigin(home, `far:${ORIGIN}`, peers)).toBeUndefined();
		expect(lookupOriginSession(home, `far:${ORIGIN}`, peers)).toEqual({ ok: false, error: "unknown_origin" });
		let asked = 0;
		const ask = async () => {
			asked++;
			return { ok: true, live: null };
		};
		expect(await readThreadLive(home, `far:${ORIGIN}`, ask, peers)).toBeNull();
		expect(asked).toBe(0);
	});

	test("a same-host peer is still read", () => {
		expect(readMonitorDetail(home, roots(), "far:mon1", [peer()]).ok).toBe(true);
		expect(lookupOriginSession(home, `far:${ORIGIN}`, [peer()]).ok).toBe(true);
	});
});

describe("monitors-dashboard-privacy: monitor names", () => {
	test("status and turn board show names masked while lookups keep the raw value", async () => {
		const db = new Database(join(home, "jabbu.db"), { readonly: true, strict: true });
		const raw = `점검 ${TOKEN} ${PII}`;
		const rows = db.query("SELECT * FROM monitors").all() as MonitorSql[];
		expect(summarizeMonitorRows(rows).next?.name).not.toContain(TOKEN);
		expect(new MonitorLedger(db, { clock: { now: () => NOW }, redact: (text) => text }).getMonitor(raw)?.id).toBe(
			"mon1",
		);
		db.close();
		expect(readStatusFromDb(join(home, "jabbu.db"), "v", "Asia/Seoul").monitors.next?.name).not.toContain(TOKEN);

		const snap = await snapshot();
		const thread = ok(snap.turns).threads.find((t) => t.originKey === "monitor/mon1");
		expect(thread?.title).toStartWith("점검 ");
		expect(thread?.title).not.toContain(TOKEN);
		expect(ok(snap.daemon).monitors.next?.name).not.toContain(TOKEN);
	});
});

describe("monitors-dashboard-privacy: personal data", () => {
	test("the snapshot masks addresses and numbers in free text and keeps ids", async () => {
		const snap = await snapshot();
		const sections = {
			daemon: snap.daemon,
			turns: snap.turns,
			lanes: snap.lanes,
			approvals: snap.approvals,
			autoChoices: snap.autoChoices,
			monitors: snap.monitors,
			alerts: snap.alerts,
			gates: snap.gates,
			jobs: snap.jobs,
			hostChecks: snap.hostChecks,
		};
		for (const [name, section] of Object.entries(sections)) {
			ok(section);
			const json = JSON.stringify(section);
			expect({ name, leaked: json.match(/someone|010-0000/)?.[0] ?? null }).toEqual({ name, leaked: null });
			expect({ name, masked: json.includes("[PII]") }).toEqual({ name, masked: true });
		}
		expect(ok(snap.approvals).items[0]?.originThreadRef).toBe(THREAD_REF);
		expect(ok(snap.approvals).items[0]?.summary).toContain(IDS);
		const job = ok(snap.jobs).items.find((item) => item.name === "job1");
		expect(job?.thread).toBe(THREAD_REF);
		expect(job?.log).toBe("/srv/log/300000000000000001.log");
		expect(job?.progressLines?.[0]).toContain(IDS);
	});

	test("monitor detail masks instruction and run errors", () => {
		const detail = readMonitorDetail(home, { workspaceDir: home, scriptsRoot: home, timezone: "Asia/Seoul" }, "mon1");
		if (!detail.ok) throw new Error(detail.error);
		expect(detail.instruction).toBe(`[PII] [PII] 에게 알린다. ${IDS}`);
		expect(detail.runs[0]?.error).not.toContain("someone");
	});

	test("a failed check or limit command's error text is masked", async () => {
		const run = async () => ({ code: 1, stdout: "", stderr: `login expired for ${PII}`, timedOut: false });
		const checks = await readHostChecks(["ops-status"], run, () => NOW);
		const limits = await readUsageLimits({ omp: [["omp", "usage"]], agy: ["agy"] }, run, () => NOW);
		if (!limits.ok) throw new Error(limits.error);
		const errors = [checks, ...limits.sources].map((source) => (source.ok ? "" : source.error));
		const masked = "종료 코드 1: login expired for [PII] [PII]";
		expect(errors).toEqual([masked, masked, masked]);
	});

	test("an account's error is masked before it is cut short, so no part of an address is left", async () => {
		const agyAccountsDir = tempDir("jabbu-agy-accounts-");
		writeFileSync(join(agyAccountsDir, "order"), "first\n");
		writeFileSync(join(agyAccountsDir, "first.token"), "TEST-agy-0");
		// Every cut position inside the address.
		for (let pad = 165; pad <= 190; pad += 1) {
			clearUsageLimitsCache();
			const stderr = `${"x".repeat(pad)} ${EMAIL}`;
			const run = async () => ({ code: 1, stdout: "", stderr, timedOut: false });
			const limits = await readUsageLimits({ agy: ["agy"], agyAccountsDir }, run, () => NOW);
			if (!limits.ok) throw new Error(limits.error);
			const account = limits.sources[0]?.accounts?.[0];
			expect(account).toMatchObject({ name: "first", ok: false });
			expect(JSON.stringify(limits)).toContain("xxx");
			expect(JSON.stringify(limits)).not.toContain("some");
		}
	});

	test("cost ledger titles are masked", async () => {
		const dir = join(home, "sessions", "chat", "e1");
		mkdirSync(dir, { recursive: true });
		const records = [
			{ type: "title", title: `제목 ${PII}` },
			{
				type: "message",
				timestamp: new Date(NOW).toISOString(),
				message: { role: "assistant", model: "m", usage: { cost: { total: 1 } } },
			},
		];
		writeFileSync(join(dir, "s.jsonl"), records.map((r) => `${JSON.stringify(r)}\n`).join(""));
		const { info } = await updateCostLedger(home, NOW, "Asia/Seoul");
		expect(info.top.map((t) => t.title)).toEqual(["제목 [PII] [PII]"]);
	});

	test("the live view is masked for the dashboard while LiveTurn and previewLine stay unmasked for chat", async () => {
		const turn = new LiveTurn({ now: () => NOW } as ConstructorParameters<typeof LiveTurn>[0], "m0");
		turn.feed({ type: "message_update", message: { content: [{ type: "text", text: PII }] } });
		turn.feed({ type: "tool_execution_start", toolCallId: "t", toolName: "bash", intent: PII });
		turn.feed({ type: "tool_execution_update", toolCallId: "t", partialResult: PII });
		const view = turn.view();
		expect(view?.text).toBe(PII);
		expect(previewLine(PII)).toBe(PII);

		const shown = await readThreadLive(home, ORIGIN, async () => ({ ok: true, live: view, running: true }));
		expect(shown?.text).toBe("[PII] [PII]");
		expect(shown?.running[0]?.summary).toBe("[PII] [PII]");
		expect(shown?.running[0]?.outputTail).toBe("[PII] [PII]");
	});
});
