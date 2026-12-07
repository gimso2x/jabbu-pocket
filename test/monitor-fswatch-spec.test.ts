import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchGuardOf } from "../src/monitors/fs-watch-spec";
import { openMonitorLedger } from "../src/monitors/ledger";
import { exportMonitors } from "../src/monitors/portable";
import { MonitorSpecError, mergeMonitorSpec, parseMonitorSpec } from "../src/monitors/spec";
import { parseStoredTrigger } from "../src/monitors/stored-trigger";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A fake user home with a bot home and a workspace inside it, and a sibling directory outside the home. */
function layout() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-fswatch-spec-")));
	cleanups.push(() => rmSync(base, { recursive: true, force: true }));
	const userHome = join(base, "home");
	const botHome = join(userHome, ".bot");
	const workspaceDir = join(botHome, "workspace");
	const outside = join(base, "outside");
	const dirs = {
		project: join(userHome, "project"),
		inWorkspace: join(workspaceDir, "notes"),
		secrets: join(botHome, "secrets", "x"),
		botOther: join(botHome, "other"),
		ssh: join(userHome, ".ssh", "x"),
		outside,
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	const file = join(userHome, "file.txt");
	writeFileSync(file, "x");
	const link = join(userHome, "link");
	symlinkSync(outside, link);
	const guard = watchGuardOf({ homeDir: botHome, workspaceDir, userHome });
	const ctx = { scriptsRoot: join(botHome, "scripts"), workspaceDir, defaultTimezone: "UTC", watch: guard };
	return { base, userHome, botHome, workspaceDir, dirs, file, link, ctx };
}

const spec = (trigger: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	name: "watch",
	instruction: "look",
	trigger: { kind: "fswatch", ...trigger },
	...extra,
});

describe("fswatch trigger validation", () => {
	test("accepts a directory under the home and one in the workspace, defaulting the debounce", () => {
		const { dirs, ctx } = layout();
		const plain = parseMonitorSpec(spec({ root: dirs.project }), ctx);
		expect(plain.trigger).toEqual({ kind: "fswatch", root: dirs.project, debounceMs: 10_000 });
		const inWorkspace = parseMonitorSpec(spec({ root: dirs.inWorkspace, debounceMs: 1000 }), ctx);
		expect(inWorkspace.trigger).toEqual({ kind: "fswatch", root: dirs.inWorkspace, debounceMs: 1000 });
		expect(parseMonitorSpec(spec({ root: dirs.project, debounceMs: 300_000 }), ctx).trigger).toMatchObject({
			debounceMs: 300_000,
		});
	});

	test("accepts deliver verbatim", () => {
		const { dirs, ctx } = layout();
		expect(parseMonitorSpec(spec({ root: dirs.project }, { deliver: "verbatim" }), ctx).deliver).toBe("verbatim");
	});

	test("refuses roots outside the allowed area", () => {
		const { userHome, botHome, dirs, file, link, base, ctx } = layout();
		const refused: Array<[string, string, RegExp]> = [
			["relative path", "project", /absolute/],
			["a file", file, /directory/],
			["a missing path", join(userHome, "missing"), /cannot be read/],
			["the home itself", userHome, /inside your home/],
			["the filesystem root", "/", /inside your home/],
			["a directory outside the home", dirs.outside, /inside your home/],
			["the bot home secrets", dirs.secrets, /protected/],
			["a credential store", dirs.ssh, /protected/],
			["the bot home outside the workspace", dirs.botOther, /bot home/],
			["the bot home itself", botHome, /bot home/],
			["a symlink leading out of the home", link, /inside your home/],
			["a directory beside the home", base, /inside your home/],
		];
		for (const [, root, reason] of refused) {
			const attempt = () => parseMonitorSpec(spec({ root }), ctx);
			expect(attempt).toThrow(MonitorSpecError);
			expect(attempt).toThrow(reason);
		}
	});

	test("refuses a bad debounce and unknown fields", () => {
		const { dirs, ctx } = layout();
		for (const debounceMs of [999, 300_001, 1.5, "x"]) {
			expect(() => parseMonitorSpec(spec({ root: dirs.project, debounceMs }), ctx)).toThrow(
				"trigger.debounceMs must be an integer between 1000 and 300000",
			);
		}
		expect(() => parseMonitorSpec(spec({ root: dirs.project, recursive: true }), ctx)).toThrow(
			'trigger: unknown field "recursive"',
		);
		expect(() => parseMonitorSpec(spec({}), ctx)).toThrow(/trigger\.root must be an absolute path/);
	});

	test("a context without a watch guard (the chat tool) refuses fswatch", () => {
		const { dirs, ctx } = layout();
		const { watch: _watch, ...toolCtx } = ctx;
		expect(() => parseMonitorSpec(spec({ root: dirs.project }), toolCtx)).toThrow(
			'trigger.kind "fswatch" is not available here',
		);
	});

	test("the protected list is recomputed on every call", () => {
		const { userHome, botHome, workspaceDir, dirs } = layout();
		let extra: string[] = [];
		const guard = watchGuardOf({ homeDir: botHome, workspaceDir, userHome, extraForbiddenPaths: () => extra });
		const ctx = { scriptsRoot: join(botHome, "scripts"), defaultTimezone: "UTC", watch: guard };
		expect(parseMonitorSpec(spec({ root: dirs.project }), ctx).trigger.kind).toBe("fswatch");
		extra = [dirs.project];
		expect(() => parseMonitorSpec(spec({ root: dirs.project }), ctx)).toThrow(/protected/);
	});

	test("update inherits root and debounceMs", () => {
		const { dirs, ctx } = layout();
		const current = parseMonitorSpec(spec({ root: dirs.project, debounceMs: 5000 }), ctx);
		const slower = mergeMonitorSpec(current, { trigger: { debounceMs: 20_000 } }, ctx);
		expect(slower.trigger).toEqual({ kind: "fswatch", root: dirs.project, debounceMs: 20_000 });
		const moved = mergeMonitorSpec(current, { trigger: { root: dirs.inWorkspace } }, ctx);
		expect(moved.trigger).toEqual({ kind: "fswatch", root: dirs.inWorkspace, debounceMs: 5000 });
		expect(mergeMonitorSpec(current, { overlap: "skip" }, ctx).trigger).toEqual(current.trigger);
	});
});

describe("fswatch rows in the ledger", () => {
	test("parseStoredTrigger keeps the removed kinds unsupported and reads fswatch as supported", () => {
		expect(parseStoredTrigger(JSON.stringify({ kind: "watcher", root: "/x", debounceMs: 250 }))).toEqual({
			kind: "unsupported",
			was: "watcher",
		});
		expect(parseStoredTrigger(JSON.stringify({ kind: "webhook", id: "a" }))).toEqual({
			kind: "unsupported",
			was: "webhook",
		});
		const stored = { kind: "fswatch" as const, root: "/x", debounceMs: 2000 };
		expect(parseStoredTrigger(JSON.stringify(stored))).toEqual(stored);
	});

	test("monitors export writes an fswatch row and warns when root is outside workspace", () => {
		const { base, dirs, workspaceDir, ctx } = layout();
		const ledger = openMonitorLedger(join(base, "jabbu.db"));
		cleanups.push(() => ledger.close());
		ledger.addMonitor(parseMonitorSpec(spec({ root: dirs.project }), ctx));
		const dir = join(base, "export");
		const result = exportMonitors(ledger, dir, { scriptsRoot: ctx.scriptsRoot, workspaceDir, defaultTimezone: "UTC" });
		expect(result.written).toBe(1);
		expect(result.warnings).toEqual([
			`watch: path outside the scripts dir and the workspace kept as is: ${dirs.project}`,
		]);
	});
});
