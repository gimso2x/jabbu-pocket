import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOriginSettings } from "../src/core/mailbox-settings";
import { openBotStore } from "../src/core/origin";
import { createLogger } from "../src/log";
import { FakeOmpDriver } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000001";

describe("applyOriginSettings", () => {
	let dir: string;
	let store: Store;
	let lines: string[];
	const clock = { now: () => 1_000_000 };

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-settings-"));
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		lines = [];
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("a persisted thinking the model does not offer only warns and keeps the previous level", async () => {
		store.ensureOrigin(ORIGIN, join(dir, "sessions"));
		const origin = store.setOriginSettings(ORIGIN, { thinking: "xhigh" });
		const driver = new FakeOmpDriver({ thinkingLevels: ["off", "low"] });
		await driver.start();
		try {
			const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
			await applyOriginSettings({ driver, store, originKey: ORIGIN, origin, defaultModel: undefined, log });
			expect(lines.some((line) => line.includes("thinking_apply_failed"))).toBe(true);
			expect((await driver.state()).thinking).toBe("medium");
			expect(driver.calls).not.toContain("setThinking:xhigh");
		} finally {
			await driver.stop();
		}
	});
});
