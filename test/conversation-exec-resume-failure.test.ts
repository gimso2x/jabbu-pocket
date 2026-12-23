import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("!resume that cannot open the picked session", () => {
	const tempDir = useTempDirs();
	const ORIGIN = "discord/dm/200000000000000001";
	const clock = new FakeClock();
	let dir: string;
	let sessionsRoot: string;
	let store: Store;
	let router: OriginRouter;
	let drivers: FakeOmpDriver[];
	let options: () => FakeOmpDriverOptions;
	let sessions: FakeSessionStore;
	let lines: string[];
	let seq = 0;

	beforeEach(() => {
		dir = tempDir("jabbu-resume-fail-");
		sessionsRoot = join(dir, "sessions");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		options = () => ({});
		sessions = new FakeSessionStore();
		lines = [];
		router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			sessionsRoot,
			sessionBackupsRoot: join(dir, "backups"),
			defaultModel: "fake/alpha",
			statusProvider: () => "ok",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, ...options() });
				drivers.push(driver);
				return driver;
			},
		});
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

	/** An older saved session under the epoch dir `e7`, whose last model is `model`. */
	function saved(model = "fake/alpha"): string {
		const epochDir = join(sessionDirFor(sessionsRoot, ORIGIN, 1), "..", "e7");
		mkdirSync(epochDir, { recursive: true });
		const file = join(epochDir, "2026_11111111-aaaa.jsonl");
		const records = [
			{ type: "session", version: 3, id: "11111111-aaaa", timestamp: "2026-10-01T00:00:00Z" },
			{ type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: "old work" }] } },
			{ type: "model_change", id: "b", parentId: "a", model, role: "default" },
		];
		writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
		utimesSync(file, 1_700_000_000, 1_700_000_000);
		return file;
	}

	const pointer = () => {
		const origin = store.getOrigin(ORIGIN);
		return { epoch: origin?.epoch, sessionDir: origin?.sessionDir, sessionFile: origin?.sessionFile };
	};

	for (const [name, failure] of [
		["omp refuses the session", { switchError: new OmpDriverError("rpc_error", "switch failed") }],
		["the child does not start", { startError: new OmpDriverError("not_started", "spawn failed") }],
	] as const) {
		test(`stays on the current session when ${name}`, async () => {
			await send("first");
			saved();
			await send("!resume");
			const before = pointer();
			options = () => failure;
			expect(await send("!resume 1111")).toContain("[turn failed]");
			expect(pointer()).toEqual(before);
			options = () => ({});
			await send("after");
			expect(pointer()).toEqual(before);
			const current = sessions.sessions.get(before.sessionDir ?? "");
			expect(JSON.stringify(current?.entries)).toContain("after");
		});
	}

	test("keeps waiting rows when it fails", async () => {
		await send("first");
		saved();
		await send("!resume");
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "waiting", textRef: "queued", threadRef: "w" });
		options = () => ({ switchError: new OmpDriverError("rpc_error", "switch failed") });
		await router.route({
			platformMessageId: "pick",
			originKey: ORIGIN,
			ownerVerified: true,
			text: "!resume 1111",
			threadRef: "pick",
		});
		expect(store.getInbound("waiting")?.state).not.toBe("discarded");
	});

	test("repairs the picked session, not the current one, when its model is gone, then switches", async () => {
		await send("first");
		const file = saved("gone/model");
		await send("!resume");
		const before = pointer();
		let failures = 1;
		options = () =>
			failures-- > 0 ? { switchError: new OmpDriverError("rpc_error", "Could not restore model: gone/model") } : {};
		expect(await send("!resume 1111")).toContain("이어갑니다");
		expect(lines.filter((line) => line.includes("event=model_file_healed"))).toEqual([expect.stringContaining(file)]);
		expect(pointer()).toEqual({
			epoch: (before.epoch ?? 0) + 1,
			sessionDir: join(file, ".."),
			sessionFile: file,
		});
	});

	test("a failed resume with nothing to repair leaves later repairs to the current session", async () => {
		await send("first");
		const own = join(tempDir("jabbu-resume-own-"), "own.jsonl");
		writeFileSync(own, readFileSync(saved("gone/model"), "utf8"));
		store.pinSessionFile(ORIGIN, own);
		// Already on the default model: there is nothing to repair in the picked file.
		saved("fake/alpha");
		await send("!resume");
		options = () => ({ switchError: new OmpDriverError("rpc_error", "Could not restore model: fake/alpha") });
		expect(await send("!resume 1111")).toContain("[turn failed]");
		let failures = 1;
		options = () =>
			failures-- > 0 ? { switchError: new OmpDriverError("rpc_error", "Could not restore model: gone/model") } : {};
		await send("next");
		expect(lines.filter((line) => line.includes("event=model_file_healed"))).toEqual([expect.stringContaining(own)]);
	});

	test("stays on the current session when the repaired session still does not open", async () => {
		await send("first");
		saved("gone/model");
		await send("!resume");
		const before = pointer();
		options = () => ({ switchError: new OmpDriverError("rpc_error", "Could not restore model: gone/model") });
		expect(await send("!resume 1111")).toContain("[turn failed]");
		expect(pointer()).toEqual(before);
	});
});
