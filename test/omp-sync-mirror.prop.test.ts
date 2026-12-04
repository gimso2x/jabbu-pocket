import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { mirror, remove, SKIPPED_NAME } from "../src/cli/omp-sync-mirror";
import type { SyncContext } from "../src/cli/omp-sync-partial";
import { assertProp } from "./helpers/prop";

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
