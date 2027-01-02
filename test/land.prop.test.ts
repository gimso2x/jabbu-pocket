import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { liveCheckoutRefusal } from "../src/lanes/hidden-changes";
import { ancestorOf } from "../src/lanes/land";
import { LandProbeCache } from "../src/lanes/land-outside";
import { coordinationRefusals } from "../src/lanes/lane-diff";
import type { GitResult, GitRunner } from "../src/lanes/verify";
import { assertAsyncProp, assertProp } from "./helpers/prop";

// `ancestorOf` over a stubbed git: `merge-base --is-ancestor` never means "not an ancestor" on 128 — it fetches
// once and asks again. The property ranges over every exit code the check can return, so the 128 misread (r57 F3)
// cannot come back in either caller (`pushOnce`, `pushedOutside`).

const result = (code: number): GitResult => ({ code, stdout: "", stderr: "" });

describe("ancestorOf exit-code handling", () => {
	test("128 is unknown, never 'not an ancestor': fetch once, then the re-check decides", async () => {
		await assertAsyncProp(
			fc.asyncProperty(
				fc.constantFrom(0, 1, 128, 129),
				fc.constantFrom(0, 1),
				fc.constantFrom(0, 1),
				async (firstCode, fetchCode, secondCode) => {
					const calls: string[][] = [];
					let merges = 0;
					const git: GitRunner = async (args) => {
						calls.push(args);
						if (args.includes("fetch")) return result(fetchCode);
						merges += 1;
						return result(merges === 1 ? firstCode : secondCode);
					};
					const got = await ancestorOf(git, "/repo", "main", "a".repeat(40), "b".repeat(40));
					const fetches = calls.filter((args) => args.includes("fetch"));
					if (firstCode === 0) {
						if (got !== true) throw new Error(`code 0 must be an ancestor, got ${got}`);
						if (fetches.length !== 0) throw new Error("code 0 must not fetch");
					} else if (firstCode === 1) {
						if (got !== false) throw new Error(`code 1 must not be an ancestor, got ${got}`);
						if (fetches.length !== 0) throw new Error("code 1 must not fetch");
					} else if (firstCode === 128) {
						if (fetches.length !== 1) throw new Error(`code 128 must fetch exactly once, got ${fetches.length}`);
						if (fetches[0]?.[3] !== "origin" || fetches[0]?.[4] !== "main")
							throw new Error(`code 128 must fetch origin main, got ${fetches[0]?.join(" ")}`);
						if (fetchCode !== 0) {
							if (got !== false) throw new Error(`a failed fetch must leave it unknown (false), got ${got}`);
						} else if (got !== (secondCode === 0)) {
							throw new Error(`after a fetch, the re-check decides: second ${secondCode}, got ${got}`);
						}
					} else {
						if (got !== false) throw new Error(`code ${firstCode} must not be an ancestor, got ${got}`);
						if (fetches.length !== 0) throw new Error(`code ${firstCode} must not fetch`);
					}
				},
			),
			50,
		);
	});
});

/** The oracle's copy of the cause rule: the same counted reason with a different count is the same cause. */
function causeOf(reason: string): string {
	return reason.replace(/^머지를 \d+번 끝내지 못함: /, "").replace(/ — \d+번째라 [\s\S]*$/, "");
}

describe("LandProbeCache.firstLandBlocked properties (r59 F6)", () => {
	test("a triple tells exactly once until the set is pruned, and a changed cause is a new tell", () => {
		assertProp(
			fc.property(
				fc.array(
					fc.record({
						name: fc.constantFrom("L-1", "L-2"),
						sha: fc.integer({ min: 0, max: 1100 }).map((n) => `sha${n}`),
						reason: fc.constantFrom(
							"check failed",
							"merge conflict",
							"timeout",
							"머지를 2번 끝내지 못함: boom",
							"머지를 3번 끝내지 못함: boom",
							"머지를 3번 끝내지 못함: other",
							"main(132bd2babe66)가 레인 커밋보다 앞서 있어 ff 불가 — 2번째라 레인에 다시 맡기지 않았습니다. 직접 rebase하거나 `!reopen`·`폐기`로 정해 주세요.",
							"main(132bd2babe66)가 레인 커밋보다 앞서 있어 ff 불가 — 3번째라 레인에 다시 맡기지 않았습니다. 직접 rebase하거나 `!reopen`·`폐기`로 정해 주세요.",
						),
					}),
					{ minLength: 1, maxLength: 1200 },
				),
				(calls) => {
					const cache = new LandProbeCache();
					const told = new Set<string>();
					for (const { name, sha, reason } of calls) {
						if (told.size > 1000) told.clear();
						const key = `${name}:${sha}:${causeOf(reason)}`;
						expect(cache.firstLandBlocked(name, sha, reason)).toBe(!told.has(key));
						told.add(key);
					}
				},
			),
		);
	});
});

/** The coordination-file rule, restated from the spec: a path refuses only when its file section carries a hunk. */
const COORDINATION_FILE = /(?:^|\/)doc\/boulder\.json$/;

const pathArb = fc.constantFrom(
	"doc/boulder.json",
	"x/doc/boulder.json",
	"doc/state/boulder.json",
	"doc/other.json",
	"src/a.ts",
	"doc/boulder.json.bak",
	"doc/boulder.md",
);

interface Section {
	oldPath: string;
	newPath: string;
	hunk: boolean;
}

const sectionArb: fc.Arbitrary<Section> = fc.oneof(
	fc.record({ oldPath: pathArb, newPath: pathArb, hunk: fc.boolean() }),
	fc.record({ oldPath: fc.constant("/dev/null"), newPath: pathArb, hunk: fc.constant(true) }),
	fc.record({ oldPath: pathArb, newPath: fc.constant("/dev/null"), hunk: fc.constant(true) }),
);

function render(sections: readonly Section[]): string {
	return sections
		.map((section) => {
			const old = section.oldPath === "/dev/null" ? "/dev/null" : `a/${section.oldPath}`;
			const next = section.newPath === "/dev/null" ? "/dev/null" : `b/${section.newPath}`;
			const body = section.hunk ? "@@ -1 +1 @@\n- old\n+ new\n" : "similarity index 100%\n";
			return `diff --git a/${section.oldPath} b/${section.newPath}\n--- ${old}\n+++ ${next}\n${body}`;
		})
		.join("");
}

/** The refused paths the spec predicts for these sections, each once. */
function expected(sections: readonly Section[]): string[] {
	const paths = new Set<string>();
	for (const section of sections) {
		if (!section.hunk) continue;
		for (const path of [section.oldPath, section.newPath]) if (COORDINATION_FILE.test(path)) paths.add(path);
	}
	return [...paths].sort();
}

describe("coordinationRefusals properties (r59 F4)", () => {
	test("a section refuses exactly its coordination paths, and only when it carries a hunk", () => {
		assertProp(
			fc.property(fc.array(sectionArb, { minLength: 1, maxLength: 5 }), (sections) => {
				const refused = coordinationRefusals(render(sections))
					.map((refusal) => refusal.excerpt.split(":")[0] as string)
					.sort();
				expect(refused).toEqual(expected(sections));
			}),
		);
	});
});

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
