import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSessionCreateBudget, recordSessionCreateFailure } from "../src/core/mailbox-session-guard";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger, type Logger } from "../src/log";
import { OmpDriverError, type OmpOpenResult } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const ORIGIN = "discord/dm/200000000000000051";
const REMOVED = "anthropic/claude-removed";
const FALLBACK = "zai/glm-5.3";

function lastModelChangeOf(file: string): string | undefined {
	let model: string | undefined;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line === "") continue;
		const record = JSON.parse(line) as { type?: unknown; model?: unknown };
		if (record.type === "model_change" && typeof record.model === "string") model = record.model;
	}
	return model;
}

/** Like real omp: resuming a session whose last `model_change` names an unlisted model throws. */
class RestoreGateDriver extends FakeOmpDriver {
	readonly #sessionDir: string;
	readonly #listed: readonly string[];

	constructor(options: FakeOmpDriverOptions, sessionDir: string, listed: readonly string[]) {
		super(options);
		this.#sessionDir = sessionDir;
		this.#listed = listed;
	}

	#gate(file: string | undefined): void {
		const model = file === undefined ? undefined : lastModelChangeOf(file);
		if (model !== undefined && !this.#listed.includes(model)) {
			throw new OmpDriverError("rpc_error", `Could not restore model ${model}`);
		}
	}

	#newestSession(): string | undefined {
		if (!existsSync(this.#sessionDir)) return undefined;
		let newest: { file: string; mtimeMs: number } | undefined;
		for (const name of readdirSync(this.#sessionDir)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(this.#sessionDir, name);
			const mtimeMs = statSync(file).mtimeMs;
			if (newest === undefined || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
		}
		return newest?.file;
	}

	override async openSession(): Promise<OmpOpenResult> {
		this.#gate(this.#newestSession());
		return super.openSession();
	}

	/** A resumed session file (`!resume`) is restored through this path. */
	override async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
		this.#gate(sessionFile);
		return super.switchSession(sessionFile);
	}
}

function writeSavedSession(sessionDir: string, model: string): string {
	mkdirSync(sessionDir, { recursive: true });
	const file = join(sessionDir, "2026-10-27T09-00-00-000Z_5eed0000.jsonl");
	const records = [
		{ type: "session", version: 1, id: "5eed0000", timestamp: "2026-10-26T00:00:00.000Z", cwd: "/tmp" },
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-10-27T08:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "이전 턴" }] },
		},
		{ type: "model_change", id: "e2", parentId: "e1", timestamp: "2026-10-27T09:00:00.000Z", model, role: "default" },
	];
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return file;
}

describe("a healed dead model session gets exactly one retry past the create hold", () => {
	const tempDir = useTempDirs();

	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let lines: string[];
	let log: Logger;
	let drivers: RestoreGateDriver[];
	let router: OriginRouter;
	let listed: readonly string[];
	let seq = 0;

	function build(): OriginRouter {
		return new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			defaultModel: FALLBACK,
			sessionBackupsRoot: join(dir, "session-backups"),
			driverFactory: (originKey, sessionDir) => {
				const options: FakeOmpDriverOptions = {
					holdTurns: true,
					models: [FALLBACK],
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: new FakeSessionStore(),
				};
				const driver = new RestoreGateDriver(options, options.sessionDir ?? "", listed);
				drivers.push(driver);
				return driver;
			},
		});
	}

	function msg(text: string): InboundRecord {
		const id = `h${++seq}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	/** Two earlier consecutive restore failures: the next one reaches the hold limit. */
	function seedTwoFailures(): void {
		for (let i = 0; i < 2; i += 1)
			recordSessionCreateFailure(store, ORIGIN, "Could not restore model", clock.now(), log);
	}

	const healed = (): boolean => lines.some((line) => line.includes("model_file_healed"));
	const bodies = (): string[] => store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);

	beforeEach(() => {
		dir = tempDir("jabbu-heal-retry-");
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		lines = [];
		log = createLogger({ sink: (line) => lines.push(line), clock, redact });
		drivers = [];
		listed = [FALLBACK];
		seq = 0;
		router = build();
	});

	afterEach(async () => {
		await router.close();
		store.close();
	});

	test("the third restore failure is healed and the retry opens the session instead of hitting the hold", async () => {
		const file = writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), REMOVED);
		seedTwoFailures();
		const row = msg("다시 가자");
		await router.route(row);

		expect(lastModelChangeOf(file)).toBe(FALLBACK);
		expect(healed()).toBe(true);
		expect(readSessionCreateBudget(store, ORIGIN)).toBeUndefined();
		expect(store.getInbound(row.platformMessageId)?.state).not.toBe("failed_notified");
		const last = drivers.at(-1);
		expect(last?.calls.some((call) => call.startsWith("prompt:") && call.includes("다시 가자"))).toBe(true);
	});

	test("a retry that fails again after the heal re-locks the budget at the hold limit", async () => {
		listed = [];
		writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), REMOVED);
		seedTwoFailures();
		const row = msg("계속 실패");
		await router.route(row);

		expect(drivers).toHaveLength(2);
		expect(readSessionCreateBudget(store, ORIGIN)).toMatchObject({ failures: 3, exhausted: true });
		expect(store.getInbound(row.platformMessageId)?.state).toBe("failed_notified");
	});

	test("!model heals the session once and retries its reply once", async () => {
		const file = writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), REMOVED);
		await router.route(msg("!model"));

		expect(lastModelChangeOf(file)).toBe(FALLBACK);
		expect(healed()).toBe(true);
		expect(drivers).toHaveLength(2);
		expect(bodies().some((body) => body.includes("현재 모델"))).toBe(true);
	});

	test("!resume heals the session once and retries its reply once", async () => {
		const file = writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), REMOVED);
		await router.route(msg("!resume 5eed"));

		expect(lastModelChangeOf(file)).toBe(FALLBACK);
		expect(healed()).toBe(true);
		expect(bodies().some((body) => body.includes("이어갑니다"))).toBe(true);
	});

	test("the picker's model choice heals the session once and retries once", async () => {
		const file = writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), REMOVED);
		store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 1));
		const result = await router.mailbox(ORIGIN).applyPickerCommand({ kind: "model", arg: FALLBACK }, "picker-thread");

		expect(result.ok).toBe(true);
		expect(result.text).toContain(FALLBACK);
		expect(lastModelChangeOf(file)).toBe(FALLBACK);
		expect(healed()).toBe(true);
		expect(drivers).toHaveLength(2);
	});

	test("a picker choice whose retry fails again propagates the error after one heal", async () => {
		listed = [];
		writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), REMOVED);
		store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 1));
		await expect(
			router.mailbox(ORIGIN).applyPickerCommand({ kind: "model", arg: FALLBACK }, "picker-thread"),
		).rejects.toThrow("Could not restore model");
		expect(drivers).toHaveLength(2);
	});
});
