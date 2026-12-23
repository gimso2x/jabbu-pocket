import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { syncProfile } from "../src/cli/omp-sync";

describe("omp sync --init and a SKILL.md the owner removed", () => {
	let root: string;
	let source: string;
	let target: string;
	const owner = (...parts: string[]): string => join(source, "managed-skills", ...parts);
	const bot = (...parts: string[]): string => join(target, "managed-skills", ...parts);
	const put = (path: string, text: string): void => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	const sync = (options: { init?: boolean; dryRun?: boolean } = {}) =>
		syncProfile({ source, target, userHome: root, now: () => Date.UTC(2026, 0, 2), ...options });
	const snapshots = (): string[] =>
		readdirSync(bot("m1", "revisions"))
			.filter((name) => name.endsWith(".md"))
			.map((name) => readFileSync(bot("m1", "revisions", name), "utf8"));

	/** A synced skill the bot then edited and added files to, whose SKILL.md the owner removed. */
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "jabbu-sync-removal-"));
		source = join(root, ".omp", "agent");
		target = join(root, ".omp", "profiles", "p1", "agent");
		put(owner("m1", "SKILL.md"), "m1 v1\n");
		put(owner("m1", "ref", "doc.md"), "doc\n");
		sync();
		put(bot("m1", "SKILL.md"), "bot edit\n");
		put(bot("m1", "notes.md"), "bot notes\n");
		put(bot("m1", "ref", "SKILL.md"), "nested\n");
		put(bot("m1", "extra", "SKILL.md"), "bot subfolder\n");
		put(bot("own", "SKILL.md"), "bot skill\n");
		rmSync(owner("m1", "SKILL.md"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const expectBotFiles = (): void => {
		expect(readFileSync(bot("m1", "notes.md"), "utf8")).toBe("bot notes\n");
		expect(readFileSync(bot("m1", "ref", "SKILL.md"), "utf8")).toBe("nested\n");
		expect(readFileSync(bot("m1", "extra", "SKILL.md"), "utf8")).toBe("bot subfolder\n");
		expect(readFileSync(bot("own", "SKILL.md"), "utf8")).toBe("bot skill\n");
	};

	test("removes only the skill's own SKILL.md, after saving it under revisions/", () => {
		const result = sync({ init: true });
		expect(existsSync(bot("m1", "SKILL.md"))).toBe(false);
		expect(result.changed).toEqual(["removed managed-skills/m1/SKILL.md"]);
		expect(result.warnings).toEqual([]);
		expect(snapshots()).toEqual(["bot edit\n"]);
		expectBotFiles();
	});

	test("later syncs, with or without --init, leave the bot's files and revisions/ alone", () => {
		sync({ init: true });
		for (const init of [true, false]) expect(sync({ init }).changed).toEqual([]);
		expectBotFiles();
		expect(snapshots()).toEqual(["bot edit\n"]);
	});

	test("--dry-run lists exactly what the real run does and writes nothing", () => {
		const listed = sync({ init: true, dryRun: true });
		expect(readFileSync(bot("m1", "SKILL.md"), "utf8")).toBe("bot edit\n");
		expect(existsSync(bot("m1", "revisions"))).toBe(false);
		expect(sync({ init: true })).toEqual(listed);
	});

	test.each([
		["revisions/ is a symbolic link", () => symlinkSync(root, bot("m1", "revisions"))],
		["SKILL.md has a second hard link", () => linkSync(bot("m1", "SKILL.md"), join(root, "linked"))],
	])("a failed snapshot keeps SKILL.md: %s", (_why, breakSnapshot) => {
		breakSnapshot();
		const listed = sync({ init: true, dryRun: true });
		const result = sync({ init: true });
		expect(readFileSync(bot("m1", "SKILL.md"), "utf8")).toBe("bot edit\n");
		expect(result.changed).toEqual([]);
		expect(result.warnings[0]).toStartWith("managed-skills/m1: could not snapshot");
		expect(listed).toEqual(result);
		expectBotFiles();
	});

	test.skipIf(process.getuid?.() === 0)("an unreadable SKILL.md cannot be saved, so it stays", () => {
		chmodSync(bot("m1", "SKILL.md"), 0o000);
		const listed = sync({ init: true, dryRun: true });
		const result = sync({ init: true });
		chmodSync(bot("m1", "SKILL.md"), 0o600);
		expect(readFileSync(bot("m1", "SKILL.md"), "utf8")).toBe("bot edit\n");
		expect(result.changed).toEqual([]);
		expect(result.warnings[0]).toStartWith("managed-skills/m1: could not snapshot");
		expect(listed).toEqual(result);
	});

	test("a directory in SKILL.md's place cannot be saved, so it stays", () => {
		rmSync(bot("m1", "SKILL.md"));
		put(bot("m1", "SKILL.md", "inner.md"), "inner\n");
		const listed = sync({ init: true, dryRun: true });
		const result = sync({ init: true });
		expect(readFileSync(bot("m1", "SKILL.md", "inner.md"), "utf8")).toBe("inner\n");
		expect(result.changed).toEqual([]);
		expect(result.warnings[0]).toStartWith("managed-skills/m1: could not snapshot");
		expect(listed).toEqual(result);
		expectBotFiles();
	});

	test("a source SKILL.md that is a broken link is not treated as removed", () => {
		symlinkSync("nowhere", owner("m1", "SKILL.md"));
		sync({ init: true });
		expect(readFileSync(bot("m1", "SKILL.md"), "utf8")).toBe("bot edit\n");
	});

	test("without --init the profile copy stays and the warning names --init", () => {
		const result = sync();
		expect(result.changed).toEqual([]);
		expect(result.warnings).toEqual([
			"managed-skills/m1: owner's SKILL.md is gone; profile copy kept (omp sync --init to drop it)",
		]);
		expect(readFileSync(bot("m1", "SKILL.md"), "utf8")).toBe("bot edit\n");
		expectBotFiles();
	});

	test("--dry-run of an overwriting sync does not list bot files the real run keeps", () => {
		put(owner("m1", "SKILL.md"), "m1 v2\n");
		const listed = sync({ init: true, dryRun: true });
		expect(sync({ init: true })).toEqual(listed);
		expectBotFiles();
	});
});
