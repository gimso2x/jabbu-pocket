import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import { checkRemoteStart } from "../src/dispatch/remote-preflight";
import { runSimpleWithOffload } from "../src/dispatch/simple-remote";
import { buildDispatchTool, gateHandoff } from "../src/dispatch/tool";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { createHostHealthCache } from "../src/ops/host-health";
import { createRemoteProbeCache } from "../src/ops/remote-capacity";
import { ApprovalBroker, type ApprovalDetail, approvalActionId } from "../src/safety/approval";
import { scanHandoffBrief } from "../src/safety/handoff-risk";
import { openStore } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { hasButtons, OWNER, OWNER_DM, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { within } from "./helpers/within";

const silent = { info() {}, warn() {} };
const signal = new AbortController().signal;
let home: string;

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-safety-dispatch-remote-")));
	mkdirSync(join(home, "work"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Plays the host: the script an ssh argv carries, run by a local bash whose home is `home`. */
function onHost(argv: readonly string[], stdin?: string): RunProcessResult {
	const word = argv.at(-1) ?? "";
	const script = word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;
	const done = Bun.spawnSync(["bash", "-c", script], {
		cwd: tmpdir(),
		env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir() },
		stdin: Buffer.from(stdin ?? ""),
	});
	return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), timedOut: false };
}

describe("a remote directory under ~/", () => {
	test("the simple offload's print runs in the host's home, and an absolute path runs there", async () => {
		const ompBin = join(home, "omp");
		writeFileSync(ompBin, "#!/bin/bash\npwd -P\n", { mode: 0o755 });
		const run: ProcessRunner = async (cmd, options) => {
			const script = cmd.at(-1) ?? "";
			if (script.includes("/proc/meminfo"))
				return {
					code: 0,
					stdout: `MEM MemTotal: ${24 << 20}\nMEM MemAvailable: ${20 << 20}\nLOAD 0.2\nCPUS 4\nDISK ${80 * 1024 ** 3} ${100 * 1024 ** 3}\nWORKERS 0`,
					timedOut: false,
				};
			if (script.includes("PROFILE") && script.includes("--version"))
				return {
					code: 0,
					stdout: `OMP ${ompBin}\nVER v\nSDRUN ok\nCWD ${home}/work\nPROFILE skip\n`,
					timedOut: false,
				};
			return onHost(cmd, options.stdin);
		};
		for (const workDir of ["~/work", join(home, "work")]) {
			const result = await runSimpleWithOffload(
				{ task: "t", cwd: home, systemPromptAppendix: "F", ompBin: "/bin/omp-local", run },
				{
					originKey: "discord/ch/100",
					homeDir: "/h/.jabbu",
					workspaceDir: "/h/workspace",
					pinnedLocal: false,
					dispatchPool: { simpleOffload: true },
					dispatchHosts: {
						box: {
							ssh: "box",
							runtime: "ssh-omp",
							ompBin,
							workDir,
							pool: { enabled: true, weight: 25, maxWorkers: 4, minFreeMemGiB: 4, minFreeDiskGiB: 10 },
						},
					},
					probeCache: createRemoteProbeCache(),
					healthCache: createHostHealthCache(),
					log: silent,
				},
			);
			expect({ workDir, output: result.output }).toEqual({ workDir, output: join(home, "work") });
		}
	});

	/** The start check with a garbled health answer, which leaves the directory to the direct `realpath`. */
	const check = (cwd: string) =>
		checkRemoteStart({
			host: "box",
			entry: { ssh: "box", runtime: "ssh-omp" },
			cwd,
			workspaceDir: "/h/workspace",
			cache: createHostHealthCache(),
			run: async (cmd) =>
				(cmd.at(-1) ?? "").includes("--version") ? { code: 0, stdout: "???\n", timedOut: false } : onHost(cmd),
		});

	test("the worker start's direct resolution opens ~ and ~/ too", async () => {
		expect(await check("~/work")).toEqual({ ok: true, cwd: join(home, "work") });
		expect(await check("~")).toEqual({ ok: true, cwd: home });
		expect(await check(join(home, "work"))).toEqual({ ok: true, cwd: join(home, "work") });
	});

	test("~user and $HOME are not opened, and a secrets directory reached through ~/ is refused", async () => {
		expect((await check("~nobody/work")).ok).toBe(false);
		expect((await check("$HOME/work")).ok).toBe(false);
		mkdirSync(join(home, ".jabbu", "secrets"), { recursive: true });
		expect((await check("~/.jabbu/secrets")).ok).toBe(false);
	});
});

test('host: "auto" is an unknown host like any other name', async () => {
	const tool = buildDispatchTool({
		originKey: "discord/dm/200000000000000001",
		ompExecutable: "omp",
		homeDir: home,
		workspaceDir: join(home, "work"),
		dispatchHosts: () => ({ box: { ssh: "box" } }),
		log: silent,
	});
	await expect(tool.execute({ host: "auto", name: "w", task: "t" }, { signal })).rejects.toThrow(
		"알 수 없는 호스트: auto (등록된 호스트: box)",
	);
});

describe("the approval card of a brief with many findings", () => {
	const HIGH = [
		"git reset --hard HEAD~1",
		"git push --force origin feature/x",
		"rm -rf /var/lib/x",
		"systemctl stop nginx",
		"DROP TABLE users;",
		"mkfs.ext4 /dev/sdb1",
		"git branch -D old",
	];

	class CardTransport extends WaitingDiscordTransport {
		readonly shown = Promise.withResolvers<{ id: string; text: string }>();
		override async editMessage(args: Parameters<WaitingDiscordTransport["editMessage"]>[0]): Promise<void> {
			await super.editMessage(args);
			if (args.components !== undefined && hasButtons(args.components))
				this.shown.resolve({ id: args.messageId, text: args.content ?? "" });
		}
	}

	async function cardOf(brief: string, target?: string): Promise<{ summary: string; detail: ApprovalDetail }> {
		let card: { summary: string; detail: ApprovalDetail } | undefined;
		const approve = async (summary: string, detail: ApprovalDetail) => {
			card = { summary, detail };
			return "approved" as const;
		};
		await gateHandoff({ originKey: "o", approve, log: silent }, brief, signal, target);
		if (card === undefined) throw new Error("no card");
		return card;
	}

	/** Every finding is either a whole line of the card or counted, by rule, in its summary. */
	async function expectAccounted(brief: string): Promise<number> {
		const { summary, detail } = await cardOf(brief);
		const findings = scanHandoffBrief(brief).findings;
		const ordered = [
			...findings.filter((finding) => finding.severity === "high_risk"),
			...findings.filter((finding) => finding.severity !== "high_risk"),
		].map((finding) => ({ rule: finding.rule, line: `L${finding.line} ${finding.rule}: ${finding.excerpt}` }));
		const lines = (detail.action ?? "").split("\n");
		expect(lines).toEqual(ordered.slice(0, lines.length).map((finding) => finding.line));
		expect((detail.action ?? "").length).toBeLessThanOrEqual(400);
		const omitted = ordered.slice(lines.length);
		const note = /외 (\d+)건 더 있음 \(([^)]*)\)/.exec(summary);
		expect(Number(note?.[1] ?? 0)).toBe(omitted.length);
		expect(note?.[2]?.split(", ") ?? []).toEqual([...new Set(omitted.map((finding) => finding.rule))]);
		return omitted.length;
	}

	test("what does not fit is counted and named, high-risk findings first", async () => {
		expect(await expectAccounted(["git push --force 금지", ...HIGH].join("\n"))).toBeGreaterThan(0);
		const { detail } = await cardOf(["git push --force 금지", ...HIGH].join("\n"));
		expect(detail.action).not.toContain("금지");
	});

	test("long excerpts: a line the card would cut is counted instead", async () => {
		expect(await expectAccounted(HIGH.map((command) => `${command} ${"설명 ".repeat(80)}`).join("\n"))).toBe(5);
	});

	test("a brief whose findings all fit keeps the plain summary", async () => {
		const { summary, detail } = await cardOf("git reset --hard\nsystemctl stop nginx");
		expect(summary).toBe("워커 위임 지시문에 고위험 명령이 있습니다");
		expect(detail.action).toBe("L1 git_reset_hard: git reset --hard\nL2 service_control: systemctl stop nginx");
	});

	test("the posted card still shows the count when every field is at its limit", async () => {
		const transport = new CardTransport();
		const store = openStore({ path: join(home, "jabbu.db"), clock: { now: () => 1_000 }, redact: (text) => text });
		const broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: { debug() {}, error() {}, ...silent },
			store,
			clock: { now: () => 1_000 },
			timers: new ManualTimers(),
		});
		const brief = HIGH.map((command) => `${command} ${"설명 ".repeat(80)}`).join("\n");
		const { summary, detail } = await cardOf(brief, `worker box/${"긴".repeat(3000)}`);
		const answer = broker.ask(OWNER_DM, summary, { detail });
		const { id, text } = await within(transport.shown.promise, 5000, "the card");
		expect(text).toContain("외 5건 더 있음 (rm_rf_absolute, service_control, sql_destructive, disk_destructive");
		broker.handleAction({ actionId: approvalActionId("approve", OWNER_DM, id), userId: OWNER });
		expect(await answer).toBe("approved");
		store.close();
	});
});
