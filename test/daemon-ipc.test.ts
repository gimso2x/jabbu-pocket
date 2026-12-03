// The daemon's version in the IPC contract: `status` and unknown-op replies name it, so a stale daemon is visible.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { type DaemonIpcHost, handleIpc } from "../src/daemon/daemon-ipc";
import type { DaemonTaskLanding } from "../src/daemon/daemon-task-land";
import { ipcErrorSuffix } from "../src/daemon/ipc";
import { packageVersion } from "../src/daemon/package-version";

describe("daemon IPC version", () => {
	test("packageVersion matches package.json", () => {
		const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
			version?: unknown;
		};
		expect(pkg.version).toBe(packageVersion());
	});

	test("an unknown op names the daemon version", async () => {
		const reply = await handleIpc(
			{} as unknown as DaemonContext,
			{} as unknown as DaemonIpcHost,
			{} as unknown as DaemonTaskLanding,
			{ op: "bogus" },
		);
		expect(reply).toEqual({ ok: false, error: "unknown op", version: packageVersion() });
	});

	test("r45 F2: ipcErrorSuffix names a string version and drops anything else", () => {
		expect(ipcErrorSuffix({ ok: false, error: "unknown op", version: "0.1.0" })).toBe(" (daemon version 0.1.0)");
		expect(ipcErrorSuffix({ ok: false, error: "x" })).toBe("");
		expect(ipcErrorSuffix({ ok: false, version: 3 })).toBe("");
		expect(ipcErrorSuffix("nope")).toBe("");
		expect(ipcErrorSuffix(null)).toBe("");
	});
});
