import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reapStaleBackupTmps } from "../src/ops/backup-reap";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-reap-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const age = (path: string, hours: number): void => {
	const past = new Date(Date.now() - hours * 60 * 60 * 1000);
	utimesSync(path, past, past);
};

describe("reapStaleBackupTmps", () => {
	test("removes stale migration-check scratch dirs and keeps young ones (r43 F7)", () => {
		const staleApply = join(dir, "jabbu-apply-schema-ABCDEF");
		const staleRestore = join(dir, "jabbu-restore-migrate-abcdef");
		const young = join(dir, "jabbu-apply-schema-123456");
		const lookalike = join(dir, "jabbu-apply-schema-");
		for (const d of [staleApply, staleRestore, young, lookalike]) mkdirSync(d);
		writeFileSync(join(staleApply, "jabbu.db"), "ledger-bytes");
		writeFileSync(join(staleRestore, "jabbu.db"), "ledger-bytes");
		age(staleApply, 2);
		age(staleRestore, 2);
		const removed = reapStaleBackupTmps(dir);
		expect(removed.sort()).toEqual([staleApply, staleRestore].sort());
		expect(existsSync(staleApply)).toBe(false);
		expect(existsSync(staleRestore)).toBe(false);
		expect(existsSync(young)).toBe(true);
		expect(existsSync(lookalike)).toBe(true);
	});

	test("still removes stale backup tmps (r34 F7)", () => {
		const tmp = join(dir, "jabbu-20261111-043000.db.tmp-12345678-1234-1234-1234-123456789012");
		writeFileSync(tmp, "partial");
		age(tmp, 2);
		expect(reapStaleBackupTmps(dir)).toEqual([tmp]);
		expect(existsSync(tmp)).toBe(false);
	});

	test("removes stale restore tmps and their sidecars, keeps young ones and look-alikes (r57 F1)", () => {
		const uuid = "12345678-1234-1234-1234-123456789012";
		const tmp = join(dir, `jabbu.db.restore-${uuid}.tmp`);
		const sidecars = [`${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`];
		const young = join(dir, "jabbu.db.restore-87654321-4321-4321-4321-210987654321.tmp");
		const lookalike = join(dir, "jabbu.db.restore-not-a-uuid.tmp");
		for (const path of [tmp, ...sidecars, young, lookalike]) writeFileSync(path, "partial");
		for (const path of [tmp, ...sidecars]) age(path, 2);
		expect(reapStaleBackupTmps(dir).sort()).toEqual([tmp, ...sidecars].sort());
		for (const path of [tmp, ...sidecars]) expect(existsSync(path)).toBe(false);
		expect(existsSync(young)).toBe(true);
		expect(existsSync(lookalike)).toBe(true);
	});
});
