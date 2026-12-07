import { describe, test } from "bun:test";
import * as fc from "fast-check";
import { ancestorOf } from "../src/lanes/land";
import type { GitResult, GitRunner } from "../src/lanes/verify";
import { assertAsyncProp } from "./helpers/prop";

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
