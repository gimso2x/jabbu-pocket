import { describe, expect, test } from "bun:test";
import { parseDiff } from "../src/dashboard/diff";
import { unquoteGitPath } from "../src/dashboard/git-quoted-path";

/** One added file the way `git diff` writes it; `header` is the text after `diff --git `. */
const added = (header: string, plus: string): string =>
	`diff --git ${header}\nnew file mode 100644\nindex 0000000..d00491f\n--- /dev/null\n+++ ${plus}\n@@ -0,0 +1 @@\n+one\n`;

describe("parseDiff paths", () => {
	test("a path git quotes (a double quote, a control byte, a backslash) is read back exactly", () => {
		const cases: Array<[string, string]> = [
			['q"uote.txt', String.raw`"a/q\"uote.txt" "b/q\"uote.txt"`],
			["ctl\u0001.txt", String.raw`"a/ctl\001.txt" "b/ctl\001.txt"`],
			["del\u007f.txt", String.raw`"a/del\177.txt" "b/del\177.txt"`],
			['both"\\.txt', String.raw`"a/both\"\\.txt" "b/both\"\\.txt"`],
			['"leading.txt', String.raw`"a/\"leading.txt" "b/\"leading.txt"`],
			// Plain string, not String.raw: bun turns non-ASCII in a raw template into \u escapes.
			['한"글.txt', '"a/한\\"글.txt" "b/한\\"글.txt"'],
			["tab\t.txt", String.raw`"a/tab\t.txt" "b/tab\t.txt"`],
			["nl\nname.txt", String.raw`"a/nl\nname.txt" "b/nl\nname.txt"`],
		];
		for (const [path, header] of cases) {
			const plus = header.slice(header.indexOf(' "b/') + 1);
			expect(parseDiff(added(header, plus)).files.map((file) => file.path)).toEqual([path]);
		}
	});

	test("plain paths with spaces stay as they were, and two files keep their own paths", () => {
		const text = `${added("a/with space.txt b/with space.txt", "b/with space.txt")}${added(String.raw`"a/q\"x.txt" "b/q\"x.txt"`, String.raw`"b/q\"x.txt"`)}`;
		expect(parseDiff(text).files.map((file) => file.path)).toEqual(["with space.txt", 'q"x.txt']);
	});

	test("unquoteGitPath decodes octal UTF-8 bytes and refuses what is not one quoted token", () => {
		expect(unquoteGitPath(String.raw`"a/\355\225\234.txt" "b/\355\225\234.txt"`)).toBe("a/한.txt");
		expect(unquoteGitPath("a/plain b/plain")).toBeUndefined();
		expect(unquoteGitPath('"a/unterminated')).toBeUndefined();
	});
});
