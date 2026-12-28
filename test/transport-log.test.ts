import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TransportLog } from "./helpers/daemon-process";

let dir: string;
let path: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-transport-log-"));
	path = join(dir, "transport.jsonl");
	writeFileSync(path, "");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const line = (content: string): string => `${JSON.stringify({ method: "createMessage", id: "1", content })}\n`;

test("a post written right behind another one is seen", async () => {
	// 0.3ms apart, from another process: the reader wakes for the first line and the second is there a moment later.
	const writer = `const { appendFileSync } = require("node:fs");
		const [path, first, second] = process.argv.slice(1);
		appendFileSync(path, first);
		for (const end = Bun.nanoseconds() + 300_000; Bun.nanoseconds() < end; );
		appendFileSync(path, second);`;
	const log = new TransportLog(path);
	const seen = log.waitFor((posts) => posts.some((post) => post.text === "second"), "the second post", 4_000);
	const proc = Bun.spawn(["bun", "-e", writer, path, line("first"), line("second")], { stderr: "inherit" });
	await seen;
	expect(await proc.exited).toBe(0);
});

test("a half-written last line is not a post until it is whole", () => {
	const log = new TransportLog(path);
	const whole = line("whole");
	appendFileSync(path, whole.slice(0, 20));
	expect(log.posts()).toEqual([]);
	appendFileSync(path, whole.slice(20));
	expect(log.posts().map((post) => post.text)).toEqual(["whole"]);
});

test("a post that never comes fails with what was posted instead", async () => {
	appendFileSync(path, line("other"));
	const wait = new TransportLog(path).waitFor((posts) => posts.length > 1, "two posts", 20);
	await expect(wait).rejects.toThrow('never happened within 20ms: two posts; posts: ["other"]');
});
