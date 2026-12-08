import { describe, expect, test } from "bun:test";
import { maskCheckErrorMessage } from "../src/monitors/monitor-text";
import { displayWatchRoot } from "../src/redact";

describe("monitor display masking", () => {
	test("maskCheckErrorMessage keeps the first line only and masks local paths", () => {
		expect(
			maskCheckErrorMessage(
				"watch start failed: cannot be read: /home/private/dir and ~/secret/key\nsecond line ignored",
			),
		).toBe("watch start failed: cannot be read: <path> and <path>");
		expect(maskCheckErrorMessage("watch error: /a/b/c")).toBe("watch error: <path>");
		expect(maskCheckErrorMessage("spawn failed: EACCES")).toBe("spawn failed: EACCES");
	});

	test("maskCheckErrorMessage redacts secret shapes and clips to 120 characters", () => {
		expect(maskCheckErrorMessage("watch error: token=xoxb-TEST-0 at /home/x")).toBe(
			"watch error: token=[REDACTED] at <path>",
		);
		expect(maskCheckErrorMessage(`watch error: ${"x".repeat(150)}`)).toHaveLength(120);
	});

	test("displayWatchRoot shows the last segment only", () => {
		expect(displayWatchRoot("/srv/secret-parent/inbox")).toBe("inbox");
		expect(displayWatchRoot("/srv/parent/docs")).toBe("docs");
		expect(displayWatchRoot("/")).toBe("/");
	});
});
