import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import * as fc from "fast-check";
import { syncProfile } from "../src/cli/omp-sync";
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
