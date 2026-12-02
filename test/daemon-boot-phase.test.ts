import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import { renderStatusText, type StatusReport } from "../src/daemon/status";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { type BackupResult, runBackup } from "../src/ops/backup";
import { redact } from "../src/redact";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { daemonTestOptions } from "./helpers/disk";

let home: TestHome;
let daemons: Daemon[];

beforeEach(() => {
	home = makeHome("jabbu-boot-phase-");
	daemons = [];
});

afterEach(async () => {
	for (const daemon of daemons) await daemon.stop();
	home.remove();
});

function statusFromResponse(response: unknown): StatusReport {
	expect(response).toMatchObject({ ok: true });
	if (typeof response !== "object" || response === null || !("status" in response)) {
		throw new Error("missing status in IPC response");
	}
	return response.status as StatusReport;
}

describe("daemon boot phase", () => {
	test("exposes phase=boot_backup and status text during #bootBackup, then transitions to phase=ready", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<BackupResult>();
		let capturedOptions: Parameters<typeof runBackup>[0] | undefined;

		const daemon = new Daemon({
			...daemonTestOptions(),
			config: home.config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			ompVersion: "omp-test 0",
			bootId: "boot-phase-test",
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: new FakeSessionStore() }),
			bootBackup: async (options) => {
				capturedOptions = options;
				started.resolve();
				return release.promise;
			},
		});
		daemons.push(daemon);

		const startPromise = daemon.start();
		await started.promise;

		const during = statusFromResponse(await callDaemon(daemon.socketPath, { op: "status" }));
		expect(during.phase).toBe("boot_backup");
		expect(renderStatusText(during)).toContain("초기 백업 중");

		if (capturedOptions === undefined) throw new Error("bootBackup options were not captured");
		release.resolve(runBackup(capturedOptions));
		await startPromise;

		const after = statusFromResponse(await callDaemon(daemon.socketPath, { op: "status" }));
		expect(after.phase).toBe("ready");
		expect(renderStatusText(after)).not.toContain("초기 백업 중");
	});
});
