import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { REDACTED, redact } from "../src/redact";
import { maskHomePath } from "../src/redact-home";

describe("maskHomePath", () => {
	test("replaces the home prefix with ~ at path boundaries", () => {
		expect(maskHomePath("/home/alice/work/app.ts", "/home/alice")).toBe("~/work/app.ts");
		expect(maskHomePath("cwd=/home/alice", "/home/alice")).toBe("cwd=~");
		expect(maskHomePath('"/home/alice/.config" and (/home/alice/bin)', "/home/alice/")).toBe('"~/.config" and (~/bin)');
	});

	test("leaves sibling user names and nested suffixes untouched", () => {
		expect(maskHomePath("/home/alice2/work", "/home/alice")).toBe("/home/alice2/work");
		expect(maskHomePath("/home/alice-dev/work", "/home/alice")).toBe("/home/alice-dev/work");
		expect(maskHomePath("/var/home/alice/work", "/home/alice")).toBe("/var/home/alice/work");
	});

	test("ignores empty or root home directories", () => {
		expect(maskHomePath("/etc/hosts", "/")).toBe("/etc/hosts");
		expect(maskHomePath("/etc/hosts", "")).toBe("/etc/hosts");
	});

	test("redact() masks both secrets and the current home directory", () => {
		const home = (process.env.HOME ?? homedir()).replace(/\/+$/, "");
		if (home.length <= 1) return;
		const fakeKey = ["sk", "0000000000000000"].join("-");
		const out = redact(`token=${fakeKey} path=${home}/work/secret.log`);
		expect(out).toBe(`token=${REDACTED} path=~/work/secret.log`);
	});
});
