import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { liveCheckoutRefusal } from "../src/lanes/hidden-changes";
import { assertAsyncProp } from "./helpers/prop";

type UrlKind = "none" | "https" | "scp-git" | "scp-plain" | "local" | "file" | "file-localhost";
type Head = "main" | "other" | "detached" | "unreadable";

const caseArb = fc.record({
	urlKind: fc.constantFrom<UrlKind>("none", "https", "scp-git", "scp-plain", "local", "file", "file-localhost"),
	deny: fc.constantFrom<string | undefined>(undefined, "", "refuse", "ignore", "updateInstead"),
	bare: fc.boolean(),
	head: fc.constantFrom<Head>("main", "other", "detached", "unreadable"),
	baseBranch: fc.constantFrom<string | undefined>(undefined, "main", "other"),
	originHead: fc.constantFrom<string | undefined>(undefined, "main", "other"),
});

function urlOf(kind: UrlKind): string | undefined {
	switch (kind) {
		case "none":
			return undefined;
		case "https":
			return "https://github.com/acme/jabbu-pocket.git";
		case "scp-git":
			return "git@github.com:acme/jabbu-pocket.git";
		case "scp-plain":
			return "git@github.com:acme/jabbu-pocket";
		case "local":
			return "/tmp/live-repo";
		case "file":
			return "file:///tmp/live-repo";
		case "file-localhost":
			return "file://localhost/tmp/live-repo";
	}
}

/** The canned git answers for one case: origin URL, deny config, bare flag, HEAD, origin/HEAD. */
function gitFor(
	url: string | undefined,
	deny: string | undefined,
	head: Head,
	bare: boolean,
	originHead: string | undefined,
) {
	return async (args: string[]) => {
		if (args.includes("get-url"))
			return url === undefined
				? { code: 1, stdout: "", stderr: "error: No such remote 'origin'" }
				: { code: 0, stdout: `${url}\n`, stderr: "" };
		if (args.includes("receive.denyCurrentBranch"))
			return deny === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${deny}\n`, stderr: "" };
		if (args.includes("--is-bare-repository")) return { code: 0, stdout: `${bare ? "true" : "false"}\n`, stderr: "" };
		if (args.includes("refs/remotes/origin/HEAD"))
			return originHead === undefined
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `origin/${originHead}\n`, stderr: "" };
		if (args.includes("symbolic-ref") && args[args.length - 1] === "HEAD") {
			const ref = head === "main" ? "refs/heads/main" : head === "other" ? "refs/heads/other" : undefined;
			return ref === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${ref}\n`, stderr: "" };
		}
		if (args.includes("rev-parse") && args[args.length - 1] === "HEAD")
			return head === "detached"
				? { code: 0, stdout: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", stderr: "" }
				: { code: 1, stdout: "", stderr: "" };
		throw new Error(`unexpected git call: ${args.join(" ")}`);
	};
}

/** The refusal the spec predicts for one case. */
function expectedRefused(
	urlKind: UrlKind,
	deny: string | undefined,
	bare: boolean,
	head: Head,
	baseBranch: string | undefined,
	originHead: string | undefined,
): boolean {
	if (urlKind === "none" || urlKind === "https") return false;
	if (urlKind === "scp-git") return false;
	if (urlKind === "scp-plain") return true;
	if (deny !== "ignore" && deny !== "updateInstead") return false;
	if (bare) return false;
	const branch = baseBranch ?? originHead;
	if (head === "main" || head === "other") {
		if (branch === undefined) return true;
		return head === branch;
	}
	if (head === "detached") return false;
	return true; // unreadable HEAD in a non-bare repository stays refused
}

describe("liveCheckoutRefusal properties (r59 F5)", () => {
	test("the refusal follows the decision table: only a permissive deny on the pushed branch, or an unreadable HEAD", async () => {
		await assertAsyncProp(
			fc.asyncProperty(caseArb, async (c) => {
				const url = urlOf(c.urlKind);
				const reason = await liveCheckoutRefusal(
					gitFor(url, c.deny, c.head, c.bare, c.originHead),
					"/repo",
					c.baseBranch,
				);
				expect(reason !== undefined).toBe(
					expectedRefused(c.urlKind, c.deny, c.bare, c.head, c.baseBranch, c.originHead),
				);
			}),
		);
	});
});
