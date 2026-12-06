import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import { syncProfile } from "../src/cli/omp-sync";
import { assertProp } from "./helpers/prop";

function sqlite(path: string, value: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const db = new Database(path, { create: true });
	db.run("CREATE TABLE IF NOT EXISTS m (v TEXT)");
	db.run("INSERT INTO m VALUES (?)", [value]);
	db.close();
}

const rows = (path: string): string[] => {
	const db = new Database(path, { readonly: true });
	try {
		return db
			.query<{ v: string }, []>("SELECT v FROM m ORDER BY rowid")
			.all()
			.map((r) => r.v);
	} finally {
		db.close();
	}
};

const dbName = fc.constantFrom("mnemopi.db", "extra.db", "archive.db");
const bankSpec = fc.record({
	name: fc.constantFrom("b1", "b2", "b3", "b4"),
	dbs: fc.uniqueArray(dbName, { minLength: 1, maxLength: 3 }),
	kind: fc.constantFrom("dir", "link", "broken"),
});

describe("omp sync memory properties (real files under tmpdir)", () => {
	test("every source bank db reaches the profile, including dbs gained later and symlinked banks (r52 F6+F7)", () => {
		assertProp(
			fc.property(
				fc.uniqueArray(bankSpec, { selector: (b) => b.name, minLength: 1, maxLength: 3 }),
				fc.constantFrom("mnemopi.db", "extra.db", "archive.db"),
				(banks, newDbName) => {
					const root = mkdtempSync(join(tmpdir(), "jabbu-prop-omp-memory-"));
					try {
						const source = join(root, "src");
						const target = join(root, "dst");
						sqlite(join(source, "memories", "mnemopi", "mnemopi.db"), "owner-1");
						mkdirSync(join(source, "memories", "mnemopi", "banks"), { recursive: true });
						const liveBanks = new Map<string, string[]>();
						for (const bank of banks) {
							const srcBank = join(source, "memories", "mnemopi", "banks", bank.name);
							if (bank.kind === "broken") {
								symlinkSync(join(root, "nowhere"), srcBank);
								continue;
							}
							const real = bank.kind === "link" ? join(root, "real", bank.name) : srcBank;
							for (const db of bank.dbs) sqlite(join(real, db), `${bank.name}/${db}`);
							if (bank.kind === "link") symlinkSync(real, srcBank);
							liveBanks.set(bank.name, [...bank.dbs]);
						}
						const first = syncProfile({ source, target, userHome: root, init: true });
						for (const [name, dbs] of liveBanks)
							for (const db of dbs)
								expect(rows(join(target, "memories", "mnemopi", "banks", name, db))).toEqual([`${name}/${db}`]);
						for (const bank of banks)
							if (bank.kind === "broken") {
								expect(first.warnings).toContain(`skipped symlinked bank ${bank.name}`);
								expect(existsSync(join(target, "memories", "mnemopi", "banks", bank.name))).toBe(false);
							}
						// A bank gains a second db after the first --init; a bot row in an existing db survives.
						const gain = [...liveBanks.entries()].find(([, dbs]) => !dbs.includes(newDbName));
						if (gain !== undefined) {
							const [gainName, gainDbs] = gain;
							sqlite(join(source, "memories", "mnemopi", "banks", gainName, newDbName), `${gainName}/${newDbName}`);
							sqlite(join(target, "memories", "mnemopi", "banks", gainName, gainDbs[0] as string), "bot-row");
							const second = syncProfile({ source, target, userHome: root, init: true });
							expect(rows(join(target, "memories", "mnemopi", "banks", gainName, newDbName))).toEqual([
								`${gainName}/${newDbName}`,
							]);
							expect(rows(join(target, "memories", "mnemopi", "banks", gainName, gainDbs[0] as string))).toContain(
								"bot-row",
							);
							expect(second.changed).toContain("copied memories/mnemopi (banks=1)");
						}
						// The sync converges: a later --init has nothing to do.
						expect(syncProfile({ source, target, userHome: root, init: true }).changed).toEqual([]);
					} finally {
						rmSync(root, { recursive: true, force: true });
					}
				},
			),
			25,
		);
	}, 60000);

	test("a destination main db is kept when valid, recovered when corrupt, and never silently overwritten on an I/O error (r52 F5)", () => {
		assertProp(
			fc.property(fc.constantFrom("valid", "corrupt", "empty", "directory"), (state) => {
				const root = mkdtempSync(join(tmpdir(), "jabbu-prop-omp-memory-"));
				try {
					const source = join(root, "src");
					const target = join(root, "dst");
					sqlite(join(source, "memories", "mnemopi", "mnemopi.db"), "owner-1");
					syncProfile({ source, target, userHome: root, init: true });
					const dstMain = join(target, "memories", "mnemopi", "mnemopi.db");
					sqlite(dstMain, "bot-1");
					if (state === "corrupt") writeFileSync(dstMain, "not a database");
					else if (state === "empty") writeFileSync(dstMain, "");
					else if (state === "directory") {
						// Non-empty: an empty directory reports size 0 on some filesystems, so dbValid's
						// 0-byte check would return false before the open ever throws.
						rmSync(dstMain);
						mkdirSync(dstMain);
						writeFileSync(join(dstMain, "keep.txt"), "keep\n");
					}
					if (state === "directory") {
						expect(() => syncProfile({ source, target, userHome: root, init: true })).toThrow("disk I/O error");
						expect(lstatSync(dstMain).isDirectory()).toBe(true);
					} else {
						const result = syncProfile({ source, target, userHome: root, init: true });
						if (state === "valid") {
							expect(rows(dstMain)).toEqual(["owner-1", "bot-1"]);
							expect(result.changed).not.toContain("copied memories/mnemopi (banks=0)");
						} else {
							expect(rows(dstMain)).toEqual(["owner-1"]);
						}
					}
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}),
			25,
		);
	}, 30000);
});
