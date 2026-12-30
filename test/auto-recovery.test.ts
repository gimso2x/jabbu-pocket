import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JabbuConfig, loadConfig } from "../src/config";
import { OriginMailbox } from "../src/core/mailbox";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import {
	proveToolFreeFailure,
	readLastAssistantEntry,
	readSessionEntriesSince,
	TOOL_FREE_OP_PREFIX,
} from "../src/core/tool-free-recovery";
import { composeTurnPrompt, type InboundRecord } from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { PENDING_ALERT_AFTER } from "../src/daemon/daemon-constants";
import { recoverDispatched } from "../src/daemon/recovery";
import { createLogger, type Logger } from "../src/log";
import type { OmpEntry, OmpFinal } from "../src/omp/driver";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { UsageResponse } from "../src/omp/usage-json";
import { FALLBACK_QUOTA_RELEASE_MS, writeQuotaLift } from "../src/ops/quota-gate";
import {
	parseResetAtMs,
	providerHeadroomStatus,
	QUOTA_RECOVERY_CURSOR,
	QuotaRecoveryTracker,
	RECOVERY_REPORT_MAX_AGE_MS,
	UNMETERED_QUOTA_HOLD_MS,
} from "../src/ops/quota-recovery";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { SendFaultDriver } from "./helpers/send-fault-driver";

const BASE_NOW = Date.parse("2026-11-27T01:00:00Z");

function writeJsonl(path: string, rows: readonly unknown[], brokenTail?: string): void {
	const lines = rows.map((row) => JSON.stringify(row));
	if (brokenTail !== undefined) lines.push(brokenTail);
	writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

class ControllableDriver extends FakeOmpDriver {
	readonly #prompts: Array<{ text: string; opRef: string }> = [];
	readonly #waiters: Array<(entry: { text: string; opRef: string }) => void> = [];
	readonly #forcedErrors = new Map<string, string>();

	override onFinal(listener: (final: OmpFinal) => void): () => void {
		return super.onFinal((final) => {
			const forced = this.#forcedErrors.get(final.opRef);
			if (forced !== undefined) {
				this.#forcedErrors.delete(final.opRef);
				listener({ opRef: final.opRef, status: "error", text: "", error: forced });
				return;
			}
			listener(final);
		});
	}

	override async prompt(text: string): Promise<string> {
		const opRef = await super.prompt(text);
		const entry = { text, opRef };
		this.#prompts.push(entry);
		for (const waiter of this.#waiters.splice(0)) waiter(entry);
		return opRef;
	}

	waitPrompt(substr: string): Promise<string> {
		const existing = this.#prompts.find((entry) => entry.text.includes(substr));
		if (existing !== undefined) return Promise.resolve(existing.opRef);
		return new Promise<string>((resolve) => {
			const onEntry = (entry: { text: string; opRef: string }) => {
				if (entry.text.includes(substr)) resolve(entry.opRef);
				else this.#waiters.push(onEntry);
			};
			this.#waiters.push(onEntry);
		});
	}

	async failPrompt(substr: string, error: string): Promise<void> {
		const opRef = await this.waitPrompt(substr);
		this.#forcedErrors.set(opRef, error);
		await this.abort();
	}

	async releasePrompt(substr: string): Promise<void> {
		await this.waitPrompt(substr);
		this.release();
	}
}

describe("tool-free session journal proof", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "jabbu-toolfree-unit-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test("proves error/aborted/errorMessage tool-free failures including wrapped prompts and model_change entries", () => {
		const file = join(tmpDir, "session.jsonl");
		const wrapped = composeTurnPrompt(["[맥락] 이전 요약"], "배포 상태를 확인해 줘");
		writeJsonl(file, [
			{ id: "e1", parentId: null, type: "session", version: 3 },
			{ id: "e2", parentId: "e1", type: "model_change", model: "anthropic/claude-opus-5-5" },
			{
				id: "e3",
				parentId: "e2",
				type: "message",
				message: { role: "user", content: [{ type: "text", text: wrapped }] },
			},
			{
				id: "e4",
				parentId: "e3",
				type: "message",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "429 usage limit exhausted. resets in 15m",
				},
			},
		]);

		const entries = readSessionEntriesSince(file, "e2");
		expect(entries).toBeDefined();
		const proof = proveToolFreeFailure(entries ?? [], "배포 상태를 확인해 줘");
		expect(proof).toEqual({
			reason: "429 usage limit exhausted. resets in 15m",
			failureKind: "provider_limit",
			assistantEntryId: "e4",
		});

		const abortedEntries: OmpEntry[] = [
			{ id: "u1", type: "message", message: { role: "user", content: "안녕" } },
			{ id: "s1", type: "thinking_level_change" },
			{ id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } },
		];
		expect(proveToolFreeFailure(abortedEntries, "안녕")).toEqual({
			reason: "aborted",
			failureKind: "unknown",
			assistantEntryId: "a1",
		});
	});

	test("rejects toolCall, tool_use, toolResult, bashExecution, completed stop, missing/empty tail, and torn JSONL", () => {
		const cases: Array<{ name: string; entries: OmpEntry[] }> = [
			{
				name: "toolUse stopReason",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{
						id: "a1",
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
							stopReason: "toolUse",
						},
					},
				],
			},
			{
				name: "tool_use block even with stopReason error",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{
						id: "a1",
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "tool_use", id: "c1", name: "bash" }],
							stopReason: "error",
							errorMessage: "429",
						} as OmpEntry["message"],
					},
				],
			},
			{
				name: "toolResult message",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{ id: "r1", type: "message", message: { role: "toolResult", content: [] } },
					{ id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
				],
			},
			{
				name: "non-whitelisted bashExecution entry",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{ id: "b1", type: "bashExecution" },
					{ id: "a1", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
				],
			},
			{
				name: "completed stop answer",
				entries: [
					{ id: "u1", type: "message", message: { role: "user", content: "run" } },
					{
						id: "a1",
						type: "message",
						message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
					},
				],
			},
			{
				name: "empty tail after user prompt",
				entries: [{ id: "u1", type: "message", message: { role: "user", content: "run" } }],
			},
			{
				name: "missing prompt",
				entries: [{ id: "u1", type: "message", message: { role: "user", content: "other" } }],
			},
		];
		for (const item of cases) {
			expect(proveToolFreeFailure(item.entries, "run")).toBeUndefined();
		}

		// Unknown since cursor or torn tail fails closed.
		const file = join(tmpDir, "torn.jsonl");
		writeJsonl(
			file,
			[
				{ id: "e1", type: "session" },
				{ id: "e2", type: "message", message: { role: "user", content: "run" } },
				{ id: "e3", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
			],
			'{"id":"e4","type":"mess',
		);
		expect(readSessionEntriesSince(file, "e1")).toBeUndefined();
		expect(readSessionEntriesSince(file, "missing-cursor")).toBeUndefined();
	});

	test("reads only the tail on a large file: damage before the cursor is sliced away, damage after it fails closed", () => {
		// ~110 bytes per filler line: 2000 lines push the file well past the 64 KiB first tail window.
		const filler = (i: number): { id: string; type: string } => ({ id: `fill-${i}`, type: "session" });
		const fillers = Array.from({ length: 2000 }, (_, i) => filler(i));
		const turn = [
			{ id: "e1", type: "session" },
			{ id: "e2", type: "message", message: { role: "user", content: "run" } },
			{ id: "e3", type: "message", message: { role: "assistant", content: [], stopReason: "error" } },
		];

		// Cursor near the tail, with a torn line far before it: the damage is sliced away.
		const nearTail = join(tmpDir, "near-tail.jsonl");
		writeJsonl(nearTail, [...fillers, ...turn], undefined);
		const nearTailTorn = join(tmpDir, "near-tail-torn-before.jsonl");
		writeFileSync(
			nearTailTorn,
			`${[...fillers.map((row) => JSON.stringify(row)), '{"id":"broken","type":"mess', ...turn.map((row) => JSON.stringify(row))].join("\n")}\n`,
		);
		const entries = readSessionEntriesSince(nearTailTorn, "e1");
		expect(entries?.map((entry) => entry.id)).toEqual(["e2", "e3"]);
		expect(proveToolFreeFailure(entries ?? [], "run")).toEqual({
			reason: "error",
			failureKind: "unknown",
			assistantEntryId: "e3",
		});

		// Cursor deep in the file, past the first 64 KiB window: growth still finds it.
		const deep = join(tmpDir, "deep.jsonl");
		writeJsonl(deep, [{ id: "e1", type: "session" }, ...fillers, ...turn.slice(1)]);
		const deepEntries = readSessionEntriesSince(deep, "e1");
		expect(deepEntries?.length).toBe(2002);
		expect(deepEntries?.at(-1)?.id).toBe("e3");
		expect(proveToolFreeFailure(deepEntries ?? [], "run")).toBeDefined();

		// A torn line after the cursor fails closed, even on a large file.
		const tornAfter = join(tmpDir, "torn-after.jsonl");
		writeJsonl(tornAfter, [...fillers, ...turn], '{"id":"e4","type":"mess');
		expect(readSessionEntriesSince(tornAfter, "e1")).toBeUndefined();

		// Missing cursor on a large file fails closed after the window grows to the whole file.
		expect(readSessionEntriesSince(nearTail, "missing-cursor")).toBeUndefined();

		// An empty cursor keeps the full read: all entries come back.
		const small = join(tmpDir, "small.jsonl");
		writeJsonl(small, turn);
		expect(readSessionEntriesSince(small, "")?.map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
		expect(readSessionEntriesSince(small)?.map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
	});
});

describe("QuotaRecoveryTracker and reset parsing", () => {
	/** Records a "429" on `tracker`; the origin defaults to discord/dm/1 and the time to BASE_NOW. */
	function quotaError(
		tracker: QuotaRecoveryTracker,
		hit: { provider: string; originKey?: string; resetAt?: number; now?: number },
	): ReturnType<QuotaRecoveryTracker["recordQuotaError"]> {
		return tracker.recordQuotaError({ originKey: "discord/dm/1", reason: "429", now: BASE_NOW, ...hit });
	}
	/** Read a minute after the holds below (all hit at BASE_NOW): fresh evidence for every evaluation up to BASE_NOW + 6m. */
	const FRESH = BASE_NOW + 60_000;
	/** Pure headroom checks: every report counts, whatever its age. */
	const anyReport = () => true;
	/** One provider report with a single 5h percent limit. */
	const percentReport = (provider: string, usedFraction: number, status?: "exhausted", fetchedAt: number = FRESH) => ({
		provider,
		fetchedAt,
		limits: [
			{ label: "5h", ...(status === undefined ? {} : { status }), amount: { unit: "percent" as const, usedFraction } },
		],
	});

	test("parses relative, ISO, and local reset timestamps", () => {
		expect(parseResetAtMs("3h51m29s 뒤", BASE_NOW, "Asia/Seoul")).toBe(BASE_NOW + (3 * 3600 + 51 * 60 + 29) * 1000);
		expect(parseResetAtMs("15m 뒤", BASE_NOW, "Asia/Seoul")).toBe(BASE_NOW + 15 * 60_000);
		expect(parseResetAtMs("2026-11-27T04:30:00Z", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T04:30:00Z"));
		// Asia/Seoul is UTC+9: 2026-11-27 12:00:00 KST == 2026-11-27 03:00:00Z
		expect(parseResetAtMs("2026-11-27 12:00:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T03:00:00Z"));
		// BASE_NOW is 10:00 KST; "14:00" resolves to today 14:00 KST (05:00Z); "09:00" rolls to tomorrow 09:00 KST
		expect(parseResetAtMs("14:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T05:00:00Z"));
		expect(parseResetAtMs("09:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-28T00:00:00Z"));

		// Out-of-range wall times are not reset times (Date.UTC would silently normalize them).
		// Impossible calendar dates must be rejected, not normalized by Date.UTC (2월 31일 → 3월 3일) (a292).
		const FEB_NOW = Date.UTC(2026, 1, 20);
		expect(parseResetAtMs("2026-02-31 10:00", FEB_NOW, "UTC")).toBeUndefined();
		expect(parseResetAtMs("2026-02-30 10:00", FEB_NOW, "UTC")).toBeUndefined();
		expect(parseResetAtMs("2026-02-29 10:00", FEB_NOW, "UTC")).toBeUndefined();
		expect(parseResetAtMs("2024-02-30 10:00", Date.UTC(2024, 1, 20), "UTC")).toBeUndefined();
		expect(parseResetAtMs("2026-02-28 10:00", FEB_NOW, "UTC")).toBe(Date.UTC(2026, 1, 28, 10));
		expect(parseResetAtMs("2024-02-29 10:00", Date.UTC(2024, 1, 20), "UTC")).toBe(Date.UTC(2024, 1, 29, 10));
		expect(parseResetAtMs("25:00", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("14:60", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("23:59:60", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("2026-11-27 25:00:00", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("2026-13-01 12:00:00", BASE_NOW, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("23:59", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-27T14:59:00Z"));
		expect(parseResetAtMs("9:00", BASE_NOW, "Asia/Seoul")).toBe(Date.parse("2026-11-28T00:00:00Z"));

		// Month names, 12-hour clock, explicit IANA zones, year rollover, and invalid shapes.
		const nov19 = Date.parse("2026-11-19T00:00:00Z");
		expect(parseResetAtMs("Nov 20, 12am (Asia/Tokyo)", nov19, "UTC")).toBe(Date.parse("2026-11-19T15:00:00Z"));
		expect(parseResetAtMs("Nov 20, 12pm (Asia/Tokyo)", nov19, "UTC")).toBe(Date.parse("2026-11-20T03:00:00Z"));
		expect(parseResetAtMs("Nov 20, 3pm (Asia/Tokyo)", nov19, "UTC")).toBe(Date.parse("2026-11-20T06:00:00Z"));
		expect(parseResetAtMs("Nov 20, 3:30am (UTC)", nov19, "Asia/Seoul")).toBe(Date.parse("2026-11-20T03:30:00Z"));
		expect(parseResetAtMs("Nov 20, 11:05am (UTC)", nov19, "Asia/Seoul")).toBe(Date.parse("2026-11-20T11:05:00Z"));
		expect(parseResetAtMs("Nov 20, 3pm (Not/AZone)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Nov 12, 3pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Dec 30, 3pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Nov 31, 3pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Nov 20, 25pm (Asia/Tokyo)", nov19, "Asia/Seoul")).toBeUndefined();
		expect(parseResetAtMs("Feb 29, 3pm (UTC)", Date.UTC(2026, 1, 20), "UTC")).toBeUndefined();
		expect(parseResetAtMs("Jan 2, 3pm (Asia/Tokyo)", Date.parse("2026-12-31T00:00:00Z"), "UTC")).toBe(
			Date.parse("2027-01-02T06:00:00Z"),
		);
		// Time-only 12h with explicit zone rolls over to the next day when already passed.
		expect(parseResetAtMs("5pm (Asia/Seoul)", Date.parse("2026-11-19T05:00:00Z"), "UTC")).toBe(
			Date.parse("2026-11-19T08:00:00Z"),
		);
		expect(parseResetAtMs("5pm (Asia/Seoul)", Date.parse("2026-11-19T09:00:00Z"), "UTC")).toBe(
			Date.parse("2026-11-20T08:00:00Z"),
		);
	});

	test("checks multi-account headroom and blocks premature release until actual headroom, lift, or fallback", () => {
		const multi: UsageResponse = {
			reports: [
				percentReport("anthropic", 0.99),
				percentReport("anthropic", 0.35),
				percentReport("zai", 0.1, "exhausted"),
			],
		};
		expect(providerHeadroomStatus(multi, "anthropic", 95, anyReport)).toBe("recovered");
		expect(providerHeadroomStatus(multi, "zai", 95, anyReport)).toBe("exhausted");
		expect(providerHeadroomStatus(multi, "openai-codex", 95, anyReport)).toBe("unmetered");

		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "anthropic", resetAt: BASE_NOW + 60_000 });
		// Even after resetAt passes, exhausted usage report MUST NOT release the hold.
		const stillExhausted: UsageResponse = { reports: [percentReport("anthropic", 0.99)] };
		expect(tracker.evaluateUsageRecovery(stillExhausted, 95, BASE_NOW + 120_000)).toEqual([]);
		expect(tracker.holdForProvider("anthropic", BASE_NOW + 120_000)).toBeDefined();

		// Round-trip serialization preserves hold across restarts.
		const restored = new QuotaRecoveryTracker();
		restored.restore(tracker.serialize());
		expect(restored.listHolds()).toEqual(tracker.listHolds());

		// Recovered headroom releases cleanly.
		expect(restored.evaluateUsageRecovery(multi, 95, BASE_NOW + 180_000)).toEqual([
			{ provider: "anthropic", origins: ["discord/dm/1"], reason: "headroom_recovered" },
		]);
		expect(restored.hasHolds).toBe(false);

		// Unmetered provider releases after UNMETERED_QUOTA_HOLD_MS.
		quotaError(restored, { provider: "custom", originKey: "discord/dm/2" });
		expect(restored.evaluateUsageRecovery(multi, 95, BASE_NOW + UNMETERED_QUOTA_HOLD_MS - 1)).toEqual([]);
		expect(restored.evaluateUsageRecovery(multi, 95, BASE_NOW + UNMETERED_QUOTA_HOLD_MS)).toEqual([
			{ provider: "custom", origins: ["discord/dm/2"], reason: "unmetered_elapsed" },
		]);
	});

	test("a wildcard hold needs headroom on every provider report, not just one", () => {
		const mixed: UsageResponse = {
			reports: [percentReport("zai", 0.1, "exhausted"), percentReport("anthropic", 0.35)],
		};
		// One healthy provider must not release a hold whose provider is unknown: the limited one may be the
		// exhausted report.
		expect(providerHeadroomStatus(mixed, "*", 95, anyReport)).toBe("exhausted");
		const allHealthy: UsageResponse = { reports: [percentReport("zai", 0.2), percentReport("anthropic", 0.35)] };
		expect(providerHeadroomStatus(allHealthy, "*", 95, anyReport)).toBe("recovered");
		// The named-provider rule is unchanged: any account of the provider with headroom recovers it.
		expect(providerHeadroomStatus(mixed, "anthropic", 95, anyReport)).toBe("recovered");

		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "*" });
		expect(tracker.evaluateUsageRecovery(mixed, 95, BASE_NOW + 60_000)).toEqual([]);
		expect(tracker.holdForProvider("*", BASE_NOW + 60_000, undefined, "discord/dm/1")).toBeDefined();
		expect(tracker.evaluateUsageRecovery(allHealthy, 95, BASE_NOW + 120_000)).toEqual([
			{ provider: "*", origins: ["discord/dm/1"], reason: "headroom_recovered" },
		]);
		expect(tracker.hasHolds).toBe(false);
	});

	test("a repeat error's shorter resetAt replaces the stale one", () => {
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "custom", originKey: "discord/dm/2", resetAt: BASE_NOW + 7 * 24 * 3_600_000 });
		quotaError(tracker, {
			provider: "custom",
			originKey: "discord/dm/2",
			resetAt: BASE_NOW + 2 * 3_600_000,
			now: BASE_NOW + 60_000,
		});
		expect(tracker.listHolds()[0]?.resetAt).toBe(BASE_NOW + 2 * 3_600_000);
		// The provider is absent from the poll, so the hold is unmetered: it must release once the fresh reset
		// passes, not after the stale 7-day reset.
		const noProvider: UsageResponse = { reports: [] };
		expect(tracker.evaluateUsageRecovery(noProvider, 95, BASE_NOW + 2 * 3_600_000 - 60_000)).toEqual([]);
		expect(tracker.evaluateUsageRecovery(noProvider, 95, BASE_NOW + 2 * 3_600_000 + 6 * 60_000)).toEqual([
			{ provider: "custom", origins: ["discord/dm/2"], reason: "unmetered_elapsed" },
		]);
		expect(tracker.hasHolds).toBe(false);
	});

	test("a hold with a known future resetAt is not released by the 5h safety timeout", () => {
		const tracker = new QuotaRecoveryTracker();
		const resetAt = BASE_NOW + 7 * 24 * 3_600_000; // weekly window
		quotaError(tracker, { provider: "anthropic", resetAt });
		// Past the 5h fallback the weekly hold still blocks and emits no safety_timeout release.
		expect(tracker.holdForProvider("anthropic", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toBeDefined();
		expect(tracker.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toEqual([]);
		expect(tracker.holdForProvider("anthropic", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toBeDefined();
		// Once the known reset itself passes, the safety timeout may release it.
		expect(tracker.checkLiftsAndExpiry(resetAt + 1)).toEqual([
			{ provider: "anthropic", origins: ["discord/dm/1"], reason: "safety_timeout" },
		]);
		expect(tracker.holdForProvider("anthropic", resetAt + 1)).toBeUndefined();
	});

	test("a hold without a known resetAt still releases on the 5h safety timeout", () => {
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "zai" });
		expect(tracker.holdForProvider("zai", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS - 1)).toBeDefined();
		expect(tracker.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS - 1)).toEqual([]);
		expect(tracker.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toEqual([
			{ provider: "zai", origins: ["discord/dm/1"], reason: "safety_timeout" },
		]);
		expect(tracker.holdForProvider("zai", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toBeUndefined();
	});

	test("a repeat quota error re-arms the 5h safety timeout from the last error", () => {
		const tracker = new QuotaRecoveryTracker();
		const first = quotaError(tracker, { provider: "zai" });
		expect(first.opened).toBe(true);
		expect(first.hold.hitAt).toBe(BASE_NOW);
		expect(first.hold.lastErrorAt).toBeUndefined(); // a fresh hold arms off `hitAt` until a repeat error lands
		// A second error 4h later: the hold stays open, the first hit stays the notice key, the clock moves.
		const second = quotaError(tracker, { provider: "zai", now: BASE_NOW + 4 * 3_600_000 });
		expect(second.opened).toBe(false);
		expect(second.hold.hitAt).toBe(BASE_NOW);
		expect(second.hold.lastErrorAt).toBe(BASE_NOW + 4 * 3_600_000);
		// At first-hit + 5h the provider errored only an hour ago: still held, no safety release.
		expect(tracker.holdForProvider("zai", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toBeDefined();
		expect(tracker.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toEqual([]);
		// 5h after the last error it releases.
		expect(tracker.checkLiftsAndExpiry(BASE_NOW + 9 * 3_600_000)).toEqual([
			{ provider: "zai", origins: ["discord/dm/1"], reason: "safety_timeout" },
		]);
		expect(tracker.holdForProvider("zai", BASE_NOW + 9 * 3_600_000)).toBeUndefined();
	});

	test("a restored hold without lastErrorAt arms the safety window off its first hit", () => {
		const oldCursor = JSON.stringify({
			version: 1,
			holds: [{ provider: "zai", reason: "429", hitAt: BASE_NOW, origins: ["discord/dm/1"] }],
		});
		const restored = new QuotaRecoveryTracker();
		restored.restore(oldCursor);
		// No `lastErrorAt` on the old cursor: the snapshot carries none and the window arms off the first hit.
		expect(restored.listHolds()).toEqual([
			{ provider: "zai", reason: "429", hitAt: BASE_NOW, origins: ["discord/dm/1"] },
		]);
		expect(restored.holdForProvider("zai", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS - 1)).toBeDefined();
		expect(restored.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toEqual([
			{ provider: "zai", origins: ["discord/dm/1"], reason: "safety_timeout" },
		]);
		// The re-armed clock survives a serialize/restore round-trip.
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "zai" });
		quotaError(tracker, { provider: "zai", now: BASE_NOW + 60_000 });
		const roundTripped = new QuotaRecoveryTracker();
		roundTripped.restore(tracker.serialize());
		expect(roundTripped.listHolds()[0]?.lastErrorAt).toBe(BASE_NOW + 60_000);
		expect(roundTripped.holdForProvider("zai", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toBeDefined();
		expect(roundTripped.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toEqual([]);
	});

	test("a repeat quota error re-arms the unmetered release from the last error", () => {
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "custom", originKey: "discord/dm/2" });
		quotaError(tracker, { provider: "custom", originKey: "discord/dm/2", now: BASE_NOW + 4 * 60_000 });
		// The provider is absent from the poll, so the hold is unmetered — but it errored a minute ago.
		const noProvider: UsageResponse = { reports: [] };
		expect(tracker.evaluateUsageRecovery(noProvider, 95, BASE_NOW + 5 * 60_000)).toEqual([]);
		expect(tracker.holdForProvider("custom", BASE_NOW + 5 * 60_000)).toBeDefined();
		// 5min after the last error it releases.
		expect(tracker.evaluateUsageRecovery(noProvider, 95, BASE_NOW + 9 * 60_000)).toEqual([
			{ provider: "custom", origins: ["discord/dm/2"], reason: "unmetered_elapsed" },
		]);
		expect(tracker.hasHolds).toBe(false);
	});

	test("a repeat error after a known reset re-arms the unmetered release past the reset", () => {
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "custom", originKey: "discord/dm/2", resetAt: BASE_NOW + 5 * 60_000 });
		quotaError(tracker, { provider: "custom", originKey: "discord/dm/2", now: BASE_NOW + 4 * 60_000 });
		const noProvider: UsageResponse = { reports: [] };
		// The known reset just passed, but the last error was a minute ago: still held.
		expect(tracker.evaluateUsageRecovery(noProvider, 95, BASE_NOW + 5 * 60_000)).toEqual([]);
		expect(tracker.evaluateUsageRecovery(noProvider, 95, BASE_NOW + 9 * 60_000)).toEqual([
			{ provider: "custom", origins: ["discord/dm/2"], reason: "unmetered_elapsed" },
		]);
	});

	test("an uncomputable limit does not veto headroom recovery", () => {
		const mixed: UsageResponse = {
			reports: [
				{
					provider: "anthropic",
					fetchedAt: FRESH,
					limits: [
						{ label: "5h", amount: { unit: "percent", usedFraction: 0.2 } },
						{ label: "weekly", amount: { unit: "unknown" } },
					],
				},
			],
		};
		expect(providerHeadroomStatus(mixed, "anthropic", 95, anyReport)).toBe("recovered");
		const onlyUnknown: UsageResponse = {
			reports: [
				{ provider: "anthropic", fetchedAt: FRESH, limits: [{ label: "weekly", amount: { unit: "unknown" } }] },
			],
		};
		// No computable limit at all: no release on zero evidence (fail-closed).
		expect(providerHeadroomStatus(onlyUnknown, "anthropic", 95, anyReport)).toBe("exhausted");
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "anthropic" });
		expect(tracker.evaluateUsageRecovery(mixed, 95, BASE_NOW + 60_000)).toEqual([
			{ provider: "anthropic", origins: ["discord/dm/1"], reason: "headroom_recovered" },
		]);
		const unreleasable = new QuotaRecoveryTracker();
		quotaError(unreleasable, { provider: "anthropic" });
		expect(unreleasable.evaluateUsageRecovery(onlyUnknown, 95, BASE_NOW + 60_000)).toEqual([]);
		expect(unreleasable.hasHolds).toBe(true);
	});

	test("only a report read after the last failure and at most 5 minutes old releases a hold (#1910)", () => {
		const released = [{ provider: "anthropic", origins: ["discord/dm/1"], reason: "headroom_recovered" as const }];
		const healthy = (fetchedAt?: number): UsageResponse => ({
			reports: [
				fetchedAt === undefined
					? { provider: "anthropic", limits: [{ label: "5h", amount: { unit: "percent", usedFraction: 0.1 } }] }
					: percentReport("anthropic", 0.1, undefined, fetchedAt),
			],
		});
		const held = (): QuotaRecoveryTracker => {
			const tracker = new QuotaRecoveryTracker();
			quotaError(tracker, { provider: "anthropic" });
			return tracker;
		};
		const at = BASE_NOW + 2 * 60_000;
		// Cached from a minute before the failure: not a look at the recovered limit.
		const stale = held();
		expect(stale.evaluateUsageRecovery(healthy(BASE_NOW - 60_000), 95, at)).toEqual([]);
		expect(stale.hasHolds).toBe(true);
		// Read at the failure instant is not after it either.
		expect(held().evaluateUsageRecovery(healthy(BASE_NOW), 95, at)).toEqual([]);
		// Read a minute after the failure, a minute ago: released.
		expect(held().evaluateUsageRecovery(healthy(BASE_NOW + 60_000), 95, at)).toEqual(released);
		// Exactly 5 minutes old still counts; 6 minutes old does not.
		const readAt = BASE_NOW + 60_000;
		expect(held().evaluateUsageRecovery(healthy(readAt), 95, readAt + RECOVERY_REPORT_MAX_AGE_MS)).toEqual(released);
		expect(held().evaluateUsageRecovery(healthy(readAt), 95, readAt + 6 * 60_000)).toEqual([]);
		// A future fetchedAt is not trusted.
		expect(held().evaluateUsageRecovery(healthy(at + 60_000), 95, at)).toEqual([]);
		// No fetchedAt is no evidence (fail-closed) — and the stale provider stays metered, not unmetered.
		const missing = held();
		expect(missing.evaluateUsageRecovery(healthy(), 95, at)).toEqual([]);
		expect(missing.evaluateUsageRecovery(healthy(), 95, BASE_NOW + UNMETERED_QUOTA_HOLD_MS + 60_000)).toEqual([]);
		expect(missing.hasHolds).toBe(true);
		// A repeat error moves the bar: a report read between the first and the last error no longer counts.
		const repeated = held();
		quotaError(repeated, { provider: "anthropic", now: BASE_NOW + 3 * 60_000 });
		expect(repeated.evaluateUsageRecovery(healthy(BASE_NOW + 60_000), 95, BASE_NOW + 4 * 60_000)).toEqual([]);
		expect(repeated.evaluateUsageRecovery(healthy(BASE_NOW + 4 * 60_000), 95, BASE_NOW + 4 * 60_000)).toEqual(released);
	});

	test("a wildcard hold needs every report fresh, not just the healthy ones", () => {
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "*" });
		const oneStale: UsageResponse = {
			reports: [percentReport("zai", 0.2), percentReport("anthropic", 0.35, undefined, BASE_NOW - 60_000)],
		};
		expect(tracker.evaluateUsageRecovery(oneStale, 95, BASE_NOW + 2 * 60_000)).toEqual([]);
		expect(tracker.hasHolds).toBe(true);
	});

	test("rebases a fast-clock hold on rollback so safety windows and resets stay bounded", () => {
		const fastNow = BASE_NOW + 24 * 3_600_000;
		const serialized = JSON.stringify({
			version: 1,
			holds: [
				{
					provider: "anthropic",
					reason: "quota exceeded",
					hitAt: fastNow - 60_000,
					lastErrorAt: fastNow,
					resetAt: fastNow + 30 * 60_000,
					origins: ["discord/dm/1"],
				},
			],
		});
		const restored = new QuotaRecoveryTracker();
		expect(restored.restore(serialized, BASE_NOW)).toEqual({ kind: "ok", value: 1 });
		expect(restored.takeRebased()).toBe(true);
		expect(restored.takeRebased()).toBe(false);
		expect(restored.listHolds()[0]).toMatchObject({
			hitAt: BASE_NOW - 60_000,
			lastErrorAt: BASE_NOW,
			resetAt: BASE_NOW + 30 * 60_000,
		});
		// Repeated checks within the rebased 5h window must not push it forward.
		expect(restored.checkLiftsAndExpiry(BASE_NOW + 3_600_000)).toEqual([]);
		expect(restored.takeRebased()).toBe(false);
		expect(restored.checkLiftsAndExpiry(BASE_NOW + 4 * 3_600_000)).toEqual([]);
		expect(restored.takeRebased()).toBe(false);
		expect(restored.checkLiftsAndExpiry(BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toEqual([
			{ provider: "anthropic", origins: ["discord/dm/1"], reason: "safety_timeout" },
		]);

		// In-memory rollback rebases on holdForProvider / evaluateUsageRecovery and accepts post-correction reports.
		const live = new QuotaRecoveryTracker();
		quotaError(live, { provider: "zai", now: fastNow });
		expect(live.holdForProvider("zai", BASE_NOW)).toBeDefined();
		expect(live.takeRebased()).toBe(true);
		expect(
			live.evaluateUsageRecovery(
				{ reports: [percentReport("zai", 0.2, undefined, BASE_NOW + 1_000)] },
				95,
				BASE_NOW + 2_000,
			),
		).toEqual([{ provider: "zai", origins: ["discord/dm/1"], reason: "headroom_recovered" }]);

		// Unmetered hold releases after UNMETERED_QUOTA_HOLD_MS once rebased.
		const unmetered = new QuotaRecoveryTracker();
		quotaError(unmetered, { provider: "custom", now: fastNow });
		expect(unmetered.evaluateUsageRecovery({ reports: [] }, 95, BASE_NOW)).toEqual([]);
		expect(unmetered.takeRebased()).toBe(true);
		expect(unmetered.evaluateUsageRecovery({ reports: [] }, 95, BASE_NOW + UNMETERED_QUOTA_HOLD_MS)).toEqual([
			{ provider: "custom", origins: ["discord/dm/1"], reason: "unmetered_elapsed" },
		]);
	});

	test("keeps absolute past resets intact and clamps far-future resets to 30 days", () => {
		const fastNow = BASE_NOW + 24 * 3_600_000;
		const absoluteReset = BASE_NOW + 2 * 3_600_000;
		const tracker = new QuotaRecoveryTracker();
		quotaError(tracker, { provider: "anthropic", now: fastNow, resetAt: absoluteReset });
		quotaError(tracker, { provider: "openai", now: BASE_NOW, resetAt: BASE_NOW + 90 * 86_400_000 });
		expect(tracker.checkLiftsAndExpiry(BASE_NOW)).toEqual([]);
		expect(tracker.takeRebased()).toBe(true);
		const holds = new Map(tracker.listHolds().map((h) => [h.provider, h]));
		expect(holds.get("anthropic")?.resetAt).toBe(absoluteReset);
		expect(holds.get("openai")?.resetAt).toBe(BASE_NOW + 30 * 86_400_000);
	});

	test("shouldProbeNow probes immediately when wall clock steps backwards", () => {
		const tracker = new QuotaRecoveryTracker();
		expect(tracker.shouldProbeNow(BASE_NOW - 1_000, BASE_NOW, 300_000)).toBe(false);
		quotaError(tracker, { provider: "anthropic", now: BASE_NOW });
		expect(tracker.shouldProbeNow(BASE_NOW - 1_000, BASE_NOW, 300_000)).toBe(true);
	});
});

describe("mailbox & recovery tool-free auto-closure", () => {
	const ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";
	let dir: string;
	let clock: { now(): number };
	let store: Store;
	let log: Logger;
	let logs: string[];
	let counter = 0;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-toolfree-mb-"));
		clock = { now: () => BASE_NOW };
		store = openBotStore(join(dir, "jabbu.db"), clock);
		logs = [];
		log = createLogger({ sink: (line) => logs.push(line), clock, redact });
		counter = 0;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function msg(text: string): InboundRecord {
		const id = `tf-${++counter}`;
		return {
			platformMessageId: id,
			originKey: ORIGIN,
			ownerVerified: true,
			text,
			threadRef: `300000000000000001:${id}`,
		};
	}

	/** A fresh message for `text`, already recorded as inbound in the store. */
	function recordedMsg(text: string): InboundRecord {
		const record = msg(text);
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: record.platformMessageId,
			textRef: record.text,
			threadRef: record.threadRef,
		});
		return record;
	}

	/** The journal file of ORIGIN's first session, its directory created and bound in the store. */
	function bootSessionFile(): string {
		const sDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(sDir, { recursive: true });
		store.ensureOrigin(ORIGIN, sDir);
		return join(sDir, "boot.jsonl");
	}

	/** Boot recovery over the store with fake drivers on `sessions` (a fresh store per driver when omitted). */
	const recover = (sessions?: FakeSessionStore) =>
		recoverDispatched({
			store,
			driverFactory: (_o, sd) => new FakeOmpDriver({ sessionDir: sd, store: sessions ?? new FakeSessionStore() }),
			log,
		});

	/** The mailbox options every ORIGIN mailbox here shares. */
	const mailboxBase = () => ({
		timezone: "Asia/Seoul",
		originKey: ORIGIN,
		store,
		clock,
		log,
		statusProvider: () => "ok" as const,
		sessionDirFor: (k: string, e: number) => sessionDirFor(join(dir, "sessions"), k, e),
	});

	/** An assistant entry that stopped on `errorMessage` before any tool ran. */
	const failedEntry = (id: string, errorMessage: string) => ({
		id,
		type: "message",
		message: { role: "assistant", content: [], stopReason: "error", errorMessage },
	});

	test("runtime prompt_timeout closes tool-free failure as failed_notified without uncertain, while toolCall stays uncertain", async () => {
		const sessions = new FakeSessionStore();
		const sDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(sDir, { recursive: true });
		const sessionFile = join(sDir, "2026-11-27.jsonl");

		class FileTimeoutDriver extends SendFaultDriver {
			toolCallOnTimeout = false;
			override async prompt(text: string): Promise<string> {
				writeJsonl(sessionFile, [
					{ id: "e1", parentId: null, type: "model_change" },
					{ id: "e2", parentId: "e1", type: "thinking_level_change" },
					{ id: "e3", parentId: "e2", type: "message", message: { role: "user", content: [{ type: "text", text }] } },
					{
						id: "e4",
						parentId: "e3",
						type: "message",
						message: this.toolCallOnTimeout
							? {
									role: "assistant",
									content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }],
									stopReason: "toolUse",
								}
							: { role: "assistant", content: [], stopReason: "error", errorMessage: "429 usage limit exhausted" },
					},
				]);
				this.timeoutAfterDelivery = true;
				return super.prompt(text);
			}
		}

		let nextHasToolCall = false;
		const quotaErrors: string[] = [];
		const mailbox = new OriginMailbox({
			...mailboxBase(),
			onQuotaError: (info) => quotaErrors.push(info.reason),
			driverFactory: (_o, sd) => {
				const drv = new FileTimeoutDriver({ holdTurns: true, sessionDir: sd, store: sessions });
				drv.toolCallOnTimeout = nextHasToolCall;
				return drv;
			},
		});

		const first = msg("실패할 요청");
		await mailbox.enqueue(first);
		expect(store.getInbound(first.platformMessageId)?.state).toBe("failed_notified");
		expect(store.listInbound({ state: "uncertain" })).toHaveLength(0);
		expect(quotaErrors).toEqual(["429 usage limit exhausted"]);
		expect(store.listDeliveries({ originKey: ORIGIN }).at(-1)?.body).toContain("도구 실행 전 실패로 안전 종료");

		nextHasToolCall = true;
		const second = msg("도구 쓴 요청");
		await mailbox.enqueue(second);
		expect(store.getInbound(second.platformMessageId)).toMatchObject({
			state: "uncertain",
			uncertainReason: "prompt_timeout",
		});
		await mailbox.close();
	});

	test("boot recovery settles tool-free sending rows from .jsonl and FakeOmpDriver without resending", async () => {
		const sessionFile = bootSessionFile();

		const r1 = recordedMsg("부팅 전 도구 미호출 실패");
		store.claimSending(r1.platformMessageId, "e2");
		const r2 = recordedMsg("부팅 전 미확인");
		store.claimSending(r2.platformMessageId, "e4");

		const journal = [
			{ id: "e1", type: "model_change" },
			{ id: "e2", type: "thinking_level_change" },
			{ id: "e3", type: "message", message: { role: "user", content: [{ type: "text", text: r1.text }] } },
			failedEntry("e4", "rate_limit"),
			{ id: "e5", type: "message", message: { role: "user", content: [{ type: "text", text: r2.text }] } },
		];
		// r2's entry is not in the file yet: nothing proves its send either way (no lease check here), so it stays uncertain.
		writeJsonl(sessionFile, journal.slice(0, -1));

		const res1 = await recover();
		expect(res1).toEqual({ answered: 0, interrupted: 0, continued: 0, toolFreeClosed: 1 });
		expect(store.getInbound(r1.platformMessageId)).toMatchObject({
			state: "failed_notified",
			opRef: `${TOOL_FREE_OP_PREFIX}${r1.platformMessageId}`,
		});
		expect(store.getInbound(r2.platformMessageId)).toMatchObject({
			state: "uncertain",
			uncertainReason: "send_interrupted",
		});

		// Also verify in-memory FakeOmpDriver fallback (no .jsonl on disk) + post-turn uncertain auto-close.
		const memOrigin = "discord/dm/200000000000000099";
		const memDir = sessionDirFor(join(dir, "sessions"), memOrigin, 1);
		store.ensureOrigin(memOrigin, memDir);
		const memRow = {
			platformMessageId: "mem-1",
			originKey: memOrigin,
			textRef: "메모리 실패",
			threadRef: "200000000000000099:mem-1",
		};
		store.recordInbound(memRow);
		store.claimSending("mem-1", "e2");

		const memSessions = new FakeSessionStore();
		const opened = memSessions.open(memDir);
		opened.entries.push(
			{
				id: "e3",
				parentId: "e2",
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "메모리 실패" }] },
			},
			{ id: "e4", parentId: "e3", type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } },
		);
		const res2 = await recover(memSessions);
		expect(res2.toolFreeClosed).toBe(1);
		expect(store.getInbound("mem-1")?.state).toBe("failed_notified");

		// Post-turn uncertain row proven tool-free on disk auto-closes as discarded after next turn settles.
		writeJsonl(sessionFile, [...journal, failedEntry("e6", "late failure")]);
		const settled = Promise.withResolvers<void>();
		const mb = new OriginMailbox({
			...mailboxBase(),
			driverFactory: (_o, sd) => new FakeOmpDriver({ sessionDir: sd, store: new FakeSessionStore() }),
			onTurnSettled: () => settled.resolve(),
		});
		await mb.enqueue(msg("후속 턴"));
		await settled.promise;
		await mb.close();
		expect(store.getInbound(r2.platformMessageId)?.state).toBe("discarded");
	});

	test("boot recovery closes a null-cursor uncertain row proven tool-free from the journal (r57 F-3)", async () => {
		const sessionFile = bootSessionFile();

		const row = recordedMsg("커서 없는 도구 미호출 실패");
		store.markUncertain(row.platformMessageId, "send_interrupted");
		expect(store.getInbound(row.platformMessageId)?.entryCursor).toBeNull();

		writeJsonl(sessionFile, [
			{ id: "e1", type: "model_change" },
			{ id: "e2", type: "message", message: { role: "user", content: [{ type: "text", text: row.text }] } },
			failedEntry("e3", "rate_limit"),
		]);

		const res = await recover();
		expect(res).toEqual({ answered: 0, interrupted: 0, continued: 0, toolFreeClosed: 1 });
		expect(store.getInbound(row.platformMessageId)).toMatchObject({
			state: "discarded",
			opRef: `${TOOL_FREE_OP_PREFIX}${row.platformMessageId}`,
		});
	});
});

describe("Daemon quota error hold, isolation, model switch, lift, and restart auto-release", () => {
	let home: TestHome;
	let daemons: Daemon[];
	let now: number;
	let logs: string[];
	let transport: WaitingDiscordTransport;
	let sessions: FakeSessionStore;
	const clock = { now: () => now };

	beforeEach(() => {
		home = makeHome("jabbu-quota-rec-");
		daemons = [];
		now = BASE_NOW;
		logs = [];
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		sessions = new FakeSessionStore();
	});

	afterEach(async () => {
		for (const d of daemons) await d.stop();
		home.remove();
	});

	function writeHomeConfig(patch: Record<string, unknown>): void {
		const current = JSON.parse(readFileSync(home.config.configPath, "utf8")) as Record<string, unknown>;
		writeFileSync(home.config.configPath, JSON.stringify({ ...current, ...patch }), { mode: 0o600 });
	}

	/** Starts a daemon whose drivers list `models`; `waitDriver` resolves an origin's driver, now or once it is made. */
	async function startDaemon(
		config: JabbuConfig,
		models: string[],
		bootId: string,
		extra: { usageLimitsRun?: ProcessRunner } = {},
	): Promise<{ daemon: Daemon; waitDriver: (originKey: string) => Promise<ControllableDriver> }> {
		const drivers = new Map<string, ControllableDriver>();
		const waiters = new Map<string, Array<(drv: ControllableDriver) => void>>();
		const daemon = testDaemon({
			config,
			channels: [discordBinding(transport)],
			driverFactory: (originKey, sessionDir) => {
				const drv = new ControllableDriver({ sessionDir, store: sessions, holdTurns: true, models });
				drivers.set(originKey, drv);
				for (const waiter of waiters.get(originKey) ?? []) waiter(drv);
				waiters.delete(originKey);
				return drv;
			},
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			ompVersion: "0.0.0-test",
			bootId,
			clock,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			pendingRetryMs: 1,
			...extra,
		});
		daemons.push(daemon);
		await daemon.start();
		const waitDriver = (originKey: string): Promise<ControllableDriver> => {
			const existing = drivers.get(originKey);
			if (existing !== undefined) return Promise.resolve(existing);
			return new Promise((resolve) => {
				const list = waiters.get(originKey) ?? [];
				list.push(resolve);
				waiters.set(originKey, list);
			});
		};
		return { daemon, waitDriver };
	}

	test("holds failing provider queue, skips stuck dispatch alerts, isolates other provider, and releases on verified headroom / lift / model switch / restart", async () => {
		writeHomeConfig({ model: "anthropic/claude-opus-5-5", quotaGate: { holdPct: 95, pollMinutes: 5 } });
		const config = loadConfig(home.dir, { checkTokens: false });
		transport.setChannel({ id: "910000000000000001", type: 11, parentId: CHANNEL, guildId: GUILD });

		let usageMode: "fail" | "exhausted" | "recovered" = "exhausted";
		const usageLimitsRun: ProcessRunner = async () => {
			if (usageMode === "fail") {
				return { code: 1, signal: null, timedOut: false, stdout: "", stderr: "network error" };
			}
			const usedFraction = usageMode === "recovered" ? 0.2 : 0.99;
			return {
				code: 0,
				signal: null,
				timedOut: false,
				stdout: JSON.stringify({
					reports: [
						{
							provider: "anthropic",
							// A fresh read at poll time, as omp sends it after its cache expires.
							fetchedAt: now,
							limits: [
								{
									label: "5h",
									amount: { unit: "percent", usedFraction },
									window: { id: "5h", label: "5h", resetsAt: now + 30 * 60_000 },
								},
							],
						},
					],
				}),
				stderr: "",
			};
		};

		const startQuotaDaemon = () =>
			startDaemon(config, ["anthropic/claude-opus-5-5", "zai/glm-5.4"], "boot-rec", { usageLimitsRun });

		const ORIGIN_1 = `discord/dm/${OWNER_DM}`;
		const ORIGIN_2 = `discord/ch/${CHANNEL}/t/910000000000000001`;
		const { daemon: d1, waitDriver: waitD1 } = await startQuotaDaemon();

		// 1. Origin 1 fails with 429 while a followup is queued -> followup stays pending & hold notice is posted.
		await d1.inject({ origin: ORIGIN_1, asOwner: true, text: "첫 요청" });
		await d1.inject({ origin: ORIGIN_1, asOwner: true, text: "!followup 보류될 후속 요청" });
		const drv1 = await waitD1(ORIGIN_1);
		await drv1.failPrompt("첫 요청", "429 Usage limit reached. resets in 15m");
		await transport.waitForPosts((text) => text.includes("대기열을 보류했습니다"), 1);

		expect(d1.store.listInbound({ originKey: ORIGIN_1, state: "pending" })).toHaveLength(1);
		expect(d1.store.getCursor(QUOTA_RECOVERY_CURSOR)).toContain("anthropic");

		// `!queue` displays the quota hold notice.
		await d1.inject({ origin: ORIGIN_1, asOwner: true, text: "!queue" });
		await transport.waitForPosts((text) => text.includes("복구 대기 중"));

		// 2. PendingDispatchSweep skips quota-held origins (no stuck dispatch alert even after > PENDING_ALERT_AFTER sweeps),
		//    and poll failure or exhausted usage report keeps ORIGIN_1 held.
		usageMode = "fail";
		for (let i = 0; i < PENDING_ALERT_AFTER + 1; i++) {
			now += 150_000;
			await d1.sweep();
			await d1.quotaIdle();
		}
		usageMode = "exhausted";
		now += 150_000;
		await d1.sweep();
		await d1.quotaIdle();
		expect(d1.store.listInbound({ originKey: ORIGIN_1, state: "pending" })).toHaveLength(1);
		expect(logs.some((line) => line.includes("event=pending_dispatch_notified"))).toBe(false);

		// 3. Origin 2 configured on another provider (`zai/glm-5.4`) runs normally despite anthropic hold.
		d1.store.ensureOrigin(ORIGIN_2, sessionDirFor(join(home.dir, "sessions"), ORIGIN_2, 1));
		d1.store.setOriginSettings(ORIGIN_2, { model: "zai/glm-5.4" });
		await d1.inject({
			origin: `discord/ch/${CHANNEL}`,
			asOwner: true,
			text: "다른 프로바이더 작업",
			thread: "910000000000000001",
		});
		const drv2 = await waitD1(ORIGIN_2);
		await drv2.releasePrompt("다른 프로바이더 작업");
		await transport.waitForPosts((text) => text.includes("[현재 요청]\n다른 프로바이더 작업"));

		// 4. Restart daemon while ORIGIN_1 is held -> hold persists across restart and auto-releases when usage recovers.
		await d1.stop();
		const { daemon: d2, waitDriver: waitD2 } = await startQuotaDaemon();
		expect(d2.store.listInbound({ originKey: ORIGIN_1, state: "pending" })).toHaveLength(1);

		usageMode = "recovered";
		now += 150_000;
		await d2.sweep();
		await d2.quotaIdle();
		await transport.waitForPosts((text) => text.includes("대기열을 자동 재개합니다"), 1);
		const drv1After = await waitD2(ORIGIN_1);
		await drv1After.releasePrompt("보류될 후속 요청");
		await transport.waitForPosts((text) => text.includes("[현재 요청]\n보류될 후속 요청"));

		// 5. Verify model switch immediately drains a quota-held queue & manual lift releases a quota-held queue.
		usageMode = "exhausted";
		await d2.inject({ origin: ORIGIN_1, asOwner: true, text: "두번째 한도 오류" });
		await d2.inject({ origin: ORIGIN_1, asOwner: true, text: "!followup 모델 전환으로 바로 실행" });
		await drv1After.failPrompt("두번째 한도 오류", "429 usage limit exhausted");
		await transport.waitForPosts((text) => text.includes("대기열을 보류했습니다"), 2);
		await d2.inject({ origin: ORIGIN_1, asOwner: true, text: "!model zai/glm-5.4" });
		await transport.waitForPosts((text) => text.includes("모델을 zai/glm-5.4(으)로 바꿨습니다"));
		await drv1After.releasePrompt("모델 전환으로 바로 실행");
		await transport.waitForPosts((text) => text.includes("[현재 요청]\n모델 전환으로 바로 실행"));

		// Switch back to anthropic (still held) -> queue a followup -> manual lift releases it on sweep.
		await d2.inject({ origin: ORIGIN_1, asOwner: true, text: "!model anthropic/claude-opus-5-5" });
		await transport.waitForPosts((text) => text.includes("모델을 anthropic/claude-opus-5-5(으)로 바꿨습니다"));
		await d2.inject({ origin: ORIGIN_1, asOwner: true, text: "!followup 수동 해제로 실행" });
		expect(d2.store.listInbound({ originKey: ORIGIN_1, state: "pending" })).toHaveLength(1);
		writeQuotaLift(home.dir, { provider: "anthropic", untilMs: now + 600_000, now });
		now += 3_000;
		await d2.sweep();
		await d2.quotaIdle();
		await transport.waitForPosts((text) => text.includes("수동 해제로 보류 중이던 대기열을 자동 재개합니다"), 1);
		await drv1After.releasePrompt("수동 해제로 실행");
		await transport.waitForPosts((text) => text.includes("[현재 요청]\n수동 해제로 실행"));
	}, 30_000);

	test("skips quota hold on short-window rate_limited errors while holding billing exhaustion", async () => {
		writeHomeConfig({ model: "anthropic/claude-opus-5-5" });
		const config = loadConfig(home.dir, { checkTokens: false });
		const { daemon, waitDriver } = await startDaemon(config, ["anthropic/claude-opus-5-5"], "boot-rl");

		const ORIGIN_1 = `discord/dm/${OWNER_DM}`;
		await daemon.inject({ origin: ORIGIN_1, asOwner: true, text: "속도 제한 요청" });
		await daemon.inject({ origin: ORIGIN_1, asOwner: true, text: "!followup 바로 이어질 작업" });
		const drv = await waitDriver(ORIGIN_1);
		await drv.failPrompt("속도 제한 요청", "429 Rate limit reached for requests per min (RPM): retry in 20s");
		await drv.releasePrompt("바로 이어질 작업");
		await transport.waitForPosts((text) => text.includes("[현재 요청]\n바로 이어질 작업"));
		expect(logs.some((line) => line.includes("event=quota_error_hold_skipped"))).toBe(true);
		expect(daemon.store.getCursor(QUOTA_RECOVERY_CURSOR)).toBeUndefined();
		expect(transport.posts((text) => text.includes("대기열을 보류했습니다"))).toHaveLength(0);

		await daemon.inject({ origin: ORIGIN_1, asOwner: true, text: "크레딧 소진 요청" });
		await daemon.inject({ origin: ORIGIN_1, asOwner: true, text: "!followup 보류될 요청" });
		await drv.failPrompt("크레딧 소진 요청", "402 Payment Required: insufficient credits");
		await transport.waitForPosts((text) => text.includes("대기열을 보류했습니다"), 1);
		expect(daemon.store.getCursor(QUOTA_RECOVERY_CURSOR)).toContain("anthropic");
		expect(daemon.store.listInbound({ originKey: ORIGIN_1, state: "pending" })).toHaveLength(1);
	}, 20_000);
});

const assistant = (id: string, usage: unknown, timestamp = "2026-11-27T10:00:00.000Z"): Record<string, unknown> => ({
	id,
	parentId: null,
	type: "message",
	timestamp,
	message: {
		role: "assistant",
		content: [{ type: "text", text: "old answer" }],
		usage,
		provider: "anthropic",
		model: "claude-sonnet-4",
	},
});

const usage = { input: 1000, cacheRead: 300000, cacheWrite: 5000, cost: { cacheWrite: 0.5 } };

describe("readLastAssistantEntry", () => {
	test("returns the last assistant entry with usage from the tail", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(
				file,
				[
					JSON.stringify({ id: "e1", parentId: null, type: "model_change" }),
					JSON.stringify(assistant("e2", usage)),
					JSON.stringify(assistant("e3", undefined)),
					JSON.stringify({ id: "e4", parentId: "e3", type: "session_info" }),
				].join("\n"),
			);
			expect(readLastAssistantEntry(file)?.id).toBe("e2");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("returns undefined for a missing file and for a tail with no assistant usage", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			expect(readLastAssistantEntry(join(dir, "nope.jsonl"))).toBeUndefined();
			const file = join(dir, "session.jsonl");
			writeFileSync(
				file,
				[JSON.stringify(assistant("e2", undefined)), JSON.stringify({ id: "e3", type: "model_change" })].join("\n"),
			);
			expect(readLastAssistantEntry(file)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("tolerates a truncated line at the tail boundary", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(file, `${JSON.stringify(assistant("e2", usage))}\n{"id":"e3","type":"mess`);
			expect(readLastAssistantEntry(file)?.id).toBe("e2");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("does not look past the 64 KiB tail window", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-seed-tail-"));
		try {
			const file = join(dir, "session.jsonl");
			const filler = Array.from({ length: 1400 }, (_, i) =>
				JSON.stringify({
					id: `f${i}`,
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "x".repeat(50) }] },
				}),
			);
			writeFileSync(file, [JSON.stringify(assistant("e2", usage)), ...filler].join("\n"));
			expect(readLastAssistantEntry(file)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
