import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sessionDirFor } from "../src/core/origin";
import { originDirName } from "../src/core/origin-dir";

// The 2026-12-09 lane whose session dir failed with ENAMETOOLONG (279 encoded bytes).
const LONG_LANE = "jabbu/work/다이어트-16-9-현황판-요청-미리보기를-빌드-사이에도-재사용하기-비밀값";

describe("originDirName", () => {
	test("a key that fits one path component keeps its plain encoded name", () => {
		const key = "jabbu/work/다이어트-16-8-현황판-피어-db-읽기-연결을-빌드-사이에-열어-두기";
		expect(encodeURIComponent(key).length).toBe(238);
		expect(originDirName(key)).toBe(encodeURIComponent(key));
		expect(originDirName("discord/ch/C0123456789")).toBe("discord%2Fch%2FC0123456789");
	});

	test("a longer key is shortened under 255 bytes, decodes to its head, and stays distinct per key", () => {
		const name = originDirName(LONG_LANE);
		expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
		expect(name).toMatch(/~[0-9a-f]{16}$/);
		const head = decodeURIComponent(name.replace(/~[0-9a-f]{16}$/, ""));
		expect(LONG_LANE.startsWith(head)).toBe(true);
		expect(head.startsWith("jabbu/work/다이어트")).toBe(true);
		expect(originDirName(LONG_LANE)).toBe(name);
		expect(originDirName(`${LONG_LANE}-2`)).not.toBe(name);
	});

	test("the session dir of a long lane key can be created", () => {
		const root = mkdtempSync(join(tmpdir(), "origin-dir-"));
		try {
			const dir = sessionDirFor(root, LONG_LANE, 2);
			mkdirSync(dir, { recursive: true });
			expect(basename(dir)).toBe("e2");
			expect(basename(dirname(dir))).toBe(originDirName(LONG_LANE));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
