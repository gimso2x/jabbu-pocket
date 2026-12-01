import { describe, expect, test } from "bun:test";
import { liveCheckoutRefusal } from "../src/lanes/hidden-changes";

/** `liveCheckoutRefusal` over canned git answers: the origin URL and the `receive.denyCurrentBranch` value. */
const gitFor = (url: string | undefined, deny: string | undefined) => async (args: string[]) => {
	if (args.includes("get-url"))
		return url === undefined
			? { code: 1, stdout: "", stderr: "error: No such remote 'origin'" }
			: { code: 0, stdout: `${url}\n`, stderr: "" };
	if (args.includes("receive.denyCurrentBranch"))
		return deny === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${deny}\n`, stderr: "" };
	throw new Error(`unexpected git call: ${args.join(" ")}`);
};

describe("liveCheckoutRefusal", () => {
	test("no origin: nothing to refuse", async () => {
		expect(await liveCheckoutRefusal(gitFor(undefined, undefined), "/repo")).toBeUndefined();
	});

	test("a remote URL: nothing to refuse", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/gimso2x/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("git@github.com:gimso2x/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
	});

	test("a remote URL without a .git ending: nothing to refuse (a plain clone URL is not a local checkout)", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/gimso2x/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("ssh://git@github.com/gimso2x/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
	});

	test("an scp-like remote without a .git ending: refused, as the task landing refuses it", async () => {
		expect(await liveCheckoutRefusal(gitFor("git@github.com:gimso2x/jabbu-pocket", undefined), "/repo")).toContain(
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
});
