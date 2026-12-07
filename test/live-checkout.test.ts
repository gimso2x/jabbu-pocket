import { describe, expect, test } from "bun:test";
import { liveCheckoutRefusal } from "../src/lanes/hidden-changes";

/** `liveCheckoutRefusal` over canned git answers: the origin URL, the `receive.denyCurrentBranch` value, whether the origin is bare, its checked-out HEAD (`detached` for one), and its `origin/HEAD` branch. Defaults keep the old tests' live-checkout-on-main shape. */
const gitFor =
	(
		url: string | undefined,
		deny: string | undefined,
		opts: { head?: string; bare?: boolean; originHead?: string } = {},
	) =>
	async (args: string[]) => {
		if (args.includes("get-url"))
			return url === undefined
				? { code: 1, stdout: "", stderr: "error: No such remote 'origin'" }
				: { code: 0, stdout: `${url}\n`, stderr: "" };
		if (args.includes("receive.denyCurrentBranch"))
			return deny === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${deny}\n`, stderr: "" };
		if (args.includes("--is-bare-repository"))
			return { code: 0, stdout: `${opts.bare === true ? "true" : "false"}\n`, stderr: "" };
		if (args.includes("refs/remotes/origin/HEAD"))
			return opts.originHead === undefined
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `origin/${opts.originHead}\n`, stderr: "" };
		if (args.includes("symbolic-ref") && args[args.length - 1] === "HEAD") {
			const head = opts.head ?? "refs/heads/main";
			return head === "detached" || head === "unreadable"
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `${head}\n`, stderr: "" };
		}
		if (args.includes("rev-parse") && args[args.length - 1] === "HEAD")
			return opts.head === "detached"
				? { code: 0, stdout: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", stderr: "" }
				: { code: 1, stdout: "", stderr: "" };
		throw new Error(`unexpected git call: ${args.join(" ")}`);
	};

describe("liveCheckoutRefusal", () => {
	test("no origin: nothing to refuse", async () => {
		expect(await liveCheckoutRefusal(gitFor(undefined, undefined), "/repo")).toBeUndefined();
	});

	test("a remote URL: nothing to refuse", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/acme/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("git@github.com:acme/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
	});

	test("a remote URL without a .git ending: nothing to refuse (a plain clone URL is not a local checkout)", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/acme/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("ssh://git@github.com/acme/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
	});

	test("an scp-like remote without a .git ending: refused, as the task landing refuses it", async () => {
		expect(await liveCheckoutRefusal(gitFor("git@github.com:acme/jabbu-pocket", undefined), "/repo")).toContain(
			"비베어",
		);
	});

	test("a local path with no permissive receive config: nothing to refuse (a bare repository, or the default refuse)", async () => {
		for (const deny of [undefined, "", "refuse"]) {
			expect(await liveCheckoutRefusal(gitFor("/tmp/bare-repo", deny), "/repo")).toBeUndefined();
		}
	});

	test("a local path with ignore or updateInstead: refused, naming the value", async () => {
		for (const deny of ["ignore", "updateInstead"]) {
			const reason = await liveCheckoutRefusal(gitFor("/tmp/live-repo", deny), "/repo");
			expect(reason).toContain("비베어");
			expect(reason).toContain(deny);
		}
	});

	test("a file:// URL to a live checkout with ignore: refused", async () => {
		expect(await liveCheckoutRefusal(gitFor("file:///tmp/live-repo", "ignore"), "/repo")).toContain("비베어");
	});

	test("a file://localhost/ URL is stripped to the local path: refused", async () => {
		const reason = await liveCheckoutRefusal(gitFor("file://localhost/tmp/live-repo", "ignore"), "/repo", "main");
		expect(reason).toContain("비베어");
		expect(reason).toContain("ignore");
	});

	test("a checkout on another branch is not refused: pushing the base branch cannot move it", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/other" }), "/repo", "main"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/other", originHead: "main" }),
				"/repo",
			),
		).toBeUndefined();
	});

	test("a detached HEAD is not refused: no branch is checked out to move", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "detached" }), "/repo", "main"),
		).toBeUndefined();
	});

	test("a bare repository with a permissive config is not refused: it has no checkout", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/bare-repo", "ignore", { bare: true }), "/repo", "main"),
		).toBeUndefined();
	});

	test("the base branch comes from origin/HEAD when the caller does not pass one", async () => {
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/main", originHead: "main" }),
				"/repo",
			),
		).toContain("비베어");
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/main", originHead: "other" }),
				"/repo",
			),
		).toBeUndefined();
	});

	test("an unreadable HEAD in a non-bare repository stays refused", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "unreadable" }), "/repo", "main"),
		).toContain("비베어");
	});
});
