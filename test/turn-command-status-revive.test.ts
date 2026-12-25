// A session omp cannot restore because its model is gone is revived with a model that still exists, and keeps running.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { createLogger } from "../src/log";
import { OmpDriverError, type OmpOpenResult } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const ORIGIN = "discord/dm/200000000000000001";
const GONE = "other/gamma";
const DEFAULT = "fake/alpha";
const SPARE = "fake/beta";
const LISTED = [DEFAULT, SPARE];

/** The model of the last `model_change` of a session file: what omp restores from it. */
function restored(file: string): string | undefined {
	let model: string | undefined;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line === "") continue;
		const record = JSON.parse(line) as { type: string; model?: string };
		if (record.type === "model_change") model = record.model;
	}
	return model;
}

/** Like real omp: a session whose recorded model is not listed does not open. */
class RestoringDriver extends FakeOmpDriver {
	constructor(
		options: FakeOmpDriverOptions,
		private readonly current: () => string,
		private readonly failure: () => string | undefined,
	) {
		super(options);
	}

	#gate(file: string): void {
		const forced = this.failure();
		if (forced !== undefined) throw new OmpDriverError("rpc_error", forced);
		const model = existsSync(file) ? restored(file) : undefined;
		if (model !== undefined && !LISTED.includes(model))
			throw new OmpDriverError("rpc_error", `Could not restore model ${model}`);
	}

	override async openSession(): Promise<OmpOpenResult> {
		this.#gate(this.current());
		return super.openSession();
	}

	override async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
		this.#gate(sessionFile);
		return super.switchSession(sessionFile);
	}
}

describe("reviving a session whose model is gone", () => {
	let dir: string;
	let file: string;
	let store: Store;
	let router: OriginRouter;
	let drivers: RestoringDriver[];
	let sessions: FakeSessionStore;
	let warnings: string[];
	let failure: string | undefined;
	let defaultModel: string;
	let seq: number;

	const clock = new FakeClock();

	const session = (path: string, model: string): string => {
		const records = [
			{ type: "session", version: 3, id: "11111111-aaaa", timestamp: "2026-10-01T00:00:00Z" },
			{ type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: "old work" }] } },
			{ type: "model_change", id: "b", parentId: "a", model, role: "default" },
		];
		const text = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, text);
		return text;
	};

	const makeRouter = () =>
		new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: () => {}, clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			sessionBackupsRoot: join(dir, "backups"),
			defaultModel,
			statusProvider: () => "ok",
			onTurnWarning: (info) => warnings.push(info.text),
			driverFactory: (_origin, sessionDir) => {
				const driver = new RestoringDriver(
					{ sessionDir, store: sessions, models: LISTED },
					() => file,
					() => failure,
				);
				drivers.push(driver);
				return driver;
			},
		});

	beforeEach(() => {
		dir = tempDir("jabbu-revive-");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		sessions = new FakeSessionStore();
		warnings = [];
		failure = undefined;
		defaultModel = DEFAULT;
		seq = 0;
		const sessionDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		store.ensureOrigin(ORIGIN, sessionDir);
		file = join(sessionDir, "2026-10-27T09-00-00-000Z_11111111.jsonl");
	});

	afterEach(async () => {
		await router.close();
		store.close();
	});

	async function send(text: string): Promise<string> {
		const id = `m${++seq}`;
		await router.route({ platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id });
		await router.mailbox(ORIGIN).sweepIdle();
		return store
			.listDeliveries({ originKey: ORIGIN })
			.filter((delivery) => delivery.threadRef === id)
			.map((delivery) => delivery.body)
			.join("\n");
	}

	const prompts = () => drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("prompt:")).length;
	const pin = () => store.getOrigin(ORIGIN)?.model;

	test.each([
		["the config model", DEFAULT],
		["a config model with a thinking suffix", `${DEFAULT}:high`],
	])("a pinned model that is gone is stood in for by %s, and turns keep running", async (_name, configured) => {
		defaultModel = configured;
		store.setOriginSettings(ORIGIN, { model: GONE });
		session(file, GONE);
		router = makeRouter();

		await send("first");
		expect(restored(file)).toBe(DEFAULT);
		expect(prompts()).toBe(1);
		expect(warnings).toEqual([
			`🩹 고정한 모델 ${GONE}이(가) 없어져 대신 ${DEFAULT}(으)로 이어갑니다. 고정은 풀지 않았습니다.`,
		]);
		await send("second");
		expect(prompts()).toBe(2);
		// A restart reads the healed file: the replacement is still explained, not held.
		await router.close();
		router = makeRouter();
		await send("third");
		expect(prompts()).toBe(3);
		expect(pin()).toBe(GONE);
		expect(warnings).toHaveLength(1);
	});

	test("a session model that is gone under a fine pin is healed to the pin", async () => {
		store.setOriginSettings(ORIGIN, { model: SPARE });
		session(file, GONE);
		router = makeRouter();

		await send("go");
		expect(restored(file)).toBe(SPARE);
		expect(prompts()).toBe(1);
		expect(warnings).toEqual([`🩹 세션에 남은 모델 ${GONE}이(가) 없어져 ${SPARE}(으)로 고쳤습니다.`]);
	});

	test("with no candidate left the file stays and the failure is told", async () => {
		defaultModel = GONE;
		store.setOriginSettings(ORIGIN, { model: GONE });
		const before = session(file, GONE);
		router = makeRouter();

		expect(await send("go")).toContain("[turn failed]");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(prompts()).toBe(0);
	});

	test("!model X revives a dead conversation with X and pins it", async () => {
		store.setOriginSettings(ORIGIN, { model: GONE });
		session(file, GONE);
		router = makeRouter();

		expect(await send(`!model ${SPARE}`)).toContain(`모델을 ${SPARE}(으)로 바꿨습니다`);
		expect(restored(file)).toBe(SPARE);
		expect(pin()).toBe(SPARE);
		await send("go");
		expect(prompts()).toBe(1);
	});

	test.each([
		["a fragment with a slash", "fake/bet", SPARE],
		["another letter case", "FAKE/BETA", SPARE],
		["a model omp does not have", "foo/typo", undefined],
	])("!model with %s never stays in the session file", async (_name, arg, chosen) => {
		store.setOriginSettings(ORIGIN, { model: GONE });
		session(file, GONE);
		router = makeRouter();

		const answer = await send(`!model ${arg}`);
		expect(answer).toContain(
			chosen === undefined ? "모델을 하나로 고를 수 없습니다" : `모델을 ${chosen}(으)로 바꿨습니다`,
		);
		expect(restored(file)).toBe(DEFAULT);
		expect(pin()).toBe(chosen ?? GONE);
		await send("go");
		expect(prompts()).toBe(1);
	});

	test("!model with a list number revives with the normal candidates, then picks from the list", async () => {
		store.setOriginSettings(ORIGIN, { model: GONE });
		session(file, GONE);
		router = makeRouter();

		expect(await send("!model 2")).toContain(`모델을 ${SPARE}(으)로 바꿨습니다`);
		expect(restored(file)).toBe(DEFAULT);
		expect(pin()).toBe(SPARE);
		await send("go");
		expect(prompts()).toBe(1);
	});

	test.each([
		["names another model than the file's", "Unknown model other/elsewhere"],
		["is not about a model", "switch_session failed: disk on fire"],
	])("a failure that %s leaves the session file byte for byte", async (_name, message) => {
		store.setOriginSettings(ORIGIN, { model: GONE });
		const before = session(file, SPARE);
		failure = message;
		router = makeRouter();

		expect(await send("go")).toContain("[turn failed]");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(existsSync(join(dir, "backups"))).toBe(false);
	});

	test("!resume of a file whose pinned model is gone resumes it on the config model", async () => {
		router = makeRouter();
		await send("first");
		const picked = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), "..", "e7", "2026_22222222-bbbb.jsonl");
		session(picked, GONE);
		utimesSync(picked, 1_700_000_000, 1_700_000_000);
		store.setOriginSettings(ORIGIN, { model: GONE });
		await send("!resume");

		expect(await send("!resume 1111")).toContain("이어갑니다");
		expect(restored(picked)).toBe(DEFAULT);
		const before = prompts();
		await send("go on");
		expect(prompts()).toBe(before + 1);
		expect(pin()).toBe(GONE);
	});
});
