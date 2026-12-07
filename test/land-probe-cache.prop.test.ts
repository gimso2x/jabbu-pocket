import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { LandProbeCache } from "../src/lanes/land-outside";
import { assertProp } from "./helpers/prop";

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
