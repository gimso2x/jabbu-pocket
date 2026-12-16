import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_FILE_PATTERN, pruneBackups, retentionDoomed } from "../src/ops/backup";
import { pruneRemoteRetention } from "../src/ops/offsite-retention";
import { sampleCgroupMemory } from "../src/turn/cgroup-memory";

const TODAY_DB = "jabbu-20261216-010101.db";
const TODAY_BUNDLE = "jabbu-bundle-20261216-010101.tar.gz";
const FUTURE_BUNDLE = "jabbu-bundle-20261220-010101.tar.gz";

describe("skipBundle retention", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "qa-aj-backup-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("local prune keeps today's bundle when a future-dated bundle exists and the run only made the db", () => {
		for (const name of [TODAY_DB, TODAY_BUNDLE, FUTURE_BUNDLE]) writeFileSync(join(dir, name), "x");
		pruneBackups(dir, 1, join(dir, TODAY_DB));
		expect(existsSync(join(dir, TODAY_BUNDLE))).toBe(true);
		expect(existsSync(join(dir, FUTURE_BUNDLE))).toBe(false);
	});

	test("without a bundle of the run's day, keep still counts that many bundle days", () => {
		const names = [FUTURE_BUNDLE, "jabbu-bundle-20261215-010101.tar.gz", "jabbu-bundle-20261214-010101.tar.gz"];
		expect(retentionDoomed(names, 2, [TODAY_DB], BUNDLE_FILE_PATTERN)).toEqual(["jabbu-bundle-20261214-010101.tar.gz"]);
	});

	test("remote retention follows the same rule", async () => {
		const names = [TODAY_DB, TODAY_BUNDLE, FUTURE_BUNDLE];
		const commands: string[] = [];
		const result = await pruneRemoteRetention({
			remote: async (command) => {
				commands.push(command);
				return { code: 0, stdout: command.startsWith("ls") ? names.join("\n") : "", stderr: "" } as never;
			},
			dir: "/r",
			keep: 1,
			guarded: [TODAY_DB],
			describe: () => "failed",
		});
		expect(result.removed).toEqual([FUTURE_BUNDLE]);
	});
});

describe("hybrid cgroup", () => {
	const V2 = "29 23 0:26 / /sys/fs/cgroup/unified rw - cgroup2 cgroup2 rw";
	const V1 = "25 23 0:22 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory";
	const world = (tree: Record<string, string>) => (path: string) => {
		const text = tree[path];
		if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
		return text;
	};
	const base = {
		"/proc/self/cgroup": "12:memory:/app\n0::/app",
		"/proc/self/mountinfo": `${V2}\n${V1}`,
		"/sys/fs/cgroup/memory/app/memory.limit_in_bytes": "1000",
		"/sys/fs/cgroup/memory/app/memory.usage_in_bytes": "250",
		"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
		"/sys/fs/cgroup/memory/memory.usage_in_bytes": "250",
	};

	test("v2 without memory files falls back to the v1 limit", () => {
		const result = sampleCgroupMemory(world(base));
		expect(result.version).toBe(1);
		expect(result.incomplete).toBe(false);
		expect(result.hard?.freePct).toBeCloseTo(75);
	});

	test("v2 memory.max unlimited falls back to the v1 limit", () => {
		const result = sampleCgroupMemory(
			world({
				...base,
				"/sys/fs/cgroup/unified/app/memory.max": "max",
				"/sys/fs/cgroup/unified/app/memory.high": "max",
				"/sys/fs/cgroup/unified/app/memory.current": "100",
			}),
		);
		expect(result.version).toBe(1);
		expect(result.incomplete).toBe(false);
		expect(result.hard?.freePct).toBeCloseTo(75);
	});

	test("v2 with a real limit is not replaced by v1", () => {
		const result = sampleCgroupMemory(
			world({
				...base,
				"/sys/fs/cgroup/unified/app/memory.max": "400",
				"/sys/fs/cgroup/unified/app/memory.high": "max",
				"/sys/fs/cgroup/unified/app/memory.current": "300",
			}),
		);
		expect(result.version).toBe(2);
		expect(result.hard?.freePct).toBeCloseTo(25);
	});
});
