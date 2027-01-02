import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUploadable } from "../src/safety/host-tools";

let root: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "brief-home-")));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

test("no upload comes from any bot home's secrets", () => {
	const userHome = join(root, "user");
	const homeDir = join(root, "srv", "bot");
	const elsewhere = join(root, "data");
	const file = (path: string): string => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "harmless\n");
		return path;
	};
	const deps = { homeDir, workspaceDir: join(homeDir, "workspace"), userHome };
	const refused = [
		file(join(userHome, ".jabbu/secrets/a.json")),
		file(join(userHome, ".jabbu-work/secrets/a.json")),
		file(join(homeDir, "secrets/a.json")),
		file(join(elsewhere, "secrets/a.json")),
	];
	symlinkSync(elsewhere, join(userHome, ".jabbu-linked"));
	for (const path of refused) expect(() => readUploadable(path, deps)).toThrow(/protected directory/);
	for (const path of [".jabbu-work/doc/x.md", ".jabbu/doc/x.md", "work/secrets/x.md"])
		expect(readUploadable(file(join(userHome, path)), deps).path).toBe(join(userHome, path));
});
