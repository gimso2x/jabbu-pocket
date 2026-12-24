import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import * as fc from "fast-check";
import { syncProfile } from "../src/cli/omp-sync";
import { mirror, remove, SKIPPED_NAME } from "../src/cli/omp-sync-mirror";
import { createWalkBudget, type SyncContext, SyncWalkLimitError } from "../src/cli/omp-sync-partial";
import { skillTreesDiffer } from "../src/cli/omp-sync-trees";
import { assertProp } from "./helpers/prop";

const LOGIN_LINKS = ["agent.db", "agent.db-shm", "agent.db-wal"] as const;

function put(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

/** Whether `inner` is `outer` itself or sits inside it (mirrors the sync's own guard, independently). */
function isSameOrInside(inner: string, outer: string): boolean {
	return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

describe("omp sync profile properties (real files under tmpdir)", () => {
	test("syncProfile refuses exactly when source and target are the same or one contains the other (r52 F8)", () => {
		const relPath = fc.array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 3 });
		assertProp(
			fc.property(relPath, relPath, (aParts, bParts) => {
				const root = mkdtempSync(join(tmpdir(), "jabbu-prop-omp-sync-"));
				try {
					const source = join(root, ...aParts);
					const target = join(root, ...bParts);
					const refused =
						isSameOrInside(resolve(source), resolve(target)) || isSameOrInside(resolve(target), resolve(source));
					mkdirSync(source, { recursive: true });
					put(join(source, "RULES.md"), "rules\n");
					if (refused) {
						expect(() => syncProfile({ source, target })).toThrow("must not be the same or contain each other");
						// The login loop never ran: no login link was created in the target, and nothing was
						// mirrored into it either (when the two are distinct dirs — for the same dir, the
						// RULES.md the test planted is already there).
						expect(existsSync(join(target, "agent.db"))).toBe(false);
						if (resolve(source) !== resolve(target)) expect(existsSync(join(target, "RULES.md"))).toBe(false);
					} else {
						const result = syncProfile({ source, target });
						expect(existsSync(target)).toBe(true);
						expect(lstatSync(join(target, "agent.db")).isSymbolicLink()).toBe(true);
						expect(result.changed).toContain(`linked agent.db -> ${join(source, "agent.db")}`);
					}
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}),
			25,
		);
	});

	test("login links land atomically for every pre-existing entry kind (r52 F3)", () => {
		const linkState = fc.constantFrom("missing", "file", "stray-link", "directory") as fc.Arbitrary<
			"missing" | "file" | "stray-link" | "directory"
		>;
		assertProp(
			fc.property(fc.record({ db: linkState, shm: linkState, wal: linkState }), (states) => {
				const root = mkdtempSync(join(tmpdir(), "jabbu-prop-omp-sync-"));
				try {
					const source = join(root, "src");
					const target = join(root, "dst");
					mkdirSync(source, { recursive: true });
					mkdirSync(target, { recursive: true });
					for (const name of LOGIN_LINKS) put(join(source, name), "login\n");
					const victim = join(root, "victim.txt");
					writeFileSync(victim, "victim\n");
					const kinds = [states.db, states.shm, states.wal];
					LOGIN_LINKS.forEach((name, i) => {
						const link = join(target, name);
						if (kinds[i] === "file") writeFileSync(link, "stale copy\n");
						else if (kinds[i] === "stray-link") symlinkSync(victim, link);
						else if (kinds[i] === "directory") {
							mkdirSync(join(link, "sub"), { recursive: true });
							writeFileSync(join(link, "sub", "keep.txt"), "keep\n");
						}
					});
					const result = syncProfile({ source, target });
					LOGIN_LINKS.forEach((name, i) => {
						const link = join(target, name);
						if (kinds[i] === "directory") {
							expect(lstatSync(link).isDirectory()).toBe(true);
							expect(readFileSync(join(link, "sub", "keep.txt"), "utf8")).toBe("keep\n");
							expect(result.warnings.some((w) => w.startsWith(`${name} is a directory`))).toBe(true);
							expect(result.changed).not.toContain(`linked ${name} -> ${join(source, name)}`);
						} else {
							expect(lstatSync(link).isSymbolicLink()).toBe(true);
							expect(readlinkSync(link)).toBe(join(source, name));
						}
					});
					expect(readFileSync(victim, "utf8")).toBe("victim\n");
					expect(readdirSync(target).filter((n) => n.includes(".tmp-"))).toEqual([]);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}),
			25,
		);
	});

	test("a non-directory profile skill entry is repaired, never wedged on the snapshot (r52 F4)", () => {
		const skillEntry = fc.constantFrom("file", "symlink", "dir") as fc.Arbitrary<"file" | "symlink" | "dir">;
		assertProp(
			fc.property(skillEntry, (kind) => {
				const root = mkdtempSync(join(tmpdir(), "jabbu-prop-omp-sync-"));
				try {
					const source = join(root, "src");
					const target = join(root, "dst");
					put(join(source, "managed-skills", "m1", "SKILL.md"), "m1 v2\n");
					const later = new Date(Date.now() + 60_000);
					utimesSync(join(source, "managed-skills", "m1", "SKILL.md"), later, later);
					const dstSkill = join(target, "managed-skills", "m1");
					const victim = join(root, "victim");
					mkdirSync(victim);
					writeFileSync(join(victim, "keep.txt"), "keep\n");
					if (kind === "file") put(dstSkill, "not a skill\n");
					else if (kind === "symlink") {
						mkdirSync(join(target, "managed-skills"), { recursive: true });
						symlinkSync(victim, dstSkill);
					} else put(join(dstSkill, "SKILL.md"), "m1 v1\n");
					const result = syncProfile({ source, target });
					expect(lstatSync(dstSkill).isDirectory()).toBe(true);
					expect(lstatSync(dstSkill).isSymbolicLink()).toBe(false);
					expect(readFileSync(join(dstSkill, "SKILL.md"), "utf8")).toBe("m1 v2\n");
					expect(result.warnings.some((w) => w.includes("could not snapshot"))).toBe(false);
					expect(readFileSync(join(victim, "keep.txt"), "utf8")).toBe("keep\n");
					expect(readdirSync(victim)).toEqual(["keep.txt"]);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}),
			25,
		);
	});
});

type Node =
	| { k: "file"; content: string; exec: boolean }
	| { k: "link"; broken: boolean }
	| { k: "dir"; entries: Array<[string, Node]> };

const name = fc.constantFrom("a", "b", "c", "notes.md", "x.bak", "y.bak-1", "d.bakery");
const entries = (node: fc.Arbitrary<Node>): fc.Arbitrary<Array<[string, Node]>> =>
	fc.uniqueArray(fc.tuple(name, node), { selector: (e) => e[0], maxLength: 4 });
const { tree } = fc.letrec<{ tree: Node; node: Node }>((tie) => ({
	node: fc.oneof(
		{ depthSize: "small", withCrossShrink: true },
		fc.record({ k: fc.constant("file" as const), content: fc.string({ maxLength: 40 }), exec: fc.boolean() }),
		fc.record({ k: fc.constant("link" as const), broken: fc.boolean() }),
		fc.record({ k: fc.constant("dir" as const), entries: entries(tie("node")) }),
	),
	tree: fc.record({ k: fc.constant("dir" as const), entries: entries(tie("node")) }),
}));
// Profile-only additions: `p_*` names the source never has, at the root or inside a source directory.
const profileOnly = fc.array(
	fc.record({
		dir: fc.nat(8),
		name: fc.constantFrom("p_one", "p_two", "p_three.bak", "p_four.md"),
		content: fc.string({ maxLength: 20 }),
	}),
	{ maxLength: 5 },
);
// Stale copies of managed files in the profile: right path, wrong content.
const stale = fc.array(fc.record({ pick: fc.nat(30), content: fc.string({ maxLength: 20 }) }), { maxLength: 6 });

interface Layout {
	root: string;
	src: string;
	dst: string;
	outside: string;
}

function build(path: string, node: Node, outside: string, files: string[], dirs: string[], rel: string): void {
	if (node.k === "file") {
		writeFileSync(path, node.content);
		chmodSync(path, node.exec ? 0o755 : 0o644);
		files.push(rel);
	} else if (node.k === "link") {
		symlinkSync(node.broken ? join(outside, "missing") : join(outside, "target"), path);
	} else {
		if (rel !== "") mkdirSync(path);
		dirs.push(rel);
		for (const [child, sub] of node.entries)
			build(join(path, child), sub, outside, files, dirs, rel === "" ? child : `${rel}/${child}`);
	}
}

/** Every entry under `dir` as `relpath -> kind:mode:content-or-link-target`, links not followed. */
function snapshot(dir: string, rel = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of readdirSync(dir).sort()) {
		const path = join(dir, entry);
		const here = rel === "" ? entry : `${rel}/${entry}`;
		const st = lstatSync(path);
		if (st.isSymbolicLink()) out.set(here, `link:${readlinkSync(path)}`);
		else if (st.isDirectory()) {
			out.set(here, `dir:${st.mode & 0o777}`);
			for (const [k, v] of snapshot(path, here)) out.set(k, v);
		} else out.set(here, `file:${st.mode & 0o777}:${readFileSync(path).toString("base64")}`);
	}
	return out;
}

/** The managed (non-skipped, non-link) paths of the source with their expected snapshot lines. */
function expectedManaged(src: string, outside: string, rel = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of readdirSync(src).sort()) {
		if (SKIPPED_NAME.test(entry)) continue;
		const path = join(src, entry);
		const here = rel === "" ? entry : `${rel}/${entry}`;
		const st = lstatSync(path);
		if (st.isSymbolicLink()) {
			// A live link is re-created as an absolute link to its real target; a broken one is skipped.
			if (realpathOrUndefined(path) !== undefined) out.set(here, `link:${realpathSync(join(outside, "target"))}`);
		} else if (st.isDirectory()) {
			out.set(here, `dir:${st.mode & 0o777}`);
			for (const [k, v] of expectedManaged(path, outside, here)) out.set(k, v);
		} else out.set(here, `file:${st.mode & 0o777}:${readFileSync(path).toString("base64")}`);
	}
	return out;
}

function realpathOrUndefined(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

const context = (): SyncContext => ({ dryRun: false, result: { changed: [], warnings: [] }, now: () => 0 });
const keepProfileOnly = (_child: string, inSrc: boolean): boolean => !inSrc;

describe("omp sync mirror properties (real files under tmpdir)", () => {
	test("a mirror is idempotent, makes managed entries equal the source and keeps profile-only entries", () => {
		assertProp(
			fc.property(tree, profileOnly, stale, (srcTree, extras, staleCopies) => {
				const root = mkdtempSync(join(tmpdir(), "jabbu-prop-mirror-"));
				try {
					const layout: Layout = {
						root,
						src: join(root, "src"),
						dst: join(root, "dst"),
						outside: join(root, "outside"),
					};
					mkdirSync(layout.src);
					mkdirSync(layout.dst);
					mkdirSync(layout.outside);
					writeFileSync(join(layout.outside, "target"), "outside");
					const [files, dirs]: [string[], string[]] = [[], []];
					build(layout.src, srcTree, layout.outside, files, dirs, "");
					// Profile-side state: stale copies of managed files, p_* entries, and a backup the mirror must not touch.
					for (const { pick, content } of staleCopies) {
						const file = files[pick % Math.max(files.length, 1)];
						if (file === undefined || SKIPPED_NAME.test(file.split("/").at(-1) ?? "")) continue;
						const parts = file.split("/");
						mkdirSync(join(layout.dst, ...parts.slice(0, -1)), { recursive: true });
						writeFileSync(join(layout.dst, file), content);
					}
					const kept = new Map<string, string>();
					writeFileSync(join(layout.dst, "profile.bak"), "backup");
					kept.set(
						"profile.bak",
						`file:${lstatSync(join(layout.dst, "profile.bak")).mode & 0o777}:${Buffer.from("backup").toString("base64")}`,
					);
					for (const { dir, name: file, content } of extras) {
						const at = dirs[dir % dirs.length] ?? "";
						mkdirSync(join(layout.dst, at), { recursive: true });
						writeFileSync(join(layout.dst, at, file), content);
					}
					const profileFiles = new Map<string, string>();
					const before = snapshot(layout.dst);
					for (const [path, line] of before)
						if (/(^|\/)p_[^/]*$|^profile\.bak$/.test(path)) profileFiles.set(path, line);

					mirror(layout.src, layout.dst, "root", context(), keepProfileOnly);
					const first = snapshot(layout.dst);
					const again = context();
					mirror(layout.src, layout.dst, "root", again, keepProfileOnly);
					const second = snapshot(layout.dst);

					if (again.result.changed.length > 0)
						throw new Error(`second run changed: ${again.result.changed.join(", ")}`);
					if (JSON.stringify([...first]) !== JSON.stringify([...second]))
						throw new Error("second run changed the tree");
					for (const [path, line] of expectedManaged(layout.src, layout.outside)) {
						if (first.get(path) !== line) throw new Error(`managed ${path}: want ${line}, got ${first.get(path)}`);
					}
					for (const [path, line] of profileFiles) {
						if (first.get(path) !== line) throw new Error(`profile-only ${path} was lost or changed`);
					}
					// Backup-named entries (any path component) are neither copied in nor touched.
					const insideBackup = (path: string): boolean => path.split("/").some((part) => SKIPPED_NAME.test(part));
					for (const [path, line] of first) {
						if (insideBackup(path) && before.get(path) !== line)
							throw new Error(`backup entry ${path} was created or changed`);
					}
					for (const [path, line] of before) {
						if (insideBackup(path) && first.get(path) !== line)
							throw new Error(`backup entry ${path} was removed or changed`);
					}
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}),
			25,
		);
	});

	test("a broken source link is skipped with a warning and leaves the profile entry alone", () => {
		assertProp(
			fc.property(fc.option(fc.string({ maxLength: 20 }), { nil: undefined }), (profileContent) => {
				const root = mkdtempSync(join(tmpdir(), "jabbu-prop-mirror-"));
				try {
					const [src, dst] = [join(root, "src"), join(root, "dst")];
					mkdirSync(src);
					mkdirSync(dst);
					symlinkSync(join(root, "missing"), join(src, "gone"));
					if (profileContent !== undefined) writeFileSync(join(dst, "gone"), profileContent);
					const before = snapshot(dst);
					const ctx = context();
					mirror(src, dst, "root", ctx, keepProfileOnly);
					if (JSON.stringify([...snapshot(dst)]) !== JSON.stringify([...before]))
						throw new Error("broken link changed the profile");
					if (!ctx.result.warnings.some((w) => w.includes("skipped broken link")))
						throw new Error("no warning for the broken link");
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			}),
			25,
		);
	});

	test("a type-changed entry is replaced with both the removal and the copy recorded (r52 F1)", () => {
		assertProp(
			fc.property(
				tree,
				fc.oneof(
					fc.record({ kind: fc.constant("dir-over-file" as const), pick: fc.nat(30) }),
					fc.record({ kind: fc.constant("file-over-dir" as const), pick: fc.nat(30) }),
				),
				(srcTree, change) => {
					const root = mkdtempSync(join(tmpdir(), "jabbu-prop-mirror-"));
					try {
						const [src, dst] = [join(root, "src"), join(root, "dst")];
						mkdirSync(src);
						mkdirSync(dst);
						const outside = join(root, "outside");
						mkdirSync(outside);
						writeFileSync(join(outside, "target"), "outside");
						const [files, dirs]: [string[], string[]] = [[], []];
						build(src, srcTree, outside, files, dirs, "");
						const skipped = (rel: string): boolean => rel.split("/").some((part) => SKIPPED_NAME.test(part));
						const ctx = context();
						if (change.kind === "dir-over-file") {
							const file = files[change.pick % Math.max(files.length, 1)];
							if (file === undefined || skipped(file)) return;
							const at = join(dst, file);
							mkdirSync(at, { recursive: true });
							writeFileSync(join(at, "inner.txt"), "stale\n");
							mirror(src, dst, "root", ctx);
							const after = snapshot(dst);
							for (const [path, line] of expectedManaged(src, outside)) {
								if (after.get(path) !== line) throw new Error(`managed ${path}: want ${line}, got ${after.get(path)}`);
							}
							if (!ctx.result.changed.includes(`removed root/${file}`))
								throw new Error(
									`no removed line for the replaced directory root/${file}: ${ctx.result.changed.join(", ")}`,
								);
							if (!ctx.result.changed.includes(`copied root/${file}`))
								throw new Error(`no copied line for root/${file}`);
							if (after.has(`${file}/inner.txt`)) throw new Error("replaced directory survived the mirror");
						} else {
							const dir = dirs[change.pick % Math.max(dirs.length, 1)];
							if (dir === undefined || dir === "" || skipped(dir)) return;
							mkdirSync(join(dst, ...dir.split("/").slice(0, -1)), { recursive: true });
							writeFileSync(join(dst, dir), "profile file\n");
							mirror(src, dst, "root", ctx);
							const after = snapshot(dst);
							for (const [path, line] of expectedManaged(src, outside)) {
								if (after.get(path) !== line) throw new Error(`managed ${path}: want ${line}, got ${after.get(path)}`);
							}
							if (!ctx.result.changed.includes(`removed root/${dir}`))
								throw new Error(`no removed line for the replaced file root/${dir}: ${ctx.result.changed.join(", ")}`);
							if (!ctx.result.changed.includes(`created root/${dir}/`))
								throw new Error(`no created line for root/${dir}`);
						}
					} finally {
						rmSync(root, { recursive: true, force: true });
					}
				},
			),
			25,
		);
	});

	test("remove() records the removal only after rmSync returns (r52 F2)", () => {
		const root = mkdtempSync(join(tmpdir(), "jabbu-prop-mirror-"));
		try {
			// A path rmSync cannot remove: a single component past PATH_MAX fails at name resolution even with
			// force:true. A permission-based failure is not usable here — the suite runs as root, which bypasses
			// file modes. The old code pushed `removed` before rmSync, so the partial record lied about this entry.
			const ctx = context();
			expect(() => remove(join(root, "x".repeat(5000)), "too-long", ctx)).toThrow();
			expect(ctx.result.changed).toEqual([]);
			// A removal that succeeds is still recorded, and a dry run still lists it without deleting.
			const victim = join(root, "victim.txt");
			writeFileSync(victim, "gone\n");
			const gone = context();
			remove(victim, "victim.txt", gone);
			expect(gone.result.changed).toEqual(["removed victim.txt"]);
			expect(lstatSync(victim, { throwIfNoEntry: false })).toBeUndefined();
			const kept = join(root, "kept.txt");
			writeFileSync(kept, "keep\n");
			const dry: SyncContext = { dryRun: true, result: { changed: [], warnings: [] }, now: () => 0 };
			remove(kept, "kept.txt", dry);
			expect(dry.result.changed).toEqual(["removed kept.txt"]);
			expect(readFileSync(kept, "utf8")).toBe("keep\n");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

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

describe("omp sync walk limits", () => {
	const withProfile = (fn: (dirs: { root: string; source: string; target: string }) => void): void => {
		const root = mkdtempSync(join(tmpdir(), "jabbu-omp-sync-limits-"));
		try {
			const source = join(root, "src");
			const target = join(root, "dst");
			put(join(target, "skills", "aaa-keep.md"), "keep-skill\n");
			put(join(target, "managed-skills", "m1", "SKILL.md"), "keep-managed\n");
			mkdirSync(source, { recursive: true });
			fn({ root, source, target });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};

	const expectPreserved = (target: string): void => {
		expect(readFileSync(join(target, "skills", "aaa-keep.md"), "utf8")).toBe("keep-skill\n");
		expect(readFileSync(join(target, "managed-skills", "m1", "SKILL.md"), "utf8")).toBe("keep-managed\n");
	};

	test("refuses trees exceeding maxDepth without deleting profile files", () => {
		withProfile(({ source, target }) => {
			put(join(source, "skills", "d1", "d2", "d3", "d4", "deep.md"), "deep\n");
			expect(() => syncProfile({ source, target, limits: { maxDepth: 3 } })).toThrow(SyncWalkLimitError);
			expect(() => syncProfile({ source, target, limits: { maxDepth: 3 } })).toThrow("max depth");
			expectPreserved(target);
		});
	});

	test("refuses trees exceeding maxEntries without deleting profile files", () => {
		withProfile(({ source, target }) => {
			for (let i = 0; i < 10; i += 1) put(join(source, "skills", `f${i}.md`), `v${i}\n`);
			expect(() => syncProfile({ source, target, limits: { maxEntries: 5 } })).toThrow(SyncWalkLimitError);
			expect(() => syncProfile({ source, target, limits: { maxEntries: 5 } })).toThrow("max entries");
			expectPreserved(target);
		});
	});

	test("refuses trees exceeding maxElapsedMs with an injected clock without deleting profile files", () => {
		withProfile(({ source, target }) => {
			put(join(source, "skills", "a.md"), "a\n");
			put(join(source, "skills", "b.md"), "b\n");
			put(join(source, "skills", "c.md"), "c\n");
			let t = 0;
			const clock = () => {
				t += 10;
				return t;
			};
			expect(() => syncProfile({ source, target, limits: { maxElapsedMs: 25 }, clock })).toThrow(SyncWalkLimitError);
			expect(() => syncProfile({ source, target, limits: { maxElapsedMs: 25 }, clock })).toThrow("time budget");
			expectPreserved(target);
		});
	});

	test("mirror() and skillTreesDiffer() enforce walk limits directly without deleting dst", () => {
		withProfile(({ source, target }) => {
			const srcTree = join(source, "tree");
			const dstTree = join(target, "tree");
			put(join(srcTree, "d1", "d2", "d3", "deep.md"), "deep\n");
			put(join(dstTree, "aaa-keep.md"), "keep\n");
			const ctx = context();
			ctx.budget = createWalkBudget({ maxDepth: 2 });
			expect(() => mirror(srcTree, dstTree, "tree", ctx)).toThrow(SyncWalkLimitError);
			expect(readFileSync(join(dstTree, "aaa-keep.md"), "utf8")).toBe("keep\n");
			// skillTreesDiffer short-circuits on a missing directory, so mirror the directory chain first.
			put(join(dstTree, "d1", "d2", "d3", "deep.md"), "deep\n");
			expect(() => skillTreesDiffer(srcTree, dstTree, createWalkBudget({ maxDepth: 2 }))).toThrow(SyncWalkLimitError);
			expect(() => skillTreesDiffer(srcTree, dstTree, createWalkBudget({ maxEntries: 2 }))).toThrow(SyncWalkLimitError);
		});
	});

	test("normal trees sync under default limits", () => {
		withProfile(({ source, target }) => {
			put(join(source, "skills", "new-skill.md"), "fresh\n");
			const result = syncProfile({ source, target });
			expect(readFileSync(join(target, "skills", "new-skill.md"), "utf8")).toBe("fresh\n");
			expect(result.changed).toContain("copied skills/new-skill.md");
		});
	});
});
