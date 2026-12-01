// The monitor script payload and stderr tail cuts must not split a surrogate pair: the head cap and the
// keep-the-gate cut drop only a trailing high half, and the stderr tail drops only a leading low half.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SCRIPT_OUTPUT_CHARS, MAX_SCRIPT_STDERR_TAIL_CHARS, runScript } from "../src/monitors/script";

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const TRUNCATION_MARK = "\n...[truncated]...\n";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-monitors-script-surrogate-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function writeScript(name: string, body: string): string {
	const path = join(dir, name);
	writeFileSync(path, body);
	chmodSync(path, 0o755);
	return path;
}

test("the stdout payload cap drops only the trailing high half", async () => {
	const text = `${"A".repeat(MAX_SCRIPT_OUTPUT_CHARS - 1)}😀${"Z".repeat(30)}`;
	const script = writeScript("head.sh", `#!/bin/sh\nprintf '%s' '${text}'\nexit 0\n`);
	const result = await runScript([script], { scriptsRoot: dir, cwd: dir });
	expect(result.fired).toBe(true);
	expect(LONE.test(result.stdout)).toBe(false);
	expect(result.stdout).toBe("A".repeat(MAX_SCRIPT_OUTPUT_CHARS - 1));
});

test("the keep-the-gate cut drops only the high half and the wake gate survives", async () => {
	const gate = JSON.stringify({ wakeAgent: false });
	const keep = MAX_SCRIPT_OUTPUT_CHARS - gate.length - TRUNCATION_MARK.length;
	const text = `${"A".repeat(keep - 1)}😀${"Z".repeat(40)}\n${gate}`;
	const script = writeScript("gate.sh", `#!/bin/sh\nprintf '%s' '${text}'\nexit 0\n`);
	const result = await runScript([script], { scriptsRoot: dir, cwd: dir });
	expect(result.fired).toBe(true);
	expect(result.wakeOff).toBe(true);
	expect(LONE.test(result.stdout)).toBe(false);
	expect(result.stdout).toBe(`${"A".repeat(keep - 1)}${TRUNCATION_MARK}${gate}`);
});

test("the stderr tail drops only the leading low half", async () => {
	const text = `${"X".repeat(20)}😀${"B".repeat(MAX_SCRIPT_STDERR_TAIL_CHARS - 1)}`;
	const script = writeScript("tail.sh", `#!/bin/sh\nprintf '%s' '${text}' >&2\nexit 0\n`);
	const result = await runScript([script], { scriptsRoot: dir, cwd: dir });
	expect(result.fired).toBe(true);
	expect(LONE.test(result.stderr)).toBe(false);
	expect(result.stderr).toBe("B".repeat(MAX_SCRIPT_STDERR_TAIL_CHARS - 1));
});
