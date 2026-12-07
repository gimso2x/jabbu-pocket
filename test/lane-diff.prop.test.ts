import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { coordinationRefusals } from "../src/lanes/lane-diff";
import { assertProp } from "./helpers/prop";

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
