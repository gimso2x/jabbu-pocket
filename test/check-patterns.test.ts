import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { lowerPatternBaseline, patternViolations, scanPatterns } from "../src/dev/check-patterns";

const root = mkdtempSync(path.join(tmpdir(), "check-patterns-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function scan(files: Record<string, string>) {
	const dir = mkdtempSync(path.join(root, "t-"));
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		writeFileSync(path.join(dir, rel), text);
	}
	return scanPatterns(dir);
}

describe("check-patterns 규칙", () => {
	test("빈 catch는 형태와 공백에 상관없이 센다", () => {
		const counts = scan({
			"src/a.ts": "try { f(); } catch {}\ntry {\n} catch (e) {\n}\ntry { g(); } catch (e) {   }\n",
		});
		expect(counts["src/a.ts"]).toEqual({ "empty-catch": 3 });
	});

	test("내용 있는 catch·주석만 든 catch는 빈 catch가 아니다", () => {
		const counts = scan({ "src/a.ts": "try {} catch (e) { log(e); }\ntry {} catch { /* x */ }\n" });
		expect(counts).toEqual({});
	});

	test("catch-ok 표지는 같은 줄이나 바로 앞 줄에서만 허용한다", () => {
		const counts = scan({
			"src/a.ts": [
				"try {} catch {} // catch-ok: 닫기 실패는 무시",
				"// catch-ok: 정리 실패는 무시",
				"try {} catch {}",
				"// catch-ok:",
				"try {} catch {}",
				"// catch-ok: 너무 멀다",
				"",
				"try {} catch {}",
			].join("\n"),
		});
		expect(counts["src/a.ts"]).toEqual({ "empty-catch": 2 });
	});

	test("as unknown as는 줄 주석 안에서는 세지 않는다", () => {
		const counts = scan({
			"src/a.ts": "const a = x as unknown as Foo;\n// y as unknown as Bar\nconst b = z as unknown as Baz;\n",
		});
		expect(counts["src/a.ts"]).toEqual({ "as-unknown-as": 2 });
	});

	test("손으로 짠 tmp+rename은 잡고 헬퍼 파일·atomic-ok 표지·무관한 rename은 건너뛴다", () => {
		const counts = scan({
			"src/atomic-write.ts": "renameSync(tmp, path);\n",
			"src/a.ts": [
				"renameSync(tmp, target);",
				'renameSync(file + ".tmp-1", file);',
				"renameSync(staged, target);",
				"// atomic-ok: 두 파일 교체",
				"renameSync(stagedSlot, newest);",
				'renameSync(from, path + ".1");',
			].join("\n"),
		});
		expect(counts).toEqual({ "src/a.ts": { "hand-atomic-write": 3 } });
	});
});

describe("check-patterns 기준선 래칫", () => {
	const counts = { "src/a.ts": { "empty-catch": 2, "as-unknown-as": 1 } };

	test("기준선과 같거나 적으면 통과하고 늘면 대신 쓸 것을 담아 실패한다", () => {
		expect(patternViolations(counts, counts)).toEqual([]);
		expect(patternViolations(counts, { "src/a.ts": { "empty-catch": 3, "as-unknown-as": 1 } })).toEqual([]);
		const over = patternViolations(counts, { "src/a.ts": { "empty-catch": 1 } });
		expect(over).toHaveLength(2);
		expect(over[0]).toContain("src/a.ts: empty-catch 2건 > 기준선 1건");
		expect(over[0]).toContain("catch-ok");
		expect(over[1]).toContain("src/a.ts: as-unknown-as 1건 > 기준선 0건");
	});

	test("기준선에 없는 새 파일의 위반은 0건 기준으로 실패한다", () => {
		expect(patternViolations({ "src/new.ts": { "empty-catch": 1 } }, {})).toHaveLength(1);
	});

	test("--update는 줄어든 건수만 내리고 0이 된 것과 지운 파일은 뺀다", () => {
		const baseline = {
			"src/a.ts": { "empty-catch": 3, "as-unknown-as": 1 },
			"src/gone.ts": { "empty-catch": 1 },
		};
		expect(lowerPatternBaseline({ "src/a.ts": { "empty-catch": 1, "as-unknown-as": 5 } }, baseline)).toEqual({
			"src/a.ts": { "empty-catch": 1, "as-unknown-as": 1 },
		});
	});

	test("--update는 새로 생긴 위반을 기준선에 넣지 않는다", () => {
		expect(lowerPatternBaseline({ "src/new.ts": { "empty-catch": 1 } }, {})).toEqual({});
	});
});

describe("check-patterns wallclock-deadline (I23)", () => {
	test("단조 시계 파일의 Date.now()·인자 없는 new Date()를 잡는다", () => {
		const counts = scan({
			"src/daemon/ipc-pump.ts": "const a = Date.now() + 5;\nconst b = new Date();\nconst c = new Date(0);\n",
		});
		expect(counts["src/daemon/ipc-pump.ts"]).toEqual({ "wallclock-deadline": 2 });
	});

	test("wallclock-ok 표지는 같은 줄이나 바로 앞 줄에서만 허용한다", () => {
		const counts = scan({
			"src/daemon/ipc-pump.ts": [
				"const a = Date.now(); // wallclock-ok: 로그 시각",
				"// wallclock-ok: 달력",
				"const b = Date.now();",
				"// wallclock-ok:",
				"const c = Date.now();",
				"// wallclock-ok: 너무 멀다",
				"",
				"const d = Date.now();",
			].join("\n"),
		});
		expect(counts["src/daemon/ipc-pump.ts"]).toEqual({ "wallclock-deadline": 2 });
	});

	test("목록 밖 파일은 걸리지 않는다", () => {
		expect(scan({ "src/other.ts": "const a = Date.now();\n" })).toEqual({});
	});
});
