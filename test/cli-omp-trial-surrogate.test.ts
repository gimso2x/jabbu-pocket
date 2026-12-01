import { afterEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The trial's failure details cut a stderr tail and an answer head in UTF-16 code units: a cut
// inside an emoji pair must drop the orphaned half, never print it.

let root: string;
let home: string;
let mode: "exit" | "answer" | "keep" = "exit";

// slice(-2_000) keeps from the LOW half of the emoji; slice(0, 500) keeps the HIGH half at its end.
const STDERR_SPLIT = "A".repeat(1998) + "😀" + "B".repeat(1999);
const STDERR_ALIGNED = "A".repeat(1999) + "😀" + "B".repeat(1998);
const ANSWER_SPLIT = "x".repeat(499) + "😀" + "y".repeat(50);

class FakeRpcOmpDriver {
	private exitCb: ((info: { code: number; stderr: string }) => void) | undefined;
	private finalCb: ((f: unknown) => void) | undefined;
	constructor(_opts: unknown) {}
	onFinal(cb: (f: unknown) => void): void {
		this.finalCb = cb;
	}
	onExit(cb: (info: { code: number; stderr: string }) => void): void {
		this.exitCb = cb;
	}
	async start(): Promise<void> {}
	async prompt(_text: string): Promise<void> {
		if (mode === "exit") this.exitCb?.({ code: 1, stderr: STDERR_SPLIT });
		else if (mode === "keep") this.exitCb?.({ code: 1, stderr: STDERR_ALIGNED });
		else this.finalCb?.({ status: "completed", text: ANSWER_SPLIT });
	}
	async stop(): Promise<void> {}
}

await mock.module("../src/omp/rpc-driver", () => ({
	RpcOmpDriver: FakeRpcOmpDriver,
	TAIL_WAIT_MS: 900000,
	TAIL_POLL_MS: 10000,
	TAIL_WAIT_START_EVENT: "tail_wait_start",
	TAIL_WAIT_END_EVENT: "tail_wait_end",
	leafIdViaCursor: async () => {
		throw new Error("not expected in these tests");
	},
}));

const { ompCommand } = await import("../src/cli/omp");

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function setup(): void {
	root = mkdtempSync(join(tmpdir(), "jabbu-cli-omp-surrogate-"));
	home = join(root, "jabbu-home");
	mkdirSync(join(home, "secrets"), { recursive: true });
	chmodSync(home, 0o700);
	const fakeOmp = join(root, "omp");
	writeFileSync(fakeOmp, "#!/bin/sh\necho 'omp/0.0.0-test'\n");
	chmodSync(fakeOmp, 0o755);
	writeFileSync(
		join(home, "config.json"),
		JSON.stringify({
			schemaVersion: 1,
			channels: {
				discord: {
					ownerUserId: "100000000000000001",
					applicationId: "600000000000000000",
					botTokenFile: "secrets/bot.token",
				},
			},
			ompExecutable: fakeOmp,
			workspaceDir: "workspace",
		}),
	);
}

function hasUnpaired(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c >= 0xdc00 && c <= 0xdfff && !(i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff))
			return true;
		if (
			c >= 0xd800 &&
			c <= 0xdbff &&
			!(i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff)
		)
			return true;
	}
	return false;
}

async function runTrial(): Promise<string> {
	const lines: string[] = [];
	const origWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: unknown) => {
		lines.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		await ompCommand(["trial"], home, { HOME: root, PATH: "/usr/bin:/bin" });
	} finally {
		process.stdout.write = origWrite;
	}
	return lines.join("");
}

describe("omp trial failure details vs surrogate pairs", () => {
	test("exit detail's stderr tail drops the orphaned low half at the cut", async () => {
		setup();
		mode = "exit";
		const out = await runTrial();
		expect(out).toContain("omp trial failed: rpc");
		expect(hasUnpaired(out)).toBe(false);
	});

	test("no-OK detail's answer head drops the orphaned high half at the cap", async () => {
		setup();
		mode = "answer";
		const out = await runTrial();
		expect(out).toContain("no OK in the answer");
		expect(hasUnpaired(out)).toBe(false);
	});

	test("an aligned pair at the cut survives whole (keep case)", async () => {
		setup();
		mode = "keep";
		const out = await runTrial();
		expect(out).toContain("omp trial failed: rpc");
		expect(out).toContain("😀");
		expect(hasUnpaired(out)).toBe(false);
	});
});
