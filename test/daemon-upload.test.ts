import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadCommand } from "../src/cli/upload";
import type { DaemonContext } from "../src/daemon/daemon-context";
import type { DaemonIpcHost } from "../src/daemon/daemon-ipc";
import { handleIpc } from "../src/daemon/daemon-ipc";
import type { DaemonTaskLanding } from "../src/daemon/daemon-task-land";
import { handleUploadIpc } from "../src/daemon/daemon-upload";
import { startIpcServer } from "../src/daemon/ipc";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const GUILD = "300000000000000001";
const CH = "111111111111111111";
const THREAD = "700000000000000001";

let tempDirs: string[];
let homeDir: string;
let workspaceDir: string;
let transport: FakeDiscordTransport;
let channel: DiscordChannel;
let ctx: DaemonContext;
let logs: string[];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	tempDirs = [];
	homeDir = makeTempDir("jabbu-upload-home-");
	workspaceDir = join(homeDir, "workspace");
	mkdirSync(join(homeDir, "secrets"), { recursive: true });
	mkdirSync(workspaceDir, { recursive: true });
	logs = [];
	transport = new FakeDiscordTransport({ botUserId: BOT });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	transport.setChannel({ id: THREAD, type: 11, guildId: GUILD, parentId: CH });
	channel = new DiscordChannel(transport, { ownerUserId: OWNER });
	const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact });
	ctx = {
		options: { config: { homeDir, workspaceDir } },
		channels: registryOf(channel),
		log,
	} as unknown as DaemonContext;
});

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("daemon upload IPC", () => {
	test("handleUploadIpc and handleIpc op:upload upload a workspace file, redact comment, and return permalink", async () => {
		const reportPath = join(workspaceDir, "eval.md");
		writeFileSync(reportPath, "# evaluation\n", "utf8");

		const fakeToken = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
		const reply = (await handleIpc(ctx, {} as unknown as DaemonIpcHost, {} as unknown as DaemonTaskLanding, {
			op: "upload",
			origin: `discord/ch/${CH}/t/${THREAD}`,
			path: "eval.md",
			title: "Eval",
			comment: `token=${fakeToken}`,
		})) as { ok?: boolean; fileId?: string; url?: string };

		expect(reply.ok).toBe(true);
		expect(typeof reply.fileId).toBe("string");
		expect(reply.url).toBe(`https://discord.com/channels/${GUILD}/${THREAD}/${reply.fileId}`);
		const uploads = transport.calls.filter((call) => call.method === "uploadFile");
		expect(uploads).toHaveLength(1);
		expect(uploads[0]?.channelId).toBe(THREAD);
		expect(uploads[0]?.content).not.toContain(fakeToken);
		expect(logs.some((line) => line.includes("file_uploaded"))).toBe(true);
	});

	test("a permalink failure still returns fileId without url, and logs permalink_failed", async () => {
		const reportPath = join(workspaceDir, "eval.md");
		writeFileSync(reportPath, "# evaluation\n", "utf8");
		// Warm the channel cache so the upload's own lookup does not consume the queued failure.
		await channel.channelInfo(THREAD);
		transport.failNext.getChannel = [new Error("discord read failed")];
		const reply = (await handleUploadIpc(ctx, {
			origin: `discord/ch/${CH}/t/${THREAD}`,
			path: "eval.md",
		})) as { ok?: boolean; fileId?: string; url?: string };
		expect(reply.ok).toBe(true);
		expect(typeof reply.fileId).toBe("string");
		expect(reply.url).toBeUndefined();
		expect(logs.some((line) => line.includes("permalink_failed"))).toBe(true);
	});

	test("refuses files inside secrets or containing token-like secret strings without calling uploadFile", async () => {
		const secretFile = join(homeDir, "secrets", "bot-token");
		writeFileSync(secretFile, "secret-data", "utf8");
		const r1 = (await handleUploadIpc(ctx, {
			origin: `discord/ch/${CH}`,
			path: secretFile,
		})) as { ok?: boolean; error?: string };
		expect(r1.ok).toBe(false);
		expect(r1.error).toContain("protected directory");

		const leakedFile = join(workspaceDir, "leak.txt");
		writeFileSync(leakedFile, ["sk", "ant", "api03", "0123456789abcdefghij0123456789ab"].join("-"), "utf8");
		const r2 = (await handleUploadIpc(ctx, {
			origin: `discord/ch/${CH}`,
			path: leakedFile,
		})) as { ok?: boolean; error?: string };
		expect(r2.ok).toBe(false);
		expect(r2.error).toContain("token-like secret");
		expect(transport.calls.filter((call) => call.method === "uploadFile")).toHaveLength(0);
	});

	test("rejects missing origin/path and non-chat origins", async () => {
		const missing = (await handleUploadIpc(ctx, { origin: "", path: "a.md" })) as { ok?: boolean; error?: string };
		expect(missing.ok).toBe(false);
		expect(missing.error).toContain("needs origin and path");

		const nonChat = (await handleUploadIpc(ctx, { origin: "monitor/1", path: "a.md" })) as {
			ok?: boolean;
			error?: string;
		};
		expect(nonChat.ok).toBe(false);
		expect(nonChat.error).toContain("chat origin");
	});
});

describe("jabbu-pocket upload CLI", () => {
	test("returns exit 2 when --origin or --path is missing and exit 1 when home has no config.json", async () => {
		const origErr = process.stderr.write.bind(process.stderr);
		let stderrText = "";
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderrText += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			return true;
		}) as typeof process.stderr.write;
		try {
			expect(await uploadCommand(["--origin", `discord/ch/${CH}`], homeDir)).toBe(2);
			expect(stderrText).toContain("upload needs --origin and --path");
			stderrText = "";
			expect(await uploadCommand(["--origin", `discord/ch/${CH}`, "--path", "a.md"], homeDir)).toBe(1);
			expect(stderrText).toContain("no config.json");
		} finally {
			process.stderr.write = origErr;
		}
	});

	test("a successful upload without a message link warns on stderr but still exits 0", async () => {
		writeFileSync(join(homeDir, "config.json"), "{}\n");
		const server = startIpcServer(join(homeDir, "jabbu.sock"), async () => ({ ok: true, fileId: "999" }));
		const origOut = process.stdout.write.bind(process.stdout);
		const origErr = process.stderr.write.bind(process.stderr);
		let stdoutText = "";
		let stderrText = "";
		process.stdout.write = ((chunk: string | Uint8Array) => {
			stdoutText += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			return true;
		}) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderrText += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			return true;
		}) as typeof process.stderr.write;
		try {
			expect(await uploadCommand(["--origin", `discord/ch/${CH}`, "--path", "eval.md"], homeDir)).toBe(0);
			expect(stdoutText).toBe("uploaded fileId=999\n");
			expect(stderrText).toContain("upload: uploaded but the message link could not be built (fileId=999)");
		} finally {
			process.stdout.write = origOut;
			process.stderr.write = origErr;
			server.stop();
		}
	});
});
