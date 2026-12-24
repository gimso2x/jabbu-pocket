import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { PrTools } from "../src/lanes/pr";
import { commitIn, git } from "./helpers/git-fixtures";
import { requireLane as rowOf } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

// Why a landing stops and what the owner is told: a refused push, an auto-merge switched off while its PR waits, and a
// checkout whose ignored file the merge would replace.

type AutoLandPolicy = NonNullable<ReturnType<NonNullable<LaneManagerDeps["autoLandPolicy"]>>>;

/** An ignored `config.json` with the owner's own content in the checkout `repo`; `.gitignore` is committed. */
function ignoredConfig(repo: string): string {
	writeFileSync(join(repo, ".gitignore"), "config.json\n*.log\n");
	git(repo, "add", "--", ".gitignore");
	git(repo, "commit", "-q", "-m", "ignore");
	const file = join(repo, "config.json");
	writeFileSync(file, "OWNER-LOCAL-ONLY\n");
	return file;
}

/** The lane tracks a `config.json` of its own. */
function trackConfig(cwd: string): void {
	writeFileSync(join(cwd, "config.json"), "example\n");
	git(cwd, "add", "-f", "--", "config.json");
	git(cwd, "commit", "-q", "-m", "example config");
}

describe("a push of the lane branch the remote refuses", () => {
	const { closed, land, landOf, reasonOf, tempDir } = usePrLandWorld();

	/** `bare` refuses every push with `message` on the hook's stderr. */
	function refusing(bare: string, message: string): void {
		const hooks = tempDir("jabbu-holds-hooks-");
		const hook = join(hooks, "pre-receive");
		writeFileSync(hook, `#!/bin/sh\ncat >&2 <<'EOF'\n${message}\nEOF\nexit 1\n`);
		chmodSync(hook, 0o755);
		git(bare, "config", "core.hooksPath", hooks);
	}

	test("a repository rule: the server's words, masked and shortened, and no word of a remote that is ahead", async () => {
		const { fx, h, lane } = await closed();
		const token = `xoxb-${"TEST0".repeat(6)}`;
		refusing(
			fx.bare,
			`error: GH013: Repository rule violations found.\nCannot fetch first ${token}\n${"긴 설명 ".repeat(200)}`,
		);
		await land(h, lane.name);
		const reason = reasonOf(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("blocked");
		expect(reason).toContain("GH013: Repository rule violations found.");
		expect(reason).toContain("pre-receive hook declined");
		expect(reason).not.toContain("비-ff");
		expect(reason).not.toContain(token);
		expect(reason.length).toBeLessThan(400);
		h.close();
	});

	test("a remote branch that is ahead is still told as such", async () => {
		const { fx, h, lane } = await closed();
		const other = tempDir("jabbu-holds-clone-");
		git(other, "clone", "-q", fx.bare, ".");
		commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${lane.branch}`);
		await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("blocked");
		expect(reasonOf(h, lane.name)).toContain("비-ff");
		h.close();
	});
});

describe("an auto-merge judged again right before its PR merges", () => {
	const { fixture, prHarness, closeLane, land, poll, landOf, reasonOf, requireLane } = usePrLandWorld();

	/** A lane whose PR an auto-merge opened (`by: auto`), or the owner's request with the auto-merge off at first. */
	async function openedBy(by: "auto" | "owner") {
		const fx = fixture();
		const on: AutoLandPolicy = { repos: [fx.repo], maxRisk: "L2" };
		const live: { policy: AutoLandPolicy | undefined; hold: string | undefined; frozen: boolean } = {
			policy: by === "auto" ? on : undefined,
			hold: undefined,
			frozen: false,
		};
		const h = prHarness(fx, {
			autoLandPolicy: () => live.policy,
			autoLandHold: () => live.hold,
			frozen: () => (live.frozen ? { at: 0, by: "owner" } : undefined),
		} as Parameters<typeof prHarness>[1]);
		const lane = await closeLane(h, fx.repo);
		if (by === "owner") await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		live.policy = on;
		const merges = () => fx.fake.callsOf("gh", "merge").length;
		/** The lane's current card as the channel shows it. */
		const card = () => {
			const id = landOf(h, lane.name)?.cardTs;
			const posted = h.transport.posts().find((call) => call.id === id);
			return JSON.stringify(
				h.transport.calls.findLast((call) => call.method === "editMessage" && call.messageId === id) ?? posted,
			);
		};
		return { fx, h, lane, live, on, merges, card };
	}

	const stops = {
		"autoland.hold": (live: { hold: string | undefined }) => {
			live.hold = "코드 롤백";
		},
		"taskAutoLand off": (live: { policy: AutoLandPolicy | undefined }) => {
			live.policy = undefined;
		},
		"a lower maxRisk": (live: { policy: AutoLandPolicy | undefined }) => {
			if (live.policy !== undefined) live.policy = { ...live.policy, maxRisk: "L1" };
		},
	};
	for (const [name, stop] of Object.entries(stops)) {
		test(`${name} while the PR waits: green CI does not merge, the PR stays open, the owner's 머지 goes on`, async () => {
			const { fx, h, lane, live, merges, card } = await openedBy("auto");
			stop(live);
			// CI is still read on: a pending one holds nothing.
			fx.fake.setCi(lane.sha, "pending");
			await poll(h);
			expect(landOf(h, lane.name)?.state).toBe("pr-open");

			fx.fake.setCi(lane.sha, "success");
			await poll(h);
			expect(merges()).toBe(0);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("자동 머지 보류");
			expect(fx.fake.prs[0]?.state).toBe("OPEN");
			expect(existsSync(lane.cwd)).toBe(true);
			expect(card()).toContain(`jabbu:lane:merge:${lane.name}`);
			expect(card()).not.toContain(`jabbu:lane:fix:${lane.name}`);
			await poll(h);
			expect(merges()).toBe(0);

			await land(h, lane.name);
			await poll(h);
			expect(merges()).toBe(1);
			expect(landOf(h, lane.name)?.state).toBe("landed");
			expect(card()).toContain("오너 요청");
			h.close();
		});
	}

	test("nothing changed: merged once, and the card says it was the auto-merge", async () => {
		const { fx, h, lane, merges, card } = await openedBy("auto");
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(merges()).toBe(1);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(card()).toContain("자동 머지");
		expect(card()).not.toContain("오너 요청");
		h.close();
	});

	test("the owner asked (a row without the first requester is read the same): a hold does not stop it", async () => {
		const { fx, h, lane, live, merges } = await openedBy("owner");
		expect(landOf(h, lane.name)?.requestedBy).toBeUndefined();
		live.hold = "코드 롤백";
		live.policy = undefined;
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(merges()).toBe(1);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		h.close();
	});

	test("a freeze waits as before and merges by itself once lifted", async () => {
		const { fx, h, lane, live, merges } = await openedBy("auto");
		live.frozen = true;
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		expect(merges()).toBe(0);
		live.frozen = false;
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		h.close();
	});

	test("멈춰 withdraws it as before", async () => {
		const { fx, h, lane, merges } = await openedBy("auto");
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(merges()).toBe(0);
		expect(landOf(h, lane.name)?.requestedBy).toBeUndefined();
		h.close();
	});

	test("a hold does not stop what a red CI or a PR merged by hand needs", async () => {
		const red = await openedBy("auto");
		red.live.hold = "코드 롤백";
		red.fx.fake.setCi(red.lane.sha, "failure");
		await poll(red.h);
		expect(requireLane(red.h, red.lane.name).status).toBe("working");
		red.h.close();
	});

	test("a hold does not stop the end of a PR merged by hand", async () => {
		const { fx, h, lane, live, merges } = await openedBy("auto");
		live.hold = "코드 롤백";
		await fx.fake.tools.gh(["pr", "merge", "1", "--squash", "--match-head-commit", lane.sha], {
			cwd: fx.repo,
			signal: AbortSignal.timeout(10_000),
		});
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(merges()).toBe(1);
		h.close();
	});
});

describe("an ignored file of the base checkout the merge would replace", () => {
	const { originHarness, startLandLane, claim, ownerLand } = useLandWorld();
	const pr = usePrLandWorld();

	test("a direct landing stops, names the file and leaves it; moved away, it lands", async () => {
		const { repo, h } = originHarness();
		const file = ignoredConfig(repo);
		git(repo, "push", "-q", "origin", "main");
		const started = await startLandLane(h, repo);
		trackConfig(started.cwd);
		commitIn(started.cwd, "a.txt");
		expect(await claim(h, started, "예시 설정 추가")).toContain("검증 통과");
		const before = git(repo, "rev-parse", "HEAD");

		await ownerLand(h, started.name);
		const land = rowOf(h, started.name).meta.land;
		expect(readFileSync(file, "utf8")).toBe("OWNER-LOCAL-ONLY\n");
		expect(land?.state).toBe("blocked");
		expect(land?.reason).toContain("config.json");
		expect(git(repo, "rev-parse", "HEAD")).toBe(before);
		expect(existsSync(started.cwd)).toBe(true);

		git(repo, "clean", "-fdXq", "--", "config.json");
		await ownerLand(h, started.name);
		expect(rowOf(h, started.name).meta.land?.state).toBe("landed");
		expect(readFileSync(file, "utf8")).toBe("example\n");
	});

	test("ignored files the merge does not touch do not stop it", async () => {
		const { repo, h } = originHarness();
		const file = ignoredConfig(repo);
		git(repo, "push", "-q", "origin", "main");
		const started = await startLandLane(h, repo);
		commitIn(started.cwd, "a.txt");
		expect(await claim(h, started, "a.txt 추가")).toContain("검증 통과");
		await ownerLand(h, started.name);
		expect(rowOf(h, started.name).meta.land?.state).toBe("landed");
		expect(readFileSync(file, "utf8")).toBe("OWNER-LOCAL-ONLY\n");
	});

	test("after a PR merge the file stays and the landing ends, the sync left to the owner by file name", async () => {
		const fx = pr.fixture();
		const file = ignoredConfig(fx.repo);
		git(fx.repo, "push", "-q", "origin", "main");
		const h = pr.prHarness(fx);
		const lane = await pr.startLane(h, fx.repo);
		trackConfig(lane.cwd);
		const sha = await lane.claim(["a.txt"]);
		await pr.land(h, lane.name);
		fx.fake.setCi(sha, "success");
		await pr.poll(h);
		const land = pr.landOf(h, lane.name);
		expect(readFileSync(file, "utf8")).toBe("OWNER-LOCAL-ONLY\n");
		expect(land?.state).toBe("landed");
		expect(land?.cleanup).toContain("merged-not-synced");
		expect(land?.cleanup).toContain("config.json");
		h.close();
	});

	for (const [name, failures] of [
		["for a moment: the next poll syncs", 1],
		["for good: the landing still ends as landed, told as not synced", 99],
	] as const) {
		test(`after a PR merge origin cannot be read ${name}`, async () => {
			const fx = pr.fixture();
			let left: number = failures;
			const flaky: PrTools["git"] = async (argv, options) => {
				if (argv.includes("fetch") && fx.fake.prs[0]?.state === "MERGED" && left > 0) {
					left -= 1;
					return { code: 128, stdout: "", stderr: "fatal: unable to access origin" };
				}
				return fx.fake.tools.git(argv, options);
			};
			const h = pr.prHarness(fx, { prTools: { ...fx.fake.tools, git: flaky } });
			const lane = await pr.closeLane(h, fx.repo);
			await pr.land(h, lane.name);
			fx.fake.setCi(lane.sha, "success");
			for (let i = 0; i < 4; i++) await pr.poll(h);
			const land = pr.landOf(h, lane.name);
			expect(land?.state).toBe("landed");
			expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
			if (failures === 1) expect(land?.cleanup).toBeUndefined();
			else expect(land?.cleanup).toContain("merged-not-synced");
			expect(existsSync(join(fx.repo, "a.txt"))).toBe(failures === 1);
			h.close();
		});
	}
});
