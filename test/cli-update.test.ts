import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type UpdateDeps, updateCommand } from "../src/cli/update";
import { spawnRunner } from "../src/ops/apply";
import { HOST_HOME_MARK } from "../src/ops/orphan-reaper";
import { git } from "./helpers/git-fixtures";

describe("cli-update", () => {
	interface Harness {
		root: string;
		home: string;
		/** The operational checkout `update` works on. */
		repo: string;
		/** A developer clone that publishes commits and tags to `origin`. */
		dev: string;
		ensured: string[];
		/** Queued `ensureDeps` outcomes, consumed in order; empty means `{ ok: true, detail: "fake" }`. */
		ensureOutcomes: Array<{ ok: boolean; detail: string }>;
		applied: string[][];
		out: string[];
		err: string[];
		applyRc: number;
		applyStdout: string;
		/** Loaded HEAD reported by fake daemon IPC `status`; undefined simulates no running daemon. */
		daemonHead?: string | undefined;
		/** Sleep delays recorded across `git fetch` retries. */
		sleeps: number[];
		/** Optional fake runner override (e.g. failing `git fetch`). */
		runOverride?: UpdateDeps["run"];
		/** IPC requests `update` sent to the daemon (the `notify` line of a run that ran no apply). */
		notified: unknown[];
		/** Runs `update` with the fakes; resolves with its exit code. */
		run(...args: string[]): Promise<number>;
		/** A commit on `dev` (file `name`), optionally tagged (annotated), pushed to origin. */
		release(name: string, tag?: string): string;
		state(): { head: string; main: string; branch: string };
	}

	let harness: Harness;

	function makeHarness(): Harness {
		const root = mkdtempSync(join(tmpdir(), "jabbu-update-"));
		const [origin, dev, repo, home] = [
			join(root, "origin.git"),
			join(root, "dev"),
			join(root, "repo"),
			join(root, "home"),
		];
		mkdirSync(home);
		git(root, "init", "--bare", "-b", "main", origin);
		git(root, "clone", origin, dev);
		const h: Harness = {
			root,
			home,
			repo,
			dev,
			ensured: [],
			ensureOutcomes: [],
			applied: [],
			out: [],
			err: [],
			applyRc: 0,
			applyStdout: "",
			daemonHead: undefined,
			sleeps: [],
			notified: [],
			run: async (...args) => {
				const deps: UpdateDeps = {
					repoDir: repo,
					run: h.runOverride ?? spawnRunner,
					bun: "bun",
					ensureDeps: async (dir) => {
						h.ensured.push(dir);
						return h.ensureOutcomes.shift() ?? { ok: true, detail: "fake" };
					},
					spawnApply: async (argv, capture) => {
						h.applied.push(argv);
						if (!capture) h.out.push(h.applyStdout);
						return { code: h.applyRc, stdout: capture ? h.applyStdout : "" };
					},
					isAlive: () => true,
					callDaemon: async (request) => {
						if (typeof request === "object" && request !== null && "op" in request && request.op === "status") {
							return h.daemonHead === undefined
								? { ok: false, error: "not running" }
								: { ok: true, status: { head: h.daemonHead } };
						}
						h.notified.push(request);
						return { ok: true };
					},
					sleep: async (ms) => {
						h.sleeps.push(ms);
					},
					out: (text) => void h.out.push(text),
					err: (text) => void h.err.push(text),
				};
				return await updateCommand(args, home, { PATH: process.env.PATH }, deps);
			},
			release: (name, tag) => {
				writeFileSync(join(dev, name), name);
				git(dev, "add", name);
				git(dev, "commit", "-m", name);
				if (tag !== undefined) git(dev, "tag", "-a", tag, "-m", tag);
				git(dev, "push", "origin", "main", "--tags");
				return git(dev, "rev-parse", "HEAD");
			},
			state: () => ({
				head: git(repo, "rev-parse", "HEAD"),
				main: git(repo, "rev-parse", "main"),
				branch: git(repo, "branch", "--show-current"),
			}),
		};
		return h;
	}

	/** `repo` cloned from origin with its local main on `tag`'s commit. */
	function checkout(h: Harness, tag: string): void {
		git(h.root, "clone", join(h.root, "origin.git"), h.repo);
		git(h.repo, "checkout", "-B", "main", `${tag}^{commit}`);
	}

	const text = (lines: string[]): string => lines.join("");

	beforeEach(() => {
		harness = makeHarness();
		harness.release("one", "v0.0.1");
	});

	afterEach(() => {
		rmSync(harness.root, { recursive: true, force: true });
	});

	describe("update: moving to a release", () => {
		test("AC-1: --no-restart fast-forwards main to the annotated tag's commit, installs once, runs no apply", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			const v2 = h.release("two", "v0.0.2");
			expect(await h.run("--no-restart")).toBe(0);
			expect(h.state()).toEqual({ head: v2, main: v2, branch: "main" });
			expect(git(h.repo, "rev-parse", "v0.0.2^{commit}")).toBe(v2);
			expect(text(h.out)).toContain("v0.0.1 -> v0.0.2");
			expect(h.ensured).toHaveLength(1);
			expect(h.applied).toHaveLength(0);
		});

		test("AC-2: already on the newest stable tag changes nothing (the already path still checks the install)", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			const before = h.state();
			expect(await h.run()).toBe(0);
			expect(h.state()).toEqual(before);
			expect(text(h.out)).toContain("이미 최신");
			expect(h.ensured).toHaveLength(1);
			expect(h.applied).toHaveLength(0);
		});

		test("AC-10 (r69 F2): a failed install is never `already` — the next run installs and finishes `updated`", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			const v2 = h.release("two", "v0.0.2");
			h.ensureOutcomes.push({ ok: false, detail: "bun install boom" });
			expect(await h.run("--no-restart")).toBe(1);
			expect(h.state().main).toBe(v2);
			expect(text(h.err)).toContain("jb apply");

			// Second run: the already-path install check fails once more, then the retry installs.
			h.ensureOutcomes.push({ ok: false, detail: "bun install boom" }, { ok: true, detail: "fake" });
			h.out.length = 0;
			h.err.length = 0;
			expect(await h.run("--json", "--no-restart")).toBe(0);
			expect(JSON.parse(text(h.out)) as Record<string, unknown>).toMatchObject({ result: "updated", rc: 0 });
			expect(h.ensured).toHaveLength(3);
			expect(h.applied).toHaveLength(0);
		});

		test("AC-4: --detach --timeout passes through to one child apply after the install; its rc is update's rc", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			h.release("two", "v0.0.2");
			expect(await h.run("--detach", "--timeout", "5")).toBe(0);
			expect(h.ensured).toHaveLength(1);
			expect(h.applied).toEqual([
				[
					"bun",
					"--no-env-file",
					"--config=/dev/null",
					join(h.repo, "src", "main.ts"),
					"apply",
					"--detach",
					"--timeout",
					"5",
				],
			]);
			expect(text(h.out)).toContain("started");
			for (const rc of [1, 3]) {
				h.applyRc = rc;
				h.release(`more${rc}`, `v0.1.${rc}`);
				expect(await h.run("--timeout", "5")).toBe(rc);
			}
		});

		test("AC-6: pre-release tags are skipped unless named with --tag", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			const v2 = h.release("two", "v0.0.2");
			const rc = h.release("three", "v0.0.3-rc.1");
			expect(await h.run("--no-restart")).toBe(0);
			expect(h.state().main).toBe(v2);
			expect(await h.run("--no-restart", "--tag", "v0.0.3-rc.1")).toBe(0);
			expect(h.state().main).toBe(rc);
		});

		test("retries transient git fetch failures up to 3 attempts (1s, 2s backoff) and fails after 3", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			const v2 = h.release("two", "v0.0.2");
			let fetchCalls = 0;
			h.runOverride = async (argv, opts) => {
				if (argv.includes("fetch")) {
					fetchCalls += 1;
					if (fetchCalls <= 2) return { code: 128, stdout: "", stderr: "transient reset" };
				}
				return spawnRunner(argv, opts);
			};
			expect(await h.run("--no-restart")).toBe(0);
			expect(fetchCalls).toBe(3);
			expect(h.sleeps).toEqual([1_000, 2_000]);
			expect(h.state().main).toBe(v2);

			// 3 consecutive failures stop with rc 1
			h.sleeps.length = 0;
			h.err.length = 0;
			fetchCalls = 0;
			h.runOverride = async (argv, opts) => {
				if (argv.includes("fetch")) {
					fetchCalls += 1;
					return { code: 128, stdout: "", stderr: "down" };
				}
				return spawnRunner(argv, opts);
			};
			expect(await h.run("--no-restart")).toBe(1);
			expect(fetchCalls).toBe(3);
			expect(h.sleeps).toEqual([1_000, 2_000]);
			expect(text(h.err)).toContain("git fetch rc=128");
		});

		test("finishes restart when files are already on target tag but running daemon head is older", async () => {
			const h = harness;
			const v1 = git(h.dev, "rev-parse", "v0.0.1^{commit}");
			checkout(h, "v0.0.1");
			const v2 = h.release("two", "v0.0.2");
			// First update installs files only (--no-restart).
			expect(await h.run("--no-restart")).toBe(0);
			expect(h.applied).toHaveLength(0);

			// Daemon still reports v1: ordinary update finishes restart without another ensureDeps.
			h.daemonHead = v1;
			h.out.length = 0;
			h.ensured.length = 0;
			expect(await h.run("--json")).toBe(0);
			const restarted = JSON.parse(text(h.out)) as Record<string, unknown>;
			expect(restarted).toMatchObject({
				result: "updated",
				fromSha: v1,
				toSha: v2,
				fromTag: "v0.0.1",
				toTag: "v0.0.2",
			});
			expect(h.ensured).toHaveLength(1);
			expect(h.applied).toHaveLength(1);

			// Tracked dirty change still refuses restart-only update.
			writeFileSync(join(h.repo, "one"), "dirty");
			h.applied.length = 0;
			h.err.length = 0;
			expect(await h.run()).toBe(3);
			expect(h.applied).toHaveLength(0);
			git(h.repo, "checkout", "--", "one");

			// Same head or --no-restart returns already.
			h.out.length = 0;
			expect(await h.run("--json", "--no-restart")).toBe(0);
			expect(JSON.parse(text(h.out)) as Record<string, unknown>).toMatchObject({ result: "already", apply: "skipped" });
			h.daemonHead = v2;
			h.out.length = 0;
			expect(await h.run("--json")).toBe(0);
			expect(JSON.parse(text(h.out)) as Record<string, unknown>).toMatchObject({ result: "already", apply: "skipped" });
			expect(h.applied).toHaveLength(0);
		});
	});

	describe("update: refusals leave the checkout alone", () => {
		async function refused(h: Harness, expectedRc: number, ...args: string[]): Promise<void> {
			const before = h.state();
			expect(await h.run(...args)).toBe(expectedRc);
			expect(h.state()).toEqual(before);
			expect(h.ensured).toHaveLength(0);
			expect(h.applied).toHaveLength(0);
			expect(h.err.join("").trim().split("\n")).toHaveLength(1);
		}

		test("AC-3: tracked change, other branch, diverged main, live apply.lock: rc 3", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			h.release("two", "v0.0.2");
			writeFileSync(join(h.repo, "one"), "changed");
			await refused(h, 3);
			git(h.repo, "checkout", "--", "one");

			h.err.length = 0;
			git(h.repo, "checkout", "-b", "feature");
			await refused(h, 3);
			git(h.repo, "checkout", "main");

			h.err.length = 0;
			writeFileSync(join(h.repo, "local"), "local");
			git(h.repo, "add", "local");
			git(h.repo, "commit", "-m", "local");
			await refused(h, 3);
			git(h.repo, "reset", "--hard", "v0.0.1^{commit}");

			h.err.length = 0;
			writeFileSync(
				join(h.home, "apply.lock"),
				`${JSON.stringify({ pid: process.pid, stamp: "20261209-000000", startedAt: new Date().toISOString() })}\n`,
			);
			await refused(h, 3);
		});

		test("AC-3: a tracked change under docs/ refuses", async () => {
			const h = harness;
			mkdirSync(join(h.dev, "docs"));
			writeFileSync(join(h.dev, "docs", "note.md"), "x");
			git(h.dev, "add", "docs/note.md");
			git(h.dev, "commit", "-m", "docs");
			git(h.dev, "tag", "-a", "v0.0.2", "-m", "v0.0.2");
			git(h.dev, "push", "origin", "main", "--tags");
			checkout(h, "v0.0.2");
			h.release("three", "v0.0.3");
			writeFileSync(join(h.repo, "docs", "note.md"), "edited");
			await refused(h, 3);
		});

		test("AC-5: an older --tag is refused; a missing --tag, no stable tag, a valueless --tag fail", async () => {
			const h = harness;
			h.release("two", "v0.0.2");
			checkout(h, "v0.0.2");
			await refused(h, 3, "--tag", "v0.0.1");
			h.err.length = 0;
			await refused(h, 1, "--tag", "v9.9.9");
			h.err.length = 0;
			expect(await h.run("--tag")).toBe(2);
			expect(h.applied).toHaveLength(0);
			expect(h.state().main).toBe(git(h.repo, "rev-parse", "v0.0.2^{commit}"));
		});

		test("AC-5: no stable tag on origin main is rc 1", async () => {
			const h = harness;
			git(h.dev, "tag", "-d", "v0.0.1");
			git(h.dev, "push", "origin", ":refs/tags/v0.0.1");
			git(h.dev, "tag", "-a", "v0.0.2-rc.1", "-m", "rc");
			git(h.dev, "push", "origin", "--tags");
			git(h.root, "clone", join(h.root, "origin.git"), h.repo);
			await refused(h, 1);
		});
	});

	describe("update: after a code rollback", () => {
		/** main on v0.0.2 (the cause), lastGood v0.0.1; the journal names both. Returns the shas. */
		function rolledBack(h: Harness, detached: boolean): { cause: string; lastGood: string } {
			const cause = h.release("two", "v0.0.2");
			checkout(h, "v0.0.2");
			const lastGood = git(h.repo, "rev-parse", "v0.0.1^{commit}");
			writeFileSync(
				join(git(h.repo, "rev-parse", "--absolute-git-dir"), "jabbu-code-rollback.json"),
				JSON.stringify({ lastGood, head: cause, stamp: "20261209-000000", home: h.home }),
			);
			if (detached) git(h.repo, "checkout", "--detach", lastGood);
			return { cause, lastGood };
		}

		for (const detached of [true, false]) {
			const label = detached ? "detached@lastGood" : "main@journal.head";
			test(`AC-7: ${label}: the cause commit is refused, a newer tag fast-forwards main`, async () => {
				const h = harness;
				const { cause } = rolledBack(h, detached);
				const before = h.state();
				expect(await h.run("--no-restart", "--tag", "v0.0.2")).toBe(3);
				expect(h.state()).toEqual(before);
				expect(before.branch).toBe(detached ? "" : "main");

				const v3 = h.release("three", "v0.0.3");
				h.err.length = 0;
				expect(await h.run("--no-restart")).toBe(0);
				expect(h.state()).toEqual({ head: v3, main: v3, branch: "main" });
				expect(h.err.join("")).toContain("코드 롤백 기록");
				expect(cause).not.toBe(v3);
			});
		}

		test("AC-7: detached@lastGood with a target that is not a descendant of main stays detached, rc 3", async () => {
			const h = harness;
			rolledBack(h, false);
			writeFileSync(join(h.repo, "local"), "local");
			git(h.repo, "add", "local");
			git(h.repo, "commit", "-m", "local");
			const head = git(h.repo, "rev-parse", "HEAD");
			const lastGood = git(h.repo, "rev-parse", "v0.0.1^{commit}");
			writeFileSync(
				join(git(h.repo, "rev-parse", "--absolute-git-dir"), "jabbu-code-rollback.json"),
				JSON.stringify({ lastGood, head, stamp: "20261209-000000", home: h.home }),
			);
			git(h.repo, "checkout", "--detach", lastGood);
			h.release("three", "v0.0.3");
			const before = h.state();
			expect(await h.run("--no-restart")).toBe(3);
			expect(h.state()).toEqual(before);
			expect(before.branch).toBe("");
		});
	});

	describe("update --json", () => {
		test("AC-8: stdout is one JSON document on every path, with result, apply and rc", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			const parse = (): Record<string, unknown> => {
				const doc = JSON.parse(text(h.out)) as Record<string, unknown>;
				h.out.length = 0;
				return doc;
			};
			expect(await h.run("--json")).toBe(0);
			expect(parse()).toMatchObject({ result: "already", apply: "skipped", rc: 0 });

			h.release("two", "v0.0.2");
			expect(await h.run("--json", "--no-restart")).toBe(0);
			expect(parse()).toMatchObject({ result: "updated", apply: "skipped", rc: 0, fromTag: "v0.0.1", toTag: "v0.0.2" });

			h.release("three", "v0.0.3");
			h.applyStdout = "step one\nstep two\n";
			h.applyRc = 1;
			expect(await h.run("--json")).toBe(1);
			expect(parse()).toMatchObject({ result: "updated", apply: "done", rc: 1, applyOutput: "step one\nstep two\n" });

			writeFileSync(join(h.repo, "one"), "dirty");
			h.release("four", "v0.0.4");
			expect(await h.run("--json")).toBe(3);
			expect(parse()).toMatchObject({ result: "refused", apply: "skipped", rc: 3 });
		});
	});

	describe("update --report-origin (!update)", () => {
		const REPORT = ["--report-origin", "discord/dm/100000000000000001", "--report-thread", "700000000000000001"];
		const STAMP = ["--stamp", "20261216-090000"];

		test("an end without an apply posts one notify line; an apply that ran reports itself", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			expect(await h.run(...REPORT, ...STAMP)).toBe(0);
			expect(h.notified).toEqual([
				{
					op: "notify",
					origin: "discord/dm/100000000000000001",
					thread: "700000000000000001",
					stamp: "20261216-090000",
					text: "✅ 업데이트할 것이 없습니다: 이미 최신 v0.0.1",
				},
			]);

			h.notified.length = 0;
			writeFileSync(join(h.repo, "one"), "dirty");
			h.release("two", "v0.0.2");
			expect(await h.run(...REPORT)).toBe(3);
			expect(h.notified).toHaveLength(1);
			expect(h.notified[0]).toMatchObject({
				op: "notify",
				stamp: undefined,
				text: expect.stringMatching(/^⚠️ 업데이트하지 않았습니다: 커밋하지 않은 tracked 변경 1개/),
			});

			h.notified.length = 0;
			git(h.repo, "checkout", "--", "one");
			expect(await h.run(...REPORT, ...STAMP)).toBe(0);
			expect(h.applied).toHaveLength(1);
			expect(h.applied[0]).toContain("--report-origin");
			expect(h.notified).toEqual([]);
		});

		test("without --report-origin nothing is sent", async () => {
			const h = harness;
			checkout(h, "v0.0.1");
			expect(await h.run()).toBe(0);
			expect(h.notified).toEqual([]);
		});
	});

	describe("jb entry point", () => {
		test("AC-9: package.json bin has jb and jabbu-pocket on src/main.ts; --help lists update", async () => {
			const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
				bin: Record<string, string>;
			};
			expect(pkg.bin.jb).toBe("src/main.ts");
			expect(pkg.bin["jabbu-pocket"]).toBe("src/main.ts");
			const proc = Bun.spawn(["bun", "--no-env-file", "src/main.ts", "--help"], {
				cwd: join(import.meta.dir, ".."),
				stdout: "pipe",
				stderr: "pipe",
			});
			const help = await new Response(proc.stderr).text();
			expect(await proc.exited).toBe(0);
			expect(help).toMatch(/^ {2}update /m);
		});
	});
});

describe("cli-omp-trial-surrogate", () => {
	// The trial's failure details cut a stderr tail and an answer head in UTF-16 code units: a cut
	// inside an emoji pair must drop the orphaned half, never print it.

	let root: string;
	let home: string;
	let mode: "exit" | "answer" | "keep" = "exit";

	// slice(-2_000) keeps from the LOW half of the emoji; slice(0, 500) keeps the HIGH half at its end.
	const STDERR_SPLIT = `${"A".repeat(1998)}😀${"B".repeat(1999)}`;
	const STDERR_ALIGNED = `${"A".repeat(1999)}😀${"B".repeat(1998)}`;
	const ANSWER_SPLIT = `${"x".repeat(499)}😀${"y".repeat(50)}`;

	/** The options the last constructed fake driver got: the trial's RPC child env, including its home mark. */
	let lastOpts: { env?: Record<string, string>; baseEnv?: Record<string, string | undefined> } | undefined;

	class FakeRpcOmpDriver {
		private exitCb: ((info: { code: number; stderr: string }) => void) | undefined;
		private finalCb: ((f: unknown) => void) | undefined;
		constructor(opts: { env?: Record<string, string>; baseEnv?: Record<string, string | undefined> }) {
			lastOpts = opts;
		}
		onFinal(cb: (f: unknown) => void): void {
			this.finalCb = cb;
		}
		onExit(cb: (info: { code: number; stderr: string }) => void): void {
			this.exitCb = cb;
		}
		async start(): Promise<void> {}
		async prompt(_text: string): Promise<void> {
			if (mode === "exit") this.exitCb?.({ code: 1, stderr: STDERR_SPLIT });
			else if (mode === "keep") this.exitCb?.({ code: 1, stderr: STDERR_ALIGNED });
			else this.finalCb?.({ status: "completed", text: ANSWER_SPLIT });
		}
		async stop(): Promise<void> {}
	}

	// No mock.module here: in a shared shard process it rewrites the specifier for EVERY file — other files
	// then link the fake (omp-rpc-client.test.ts saw FakeRpcOmpDriver: start() resolved with no spawn), and
	// neither re-mocking the real exports nor a later mock.restore reliably hands the real module back.
	// The cli exposes the trial's driver constructor as a test seam instead.
	let cli: typeof import("../src/cli/omp");
	let ompCommand: typeof import("../src/cli/omp")["ompCommand"];
	let realCtor: typeof import("../src/cli/omp")["rpcTrialDriver"]["ctor"];
	beforeAll(async () => {
		cli = await import("../src/cli/omp");
		realCtor = cli.rpcTrialDriver.ctor;
		cli.rpcTrialDriver.ctor = FakeRpcOmpDriver as never;
		ompCommand = cli.ompCommand;
	});
	afterAll(() => {
		(cli.rpcTrialDriver.ctor as unknown) = realCtor;
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function setup(): void {
		root = mkdtempSync(join(tmpdir(), "jabbu-cli-omp-surrogate-"));
		home = join(root, "jabbu-home");
		mkdirSync(join(home, "secrets"), { recursive: true });
		chmodSync(home, 0o700);
		const fakeOmp = join(root, "omp");
		writeFileSync(fakeOmp, "#!/bin/sh\necho 'omp/0.0.0-test'\n");
		chmodSync(fakeOmp, 0o755);
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({
				schemaVersion: 1,
				channels: {
					discord: {
						ownerUserId: "100000000000000001",
						applicationId: "600000000000000000",
						botTokenFile: "secrets/bot.token",
					},
				},
				ompExecutable: fakeOmp,
				workspaceDir: "workspace",
			}),
		);
	}

	function hasUnpaired(text: string): boolean {
		for (let i = 0; i < text.length; i++) {
			const c = text.charCodeAt(i);
			if (
				c >= 0xdc00 &&
				c <= 0xdfff &&
				!(i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff)
			)
				return true;
			if (
				c >= 0xd800 &&
				c <= 0xdbff &&
				!(i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)
			)
				return true;
		}
		return false;
	}

	async function runTrial(): Promise<string> {
		const lines: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: unknown) => {
			lines.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await ompCommand(["trial"], home, { HOME: root, PATH: "/usr/bin:/bin" });
		} finally {
			process.stdout.write = origWrite;
		}
		return lines.join("");
	}

	describe("omp trial failure details vs surrogate pairs", () => {
		test("exit detail's stderr tail drops the orphaned low half at the cut", async () => {
			setup();
			mode = "exit";
			const out = await runTrial();
			expect(out).toContain("omp trial failed: rpc");
			expect(hasUnpaired(out)).toBe(false);
		});

		test("no-OK detail's answer head drops the orphaned high half at the cap", async () => {
			setup();
			mode = "answer";
			const out = await runTrial();
			expect(out).toContain("no OK in the answer");
			expect(hasUnpaired(out)).toBe(false);
		});

		test("an aligned pair at the cut survives whole (keep case)", async () => {
			setup();
			mode = "keep";
			const out = await runTrial();
			expect(out).toContain("omp trial failed: rpc");
			expect(out).toContain("😀");
			expect(hasUnpaired(out)).toBe(false);
		});

		test("the trial RPC child carries the home mark, so a killed trial leaves no unseen orphan (r59 F1)", async () => {
			setup();
			mode = "answer";
			lastOpts = undefined as typeof lastOpts; // reset without narrowing the variable to `undefined`
			await runTrial();
			expect(lastOpts?.env?.[HOST_HOME_MARK]).toBe(realpathSync(home));
		});
	});
});
