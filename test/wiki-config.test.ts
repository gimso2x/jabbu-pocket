import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, requireGitRepo } from "../src/config";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { makeRepo } from "./helpers/git-fixtures";

describe("wiki-config", () => {
	// `wikiNotes`: absent = off, checked at load, applied by a reload.

	let home: string;
	const repoDirs: string[] = [];

	const write = (extra: Record<string, unknown>): void => {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				schemaVersion: 1,
				channels: {
					discord: {
						ownerUserId: "100000000000000001",
						botTokenFile: "secrets/bot.token",
						applicationId: "600000000000000000",
					},
				},
				ompExecutable: "/usr/local/bin/omp",
				workspaceDir: "workspace",
				...extra,
			}),
		);
	};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-wiki-cfg-"));
		chmodSync(home, 0o700);
		mkdirSync(join(home, "secrets"), { mode: 0o700 });
		writeFileSync(join(home, "secrets", "bot.token"), "TEST-discord-0\n");
		chmodSync(join(home, "secrets", "bot.token"), 0o600);
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const dir of repoDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("wikiNotes config", () => {
		test("AC-4: absent means off; present is read with ~ expanded", () => {
			write({});
			expect(loadConfig(home).wikiNotes).toBeUndefined();
			const repo = makeRepo(repoDirs);
			write({ wikiNotes: { client: "~/.local/share/wiki-client", repos: [repo] } });
			expect(loadConfig(home).wikiNotes).toEqual({
				client: join(homedir(), ".local/share/wiki-client"),
				repos: [repo],
			});
		});

		test("AC-4: unknown keys and wrong types are config_invalid", () => {
			write({ wikiNotes: { client: "/c", turns: false } });
			expect(loadConfig(home).wikiNotes).toEqual({ client: "/c", turns: false });
			for (const bad of [
				{ client: "" },
				{ client: "/c", extra: 1 },
				{ client: "/c", repos: "x" },
				{ client: "/c", turns: "no" },
				"yes",
			]) {
				write({ wikiNotes: bad });
				try {
					loadConfig(home);
					throw new Error("expected ConfigError");
				} catch (error) {
					expect(error).toBeInstanceOf(ConfigError);
					expect((error as ConfigError).message).toContain("field=wikiNotes");
				}
			}
		});

		test("a wedged git fails the repo check within the rev-parse bound instead of hanging boot", () => {
			const repo = makeRepo(repoDirs);
			const fakeBin = mkdtempSync(join(tmpdir(), "jabbu-fake-git-"));
			writeFileSync(join(fakeBin, "git"), "#!/bin/sh\nsleep 60\n");
			chmodSync(join(fakeBin, "git"), 0o755);
			const origPath = process.env.PATH ?? "";
			const started = Date.now();
			try {
				process.env.PATH = `${fakeBin}:${origPath}`;
				let error: unknown;
				try {
					// The check `loadConfig` runs on each `wikiNotes.repos` entry, with the bound shortened from its 10 s.
					requireGitRepo(join(home, "config.json"), repo, "wikiNotes.repos", 300);
				} catch (e) {
					error = e;
				}
				expect(error).toBeInstanceOf(ConfigError);
				expect((error as ConfigError).message).toContain("field=wikiNotes.repos");
				// The spawn bound, not the fake git's 60 s sleep, ends the call.
				expect(Date.now() - started).toBeLessThan(10_000);
			} finally {
				process.env.PATH = origPath;
				rmSync(fakeBin, { recursive: true, force: true });
			}
		}, 30_000);

		test("AC-4: a reload turns the notes on and off (wikiNotes is a live field)", () => {
			expect(LIVE_FIELDS).toContain("wikiNotes");
			write({});
			const off = loadConfig(home);
			write({ wikiNotes: { client: "/c" } });
			const on = loadConfig(home);
			const enabled = planReload(off, on);
			expect(enabled.changed).toContain("wikiNotes");
			expect(enabled.next.wikiNotes).toEqual({ client: "/c" });
			const disabled = planReload(enabled.next, off);
			expect(disabled.changed).toContain("wikiNotes");
			expect(disabled.next.wikiNotes).toBeUndefined();
		});
	});
});
