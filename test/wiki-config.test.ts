import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, requireGitRepo } from "../src/config";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { herdrRemoteStart, herdrStartAgent } from "../src/dispatch/omp";
import type { ProcessRunner } from "../src/omp/process-runner-types";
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

describe("wiki-env", () => {
	// The herdr start argv: `--env` goes to `workspace create` / `tab create` only
	// when the caller asks, so an ordinary dispatch is unchanged.

	/** The herdr words of each call; over ssh the remote words come single-quoted. */
	const words = (cmd: string[]): string[] =>
		(cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 2) : cmd).map((word) => word.replace(/^'(.*)'$/, "$1"));
	function recorder(workspaces: unknown[] = []): { run: ProcessRunner; calls: string[][] } {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			const args = words(cmd);
			const answer = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), timedOut: false });
			if (args[1] === "agent" && args[2] === "list") return answer({ result: { agents: [] } });
			if (args[1] === "workspace" && args[2] === "list") return answer({ result: { workspaces } });
			if (args[2] === "create") {
				return answer({
					result: { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } },
				});
			}
			return { code: 0, stdout: "{}", timedOut: false };
		};
		return { run, calls };
	}

	const creates = (calls: string[][]): string[][] =>
		calls.map(words).filter((args) => args[2] === "create" && (args[1] === "workspace" || args[1] === "tab"));

	describe("herdr --env", () => {
		test("AC-5: a local start with env puts --env KEY=VALUE on workspace create; without env there is none", async () => {
			const withEnv = recorder();
			await herdrStartAgent({
				name: "t-1",
				task: "go",
				cwd: "/ws",
				env: { OMP_WIKI_NOTE_DISABLE: "1" },
				options: { run: withEnv.run },
			});
			expect(creates(withEnv.calls)[0]).toEqual([
				"herdr",
				"workspace",
				"create",
				"--cwd",
				"/ws",
				"--label",
				"jabbu · t-1",
				"--no-focus",
				"--env",
				"OMP_WIKI_NOTE_DISABLE=1",
			]);
			const plain = recorder();
			await herdrStartAgent({ name: "t-2", task: "go", cwd: "/ws", options: { run: plain.run } });
			expect(creates(plain.calls)[0]).not.toContain("--env");
		});

		test("AC-5: a remote start puts --env on the workspace it creates and on the tab it adds to the owners workspace", async () => {
			const first = recorder();
			await herdrRemoteStart({
				sshTarget: "h",
				name: "t-1",
				task: "go",
				cwd: "/r",
				env: { OMP_WIKI_NOTE_DISABLE: "1" },
				options: { run: first.run },
			});
			expect(creates(first.calls)[0]).toContain("--env");
			const second = recorder([{ label: "jabbu-owners", workspace_id: "W9" }]);
			await herdrRemoteStart({
				sshTarget: "h",
				name: "t-2",
				task: "go",
				cwd: "/r",
				env: { OMP_WIKI_NOTE_DISABLE: "1" },
				options: { run: second.run },
			});
			const tab = creates(second.calls)[0] ?? [];
			expect(tab).toContain("tab");
			expect(tab).toEqual(expect.arrayContaining(["--env", "OMP_WIKI_NOTE_DISABLE=1"]));
		});
	});
});
