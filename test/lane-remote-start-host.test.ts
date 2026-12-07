// r59 remote-lane F8: `startHostOf` treats "LOCAL"/"Local" as this machine and refuses control characters without
// echoing them into the error message (a control character can never name a configured host).
import { describe, expect, test } from "bun:test";
import { parseStartArgs, startHostOf } from "../src/lanes/start-args";

describe("startHostOf (r59 remote-lane F8)", () => {
	test('"LOCAL" and "Local" (and surrounding blanks) are this machine, like "local"', () => {
		expect(startHostOf("LOCAL")).toBeUndefined();
		expect(startHostOf("Local")).toBeUndefined();
		expect(startHostOf("  local  ")).toBeUndefined();
		expect(startHostOf("")).toBeUndefined();
		expect(startHostOf(undefined)).toBeUndefined();
		expect(startHostOf("node2")).toBe("node2");
	});

	test("a host with a control character is refused without echoing the value", () => {
		expect(() => startHostOf("node\n2")).toThrow("host에 제어 문자를 쓸 수 없습니다.");
		try {
			startHostOf("node\n2");
			expect.unreachable();
		} catch (error) {
			expect((error as Error).message).toBe("host에 제어 문자를 쓸 수 없습니다.");
			expect((error as Error).message).not.toContain("\n");
		}
		expect(() => startHostOf("node\t2")).toThrow("host에 제어 문자를 쓸 수 없습니다.");
	});

	test("the start boundary sees LOCAL as local and still names an unknown host plainly", () => {
		// "LOCAL" passes the host boundary entirely: no host refusal is raised.
		expect(() => parseStartArgs({ host: "LOCAL" }, undefined, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "node\n2" }, undefined, undefined)).toThrow(
			"host에 제어 문자를 쓸 수 없습니다.",
		);
		expect(() => parseStartArgs({ host: "ghost" }, undefined, undefined)).toThrow("알 수 없는 호스트: ghost");
	});
});
