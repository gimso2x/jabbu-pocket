// `test:related` 고르기에서 타입만 import하는 쪽은 소스를 실행하지 않는다: 진짜 임시 git 저장소로 확인합니다.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { selectRelatedTests } from "../scripts/test-related";
import { git } from "./helpers/git-fixtures";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

function write(repo: string, path: string, content: string): void {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), content);
}

/** `src/policy.ts`를 `src/land.ts`가 값으로 import하는 저장소에 `files`를 더해, 정책을 바꾼 뒤 고른 테스트. */
function select(files: Record<string, string>): string[] {
	const repo = tempDir("related-types-");
	const all: Record<string, string> = {
		"src/policy.ts": "export type Policy = number;\nexport const policy: Policy = 1;\n",
		"src/land.ts": 'import { policy } from "./policy";\nexport const land = () => policy;\n',
		"test/land.test.ts": 'import { land } from "../src/land";\n',
		...files,
	};
	for (const [path, content] of Object.entries(all)) write(repo, path, content);
	git(repo, "init", "-q");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	git(repo, "tag", "base");
	write(repo, "src/policy.ts", "export type Policy = number;\nexport const policy: Policy = 2;\n");
	return [...selectRelatedTests(repo, "base").selected]
		.map(([file, reason]) => `${file.replace(/^test\/|\.test\.ts$/g, "")}:${reason}`)
		.sort();
}

describe("test:related with type-only imports", () => {
	test("type-only direct tests stay selected and do not stop the climb to the running module", () => {
		expect(
			select({
				"test/a.test.ts": '// 한글 주석\nimport type { Policy } from "../src/policy";\n',
				"test/b.test.ts": 'import { type Policy } from "../src/policy";\n',
				"test/c.test.ts": 'export type { Policy } from "../src/policy";\n',
				"test/d.test.ts": 'type M = typeof import("../src/policy");\n',
			}),
		).toEqual(["a:direct", "b:direct", "c:direct", "d:direct", "land:climbed"]);
	});

	test.each([
		["a value import", 'import { policy } from "../src/policy";\n'],
		["a mixed specifier list", 'import { type Policy, policy } from "../src/policy";\n'],
		["separate type and value imports", 'import {type Policy} from "../src/policy";\nimport "../src/policy";\n'],
		["a dynamic import", 'import type { Policy } from "../src/policy";\nawait import("../src/policy");\n'],
	])("a direct test with %s stops the climb", (_name, content) => {
		expect(select({ "test/a.test.ts": content })).toEqual(["a:direct"]);
	});

	test("a type-only user of a middle module does not stop the climb past it", () => {
		expect(
			select({
				"test/land.test.ts": 'import type { land } from "../src/land";\n',
				"src/manager.ts": 'import { land } from "./land";\nexport const manager = land;\n',
				"test/manager.test.ts": 'import { manager } from "../src/manager";\n',
			}),
		).toEqual(["land:climbed", "manager:climbed"]);
	});

	test("a type-only source importer does not stop the climb through the running importer", () => {
		expect(
			select({
				"src/shape.ts": 'import type { Policy } from "./policy";\nexport const shape: Policy = 0;\n',
				"test/shape.test.ts": 'import { shape } from "../src/shape";\n',
				"src/land.ts": 'import { policy } from "./policy";\nexport const land = () => policy;\n',
				"src/manager.ts": 'import { land } from "./land";\nexport const manager = land;\n',
				"test/land.test.ts": 'import { manager } from "../src/manager";\n',
			}),
		).toEqual(["land:climbed", "shape:climbed"]);
	});
});
