// Work lanes always run on this machine: a `host` other than blank/"local" is refused with `remote_lane_removed`.
import { describe, expect, test } from "bun:test";
import { parseStartArgs } from "../src/lanes/start-args";

describe("parseStartArgs host (remote lanes removed)", () => {
	test('blank, absent and any-case "local" are accepted', () => {
		expect(() => parseStartArgs({ host: "local" }, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "LOCAL" }, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "  local  " }, undefined)).not.toThrow();
		expect(() => parseStartArgs({ host: "" }, undefined)).not.toThrow();
		expect(() => parseStartArgs({}, undefined)).not.toThrow();
	});

	test('host "build-box" is refused with remote_lane_removed', () => {
		expect(() => parseStartArgs({ host: "build-box" }, undefined)).toThrow("remote_lane_removed");
		expect(() => parseStartArgs({ host: "auto" }, undefined)).toThrow("remote_lane_removed");
	});
});
