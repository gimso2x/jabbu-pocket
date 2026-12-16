import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const tempDirs: string[] = [];
const FAKE_SCRIPT = join(import.meta.dir, "helpers", "fake-agy.ts");
afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A started driver whose agy children turn "deaf" (config changes are not applied) once `deafFlag` exists. */
async function startDriver() {
	const root = trackedTempDir(tempDirs, "jabbu-agy-ptr-");
	mkdirSync(join(root, "bin"));
	const sessionDir = join(root, "sessions", "e1");
	const deafFlag = join(root, "deaf");
	const executable = join(root, "bin", "agy");
	writeFileSync(
		executable,
		`#!/bin/sh\n[ -e "${deafFlag}" ] && export FAKE_AGY_DEAF_CONFIG=1\nexec "${process.execPath}" "${FAKE_SCRIPT}" "$@"\n`,
	);
	chmodSync(executable, 0o755);
	const driver = new AgyOmpDriver({
		agyExecutable: executable,
		cwd: join(root, "workspace"),
		sessionDir,
		startupTimeoutMs: 10_000,
		// The fake starts on another model, so every launch must change it: a deaf child fails the config step.
		model: "gemini-3.8-flash",
		env: { FAKE_AGY_LOG: join(root, "fake-agy.log") },
		baseEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
	});
	await driver.start();
	const pointerPath = join(sessionDir, "agy-conversation.json");
	return {
		driver,
		pointer: () => readFileSync(pointerPath, "utf8"),
		goDeaf: () => writeFileSync(deafFlag, ""),
		goLive: () => rmSync(deafFlag),
	};
}

describe("agy keeps the old session when the config step after session/new|load fails", () => {
	test("session/new then a refused config leaves the pointer and the session on the old conversation", async () => {
		const ctx = await startDriver();
		const { driver } = ctx;
		const old = (await driver.openSession()).sessionId;
		const pointerBefore = ctx.pointer();
		expect(JSON.parse(pointerBefore)).toMatchObject({ conversationId: old });

		ctx.goDeaf();
		await expect(driver.newSession()).rejects.toThrow(/agy acp start failed.*did not apply model/);
		expect(ctx.pointer()).toBe(pointerBefore);

		ctx.goLive();
		const reopened = await driver.openSession();
		expect(reopened).toEqual({ resumed: true, sessionId: old });
		await driver.stop();
	});

	test("session/load of another conversation then a refused config keeps the old pointer", async () => {
		const ctx = await startDriver();
		const { driver } = ctx;
		const old = (await driver.openSession()).sessionId;
		const pointerBefore = ctx.pointer();

		ctx.goDeaf();
		await expect(driver.switchSession("fake-other-conversation-1234")).rejects.toThrow(
			/agy acp start failed.*did not apply model/,
		);
		expect(ctx.pointer()).toBe(pointerBefore);

		ctx.goLive();
		expect(await driver.openSession()).toEqual({ resumed: true, sessionId: old });
		await driver.stop();
	});

	test("a successful switch still moves the pointer to the loaded conversation", async () => {
		const ctx = await startDriver();
		const { driver } = ctx;
		await driver.openSession();
		expect(await driver.switchSession("fake-other-conversation-1234")).toEqual({ cancelled: false, resumed: true });
		expect(JSON.parse(ctx.pointer())).toMatchObject({ conversationId: "fake-other-conversation-1234" });
		await driver.stop();
	});
});
