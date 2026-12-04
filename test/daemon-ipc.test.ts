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

	test("live op reports whether a turn runs, even with an empty view (r48 W-F2)", async () => {
		const host = {} as unknown as DaemonIpcHost;
		const landing = {} as unknown as DaemonTaskLanding;
		const view = { seq: 1, inboundId: "m1" };
		const ctx = (live: unknown, busy: string[]) =>
			({ router: { liveView: () => live, busyOrigins: () => busy } }) as unknown as DaemonContext;
		expect(await handleIpc(ctx(null, ["discord/ch/1"]), host, landing, { op: "live", origin: "discord/ch/1" })).toEqual(
			{
				ok: true,
				live: null,
				running: true,
			},
		);
		expect(await handleIpc(ctx(view, ["discord/ch/1"]), host, landing, { op: "live", origin: "discord/ch/1" })).toEqual(
			{
				ok: true,
				live: view,
				running: true,
			},
		);
		expect(await handleIpc(ctx(null, []), host, landing, { op: "live", origin: "discord/ch/1" })).toEqual({
			ok: true,
			live: null,
			running: false,
		});
		expect(
			await handleIpc({} as unknown as DaemonContext, host, landing, { op: "live", origin: "discord/ch/1" }),
		).toEqual({ ok: true, live: null, running: false });
		expect(await handleIpc(ctx(null, []), host, landing, { op: "live" })).toEqual({
			ok: true,
			live: null,
			running: false,
		});
	});

	test("drain_cut_status reports the last cut for its stamp, null otherwise (r45 F1)", async () => {
		const ctx = {
			lastDrainCut: { applyStamp: "20261125-000000", opRefs: 1, approvals: 2 },
		} as unknown as DaemonContext;
		const host = {} as unknown as DaemonIpcHost;
		const landing = {} as unknown as DaemonTaskLanding;
		expect(await handleIpc(ctx, host, landing, { op: "drain_cut_status", applyStamp: "20261125-000000" })).toEqual({
			ok: true,
			cut: { applyStamp: "20261125-000000", opRefs: 1, approvals: 2 },
		});
		expect(await handleIpc(ctx, host, landing, { op: "drain_cut_status", applyStamp: "other" })).toEqual({
			ok: true,
			cut: null,
		});
		expect(
			await handleIpc({} as unknown as DaemonContext, host, landing, {
				op: "drain_cut_status",
				applyStamp: "20261125-000000",
			}),
		).toEqual({ ok: true, cut: null });
	});

	test("drain_cut still routes to the daemon with its stamp", async () => {
		const calls: string[] = [];
		const host = {
			drainCut: async (applyStamp: string) => {
				calls.push(applyStamp);
				return { ok: true, opRefs: 1, approvals: 0 };
			},
		} as unknown as DaemonIpcHost;
		expect(
			await handleIpc({} as unknown as DaemonContext, host, {} as unknown as DaemonTaskLanding, {
				op: "drain_cut",
				applyStamp: "s1",
			}),
		).toEqual({ ok: true, opRefs: 1, approvals: 0 });
		expect(calls).toEqual(["s1"]);
	});
});
